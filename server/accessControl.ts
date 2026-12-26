import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { registerEnvVarMerger, scheduleEnvVarSync } from './sessionSync.ts';
import fs from 'node:fs';
import path from 'node:path';

// People control for the sticker site (lightweight, text only):
// person enters phone on the site -> pending -> admin runs !liberar @person
// in the WhatsApp group -> approved (device token issued on next "Entrar").
// !banir @person blocks sticker creation; !desbanir undoes it.
// History keeps only date + source link (or "upload"), never the video file.
// Persisted to the Render environment (PEOPLE_B64) so deploys/restarts on
// the ephemeral disk restore the list instead of wiping approvals.

export type PersonStatus = 'pending' | 'approved' | 'banned';

export interface PersonHistoryEntry {
  at: string;
  kind: 'link' | 'upload' | 'grupo';
  // 'foto' = figurinha de foto; ausente nos registros antigos (áudio).
  type?: 'audio' | 'foto';
  url?: string;
  // Job id of the created sticker; the admin history links to its preview.
  stickerId?: string;
}

export interface PersonRecord {
  phone: string; // digits only, with country code
  status: PersonStatus;
  tokenHash: string | null;
  tokenHashes?: string[];
  passwordHash?: string | null;
  requestedAt: string;
  approvedAt: string | null;
  bannedAt: string | null;
  lastUsedAt: string | null;
  stickersCount: number;
  // Nome público do WhatsApp (pushName), capturado quando a pessoa fala no grupo.
  name?: string;
  history: PersonHistoryEntry[];
  updatedAt?: string;
}

interface PeopleBackupV2 {
  v: 2;
  people: PersonRecord[];
  deleted: Record<string, string>;
}

function recordTime(rec: PersonRecord): number {
  const t = Date.parse(rec.updatedAt || rec.approvedAt || rec.bannedAt || rec.requestedAt || '');
  return Number.isFinite(t) ? t : 0;
}

function mergePeopleBackups(localB64: string, remoteB64: string | null): string {
  const parse = (b64: string | null): PeopleBackupV2 => {
    if (!b64) return { v: 2, people: [], deleted: {} };
    try {
      const parsed = JSON.parse(
        zlib.gunzipSync(Buffer.from(b64.trim(), 'base64')).toString('utf-8')
      ) as PersonRecord[] | PeopleBackupV2;
      if (Array.isArray(parsed)) return { v: 2, people: parsed, deleted: {} };
      return {
        v: 2,
        people: Array.isArray(parsed.people) ? parsed.people : [],
        deleted: parsed.deleted && typeof parsed.deleted === 'object' ? parsed.deleted : {},
      };
    } catch {
      return { v: 2, people: [], deleted: {} };
    }
  };
  const local = parse(localB64);
  const remote = parse(remoteB64);
  const deleted: Record<string, string> = { ...remote.deleted };
  for (const [phone, at] of Object.entries(local.deleted)) {
    if (!deleted[phone] || Date.parse(at) > Date.parse(deleted[phone])) deleted[phone] = at;
  }
  const rank = (st: PersonStatus) => (st === 'banned' ? 2 : st === 'approved' ? 1 : 0);
  const byPhone = new Map<string, PersonRecord>();
  for (const rec of [...remote.people, ...local.people]) {
    if (!rec || typeof rec.phone !== 'string') continue;
    const phone = normalizePhone(rec.phone) || rec.phone;
    const tombstone = deleted[phone];
    if (tombstone && Date.parse(tombstone) >= recordTime(rec)) continue;
    const existing = byPhone.get(phone);
    if (!existing) {
      byPhone.set(phone, { ...rec, phone });
      continue;
    }
    const winner =
      recordTime(rec) > recordTime(existing) ||
      (recordTime(rec) === recordTime(existing) && rank(rec.status) > rank(existing.status))
        ? rec
        : existing;
    const loser = winner === rec ? existing : rec;
    const historyByKey = new Map<string, PersonHistoryEntry>();
    for (const h of [...(loser.history || []), ...(winner.history || [])]) {
      historyByKey.set(h.stickerId || `${h.at}:${h.url || h.kind}`, h);
    }
    byPhone.set(phone, {
      ...winner,
      phone,
      name: winner.name || loser.name,
      stickersCount: Math.max(winner.stickersCount || 0, loser.stickersCount || 0),
      history: [...historyByKey.values()]
        .sort((a, b) => a.at.localeCompare(b.at))
        .slice(-MAX_HISTORY),
    });
  }
  const merged: PeopleBackupV2 = { v: 2, people: [...byPhone.values()], deleted };
  return zlib.gzipSync(Buffer.from(JSON.stringify(merged), 'utf-8')).toString('base64');
}

const DATA_DIR = path.resolve(process.cwd(), 'data');
const STORE_PATH = path.join(DATA_DIR, 'people.json');
const MAX_HISTORY = 50;

export function normalizePhone(raw: string): string | null {
  const hasCountryCode = /^\s*(\+|00)/.test(String(raw || ''));
  let digits = String(raw || '').replace(/\D/g, '');
  if (digits.startsWith('00')) digits = digits.slice(2);
  // Brazilian number without country code: DDD + 8/9 digits. Com + na
  // frente o codigo do pais ja veio (ex: +1 dos EUA tem 11 digitos e nao
  // pode virar numero brasileiro).
  if (!hasCountryCode && (digits.length === 10 || digits.length === 11)) digits = `55${digits}`;
  if (digits.length < (hasCountryCode ? 8 : 12) || digits.length > 15) return null;
  // Brasileiro precisa de DDD: +55 so com o numero (11 digitos no total)
  // criava pendente que nunca casa com a pessoa no grupo.
  if (digits.startsWith('55') && digits.length !== 12 && digits.length !== 13) return null;
  // Canonicalize Brazilian mobiles to the 9-digit form: WhatsApp mentions
  // often carry the old 8-digit subscriber number (55 + DDD + 8 digits
  // starting 6-9), while people type the 9-digit form on the site. Without
  // this, !liberar @person never matches the pending request.
  if (digits.startsWith('55') && digits.length === 12 && /[6-9]/.test(digits[4])) {
    digits = `${digits.slice(0, 4)}9${digits.slice(4)}`;
  }
  return digits;
}

export function formatPhone(phone: string): string {
  return `+${phone}`;
}

function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  return `${salt}:${crypto.scryptSync(password, salt, 64).toString('hex')}`;
}

function verifyPassword(password: string, stored?: string | null): boolean {
  if (!stored || !stored.includes(':')) return false;
  const [salt, expected] = stored.split(':');
  const actual = crypto.scryptSync(password, salt, 64).toString('hex');
  return crypto.timingSafeEqual(Buffer.from(actual), Buffer.from(expected));
}

class AccessControlStore {
  private people = new Map<string, PersonRecord>();
  private deleted: Record<string, string> = {};

  constructor() {
    this.load();
  }

  private load(): void {
    try {
      let raw: string | null = null;
      if (fs.existsSync(STORE_PATH)) {
        raw = fs.readFileSync(STORE_PATH, 'utf-8');
      } else if (process.env.PEOPLE_B64?.trim()) {
        raw = zlib
          .gunzipSync(Buffer.from(process.env.PEOPLE_B64.trim(), 'base64'))
          .toString('utf-8');
      }
      if (!raw) return;
      const parsed = JSON.parse(raw) as PersonRecord[] | PeopleBackupV2;
      const records = Array.isArray(parsed) ? parsed : parsed.people;
      if (!Array.isArray(records)) return;
      if (!Array.isArray(parsed) && parsed.deleted && typeof parsed.deleted === 'object') {
        this.deleted = parsed.deleted;
      }
      for (const rec of records) {
        if (rec && typeof rec.phone === 'string') {
          // Canonicalize on load too, so records saved before the 9th-digit
          // fix (or in the old 8-digit form) match new lookups.
          const phone = normalizePhone(rec.phone) || rec.phone;
          const existing = this.people.get(phone);
          const rank = (s: PersonStatus) => (s === 'banned' ? 2 : s === 'approved' ? 1 : 0);
          if (existing && rank(existing.status) >= rank(rec.status)) continue;
          this.people.set(phone, {
            ...rec,
            phone,
            history: Array.isArray(rec.history) ? rec.history.slice(-MAX_HISTORY) : [],
          });
        }
      }
    } catch {
      // Corrupt store: start empty rather than crash the bot.
      this.people.clear();
    }
  }

  private touch(rec: PersonRecord): void {
    rec.updatedAt = new Date().toISOString();
    delete this.deleted[rec.phone];
  }

  private save(immediate = false): void {
    try {
      fs.mkdirSync(DATA_DIR, { recursive: true });
      const tmp = `${STORE_PATH}.tmp`;
      const snapshot = JSON.stringify({
        v: 2,
        people: [...this.people.values()],
        deleted: this.deleted,
      } satisfies PeopleBackupV2);
      fs.writeFileSync(tmp, snapshot, 'utf-8');
      fs.renameSync(tmp, STORE_PATH);
      const b64 = zlib.gzipSync(Buffer.from(snapshot, 'utf-8')).toString('base64');
      // Env vars have size limits; history is capped per person, so this
      // only trips with a very large list. Skip rather than fail the save.
      if (b64.length <= 90000) {
        scheduleEnvVarSync('PEOPLE_B64', b64, immediate ? 0 : 15000);
      } else {
        console.warn(
          `[accessControl] Backup de pessoas pulado: ${b64.length} chars acima do teto de 90000.`
        );
      }
    } catch {
      // Ephemeral disk write failure should not break sticker jobs.
    }
  }

  // Guarda o nome público do WhatsApp da pessoa (vem junto da mensagem no
  // grupo). Só grava quando muda, pra não pesar nem ficar salvando à toa.
  noteName(candidates: Array<string | null | undefined>, rawName: string): void {
    const name = String(rawName || '').trim().slice(0, 60);
    if (!name) return;
    for (const candidate of candidates) {
      if (!candidate) continue;
      const digits = candidate.split('@')[0].replace(/\D/g, '');
      const phone = normalizePhone(digits);
      if (!phone) continue;
      const rec = this.people.get(phone);
      if (!rec) continue;
      if (rec.name !== name) {
        rec.name = name;
        this.touch(rec);
        this.save();
      }
      return;
    }
  }

  get(phone: string): PersonRecord | null {
    return this.people.get(phone) || null;
  }

  list(): PersonRecord[] {
    return [...this.people.values()].sort((a, b) =>
      (b.lastUsedAt || b.requestedAt).localeCompare(a.lastUsedAt || a.requestedAt)
    );
  }

  // Site "Entrar": creates a pending request BOUND to this browser.
  // The device token is issued at request time and saved by the browser;
  // approving the number only activates that same browser. Someone typing
  // another person's number in a different browser gets "claimed" and can
  // never take over the access (the admin can delete a fake pending
  // request in the panel so the real person can ask again).
  requestAccess(
    phone: string,
    password: string,
    existingToken?: string | null
  ): { status: PersonStatus; token?: string; wrongPassword?: boolean } {
    let rec = this.people.get(phone);
    if (!rec) {
      const token = crypto.randomBytes(32).toString('hex');
      rec = {
        phone,
        status: 'pending',
        tokenHash: hashToken(token),
        passwordHash: hashPassword(password),
        requestedAt: new Date().toISOString(),
        approvedAt: null,
        bannedAt: null,
        lastUsedAt: null,
        stickersCount: 0,
        history: [],
      };
      this.touch(rec);
      this.people.set(phone, rec);
      this.save(true);
      return { status: 'pending', token };
    }
    if (rec.status === 'banned') return { status: 'banned' };
    if (!rec.passwordHash) {
      // Cadastro antigo sem senha: a primeira senha digitada fica salva.
      rec.passwordHash = hashPassword(password);
    } else if (!verifyPassword(password, rec.passwordHash)) {
      return { status: rec.status, wrongPassword: true };
    }
    const token = crypto.randomBytes(32).toString('hex');
    // Login novo nao derruba os aparelhos ja logados: guarda varios tokens.
    const hashes = new Set([...(rec.tokenHashes || []), ...(rec.tokenHash ? [rec.tokenHash] : [])]);
    hashes.add(hashToken(token));
    rec.tokenHashes = [...hashes].slice(-10);
    rec.tokenHash = hashToken(token);
    if (rec.status === 'pending') rec.requestedAt = new Date().toISOString();
    this.touch(rec);
    this.save(true);
    return { status: rec.status, token };
  }

  // Any-status lookup for the bound browser (pending/banned screens).
  statusForToken(token: string | undefined | null): PersonRecord | null {
    if (!token) return null;
    const hash = hashToken(token);
    for (const rec of this.people.values()) {
      if (rec.tokenHash === hash || (rec.tokenHashes || []).includes(hash)) return rec;
    }
    return null;
  }

  verifyToken(token: string | undefined | null): PersonRecord | null {
    const rec = this.statusForToken(token);
    return rec && rec.status === 'approved' ? rec : null;
  }

  // Group command !liberar: only approves if a pending request exists.
  approve(phone: string): 'approved' | 'already' | 'not_pending' | 'banned' {
    const rec = this.people.get(phone);
    if (!rec) return 'not_pending';
    if (rec.status === 'approved') return 'already';
    if (rec.status === 'banned') return 'banned';
    rec.status = 'approved';
    rec.approvedAt = new Date().toISOString();
    // Keep tokenHash: approval activates only the browser that asked.
    this.touch(rec);
    this.save(true);
    return 'approved';
  }

  // Admin panel manual approve (creates the record if needed).
  approveManual(phone: string): PersonRecord {
    let rec = this.people.get(phone);
    if (!rec) {
      rec = {
        phone,
        status: 'pending',
        tokenHash: null,
        requestedAt: new Date().toISOString(),
        approvedAt: null,
        bannedAt: null,
        lastUsedAt: null,
        stickersCount: 0,
        history: [],
      };
      this.people.set(phone, rec);
    }
    rec.status = 'approved';
    rec.approvedAt = new Date().toISOString();
    rec.bannedAt = null;
    // Keep any bound browser; deleting the person in the panel is the
    // reset for a lost/fake device binding.
    this.touch(rec);
    this.save(true);
    return rec;
  }

  ban(phone: string): PersonRecord {
    let rec = this.people.get(phone);
    if (!rec) {
      rec = {
        phone,
        status: 'banned',
        tokenHash: null,
        requestedAt: new Date().toISOString(),
        approvedAt: null,
        bannedAt: new Date().toISOString(),
        lastUsedAt: null,
        stickersCount: 0,
        history: [],
      };
      this.people.set(phone, rec);
    } else {
      rec.status = 'banned';
      rec.bannedAt = new Date().toISOString();
      rec.tokenHash = null;
      rec.tokenHashes = [];
    }
    this.touch(rec);
    this.save(true);
    return rec;
  }

  unban(phone: string): 'pending' | 'not_banned' | 'unknown' {
    const rec = this.people.get(phone);
    if (!rec) return 'unknown';
    if (rec.status !== 'banned') return 'not_banned';
    rec.status = 'pending';
    rec.bannedAt = null;
    rec.tokenHash = null;
    rec.tokenHashes = [];
    rec.requestedAt = new Date().toISOString();
    this.touch(rec);
    this.save(true);
    return 'pending';
  }

  clearOldApproved(beforeIso: string): number {
    let removed = 0;
    for (const [phone, rec] of [...this.people]) {
      if (rec.status === 'approved' && (!rec.approvedAt || rec.approvedAt < beforeIso)) {
        this.people.delete(phone);
        this.deleted[phone] = new Date().toISOString();
        removed++;
      }
    }
    if (removed) this.save(true);
    return removed;
  }

  remove(phone: string): boolean {
    const ok = this.people.delete(phone);
    if (ok) {
      this.deleted[phone] = new Date().toISOString();
      this.save(true);
    }
    return ok;
  }


  registerUse(rec: PersonRecord, entry: PersonHistoryEntry): void {
    rec.stickersCount += 1;
    rec.lastUsedAt = entry.at;
    rec.history.push(entry);
    if (rec.history.length > MAX_HISTORY) {
      rec.history = rec.history.slice(-MAX_HISTORY);
    }
    rec.updatedAt = new Date().toISOString();
    this.save();
  }
}

registerEnvVarMerger('PEOPLE_B64', mergePeopleBackups);

export const accessControl = new AccessControlStore();
