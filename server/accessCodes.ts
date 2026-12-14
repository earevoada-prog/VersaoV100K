import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

// One-time access codes for the public sticker site.
//
// The admin generates a code for a person's phone number and sends it to
// them manually (e.g. on WhatsApp). The person redeems it once on the site;
// redemption binds the code to that browser via a device token, so the same
// code cannot be redeemed again on another device. Every web sticker job is
// tied to the redeemed code, so the admin knows who made each sticker and
// can revoke access.
//
// Records live in data/access-codes.json on the instance disk. On Render's
// free tier that disk is wiped on every deploy/restart, which is intended
// here: after an update, everyone needs a fresh code from the admin.

const DATA_DIR = path.resolve(process.cwd(), 'data');
const STORE_PATH = path.join(DATA_DIR, 'access-codes.json');
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export interface AccessCodeRecord {
  id: string;
  codeHash: string;
  phone: string;
  name: string;
  createdAt: string;
  redeemedAt: string | null;
  deviceTokenHash: string | null;
  revoked: boolean;
  lastUsedAt: string | null;
  stickersCount: number;
}

export interface AccessCodePublicView {
  id: string;
  phone: string;
  name: string;
  createdAt: string;
  redeemedAt: string | null;
  revoked: boolean;
  lastUsedAt: string | null;
  stickersCount: number;
  status: 'aguardando_resgate' | 'ativo' | 'revogado';
}

function sha256(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

export function normalizePhone(raw: string): string {
  return String(raw || '').replace(/\D/g, '');
}

export function normalizeCode(raw: string): string {
  return String(raw || '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');
}

class AccessCodeStore {
  private records: AccessCodeRecord[] = [];

  constructor() {
    this.load();
  }

  private load(): void {
    try {
      if (fs.existsSync(STORE_PATH)) {
        const parsed = JSON.parse(fs.readFileSync(STORE_PATH, 'utf-8'));
        if (Array.isArray(parsed)) {
          this.records = parsed.filter(
            (r) => r && typeof r.id === 'string' && typeof r.codeHash === 'string'
          );
        }
      }
    } catch {
      this.records = [];
    }
  }

  private persist(): void {
    try {
      fs.mkdirSync(DATA_DIR, { recursive: true });
      fs.writeFileSync(STORE_PATH, JSON.stringify(this.records, null, 2), 'utf-8');
    } catch {
      // In-memory state still works for this instance lifetime.
    }
  }

  private toView(record: AccessCodeRecord): AccessCodePublicView {
    return {
      id: record.id,
      phone: record.phone,
      name: record.name,
      createdAt: record.createdAt,
      redeemedAt: record.redeemedAt,
      revoked: record.revoked,
      lastUsedAt: record.lastUsedAt,
      stickersCount: record.stickersCount,
      status: record.revoked ? 'revogado' : record.redeemedAt ? 'ativo' : 'aguardando_resgate',
    };
  }

  list(): AccessCodePublicView[] {
    return [...this.records]
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map((r) => this.toView(r));
  }

  create(phoneRaw: string, nameRaw?: string): { code: string; record: AccessCodePublicView } {
    const phone = normalizePhone(phoneRaw);
    if (phone.length < 10 || phone.length > 15) {
      throw new Error('Informe um número de WhatsApp válido, com DDD.');
    }
    let code = '';
    let codeHash = '';
    do {
      const chars = Array.from({ length: 8 }, () =>
        CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)]
      ).join('');
      code = `${chars.slice(0, 4)}-${chars.slice(4)}`;
      codeHash = sha256(normalizeCode(code));
    } while (this.records.some((r) => r.codeHash === codeHash));

    const record: AccessCodeRecord = {
      id: crypto.randomUUID(),
      codeHash,
      phone,
      name: String(nameRaw || '').trim().slice(0, 60),
      createdAt: new Date().toISOString(),
      redeemedAt: null,
      deviceTokenHash: null,
      revoked: false,
      lastUsedAt: null,
      stickersCount: 0,
    };
    this.records.push(record);
    this.persist();
    return { code, record: this.toView(record) };
  }

  revoke(id: string): boolean {
    const record = this.records.find((r) => r.id === id);
    if (!record) return false;
    record.revoked = true;
    record.deviceTokenHash = null;
    this.persist();
    return true;
  }

  remove(id: string): boolean {
    const before = this.records.length;
    this.records = this.records.filter((r) => r.id !== id);
    if (this.records.length === before) return false;
    this.persist();
    return true;
  }

  redeem(codeRaw: string): { token: string; phone: string; name: string } {
    const code = normalizeCode(codeRaw);
    if (code.length !== 8) {
      throw new Error('Código inválido. Confira e tente novamente.');
    }
    const record = this.records.find((r) => r.codeHash === sha256(code));
    if (!record || record.revoked) {
      throw new Error('Código inválido ou revogado. Peça um código novo ao administrador.');
    }
    if (record.redeemedAt) {
      throw new Error(
        'Este código já foi resgatado em outro aparelho e não pode ser usado de novo. Peça um código novo ao administrador.'
      );
    }
    const token = crypto.randomBytes(32).toString('hex');
    record.redeemedAt = new Date().toISOString();
    record.deviceTokenHash = sha256(token);
    record.lastUsedAt = record.redeemedAt;
    this.persist();
    return { token, phone: record.phone, name: record.name };
  }

  verifyToken(tokenRaw: string | undefined): AccessCodeRecord | null {
    const token = String(tokenRaw || '').trim();
    if (!token) return null;
    const hash = sha256(token);
    const record = this.records.find(
      (r) => r.deviceTokenHash === hash && r.redeemedAt && !r.revoked
    );
    return record || null;
  }

  registerUse(record: AccessCodeRecord): void {
    record.stickersCount += 1;
    record.lastUsedAt = new Date().toISOString();
    this.persist();
  }
}

export const accessCodeStore = new AccessCodeStore();
