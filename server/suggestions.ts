import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

// Caixinha de sugestões: pessoa liberada manda pelo site, ADM lê no painel.
// Salvo em data/suggestions.json (volume /app/data no Fly), escrita atômica
// igual ao people.json, pra sobreviver a restart/deploy.

export interface SuggestionRecord {
  id: string;
  phone: string; // digits only, with country code
  name: string;
  text: string;
  at: string; // ISO
}

const DATA_DIR = path.resolve(process.cwd(), 'data');
const STORE_PATH = path.join(DATA_DIR, 'suggestions.json');
const MAX_SUGGESTIONS = 500;
export const SUGGESTION_MAX_LENGTH = 500;
const RATE_WINDOW_MS = 60 * 60 * 1000; // 1 hora
const RATE_MAX_PER_WINDOW = 5;

class SuggestionsStore {
  private suggestions: SuggestionRecord[] = [];

  constructor() {
    this.load();
  }

  private load(): void {
    try {
      if (!fs.existsSync(STORE_PATH)) return;
      const parsed = JSON.parse(fs.readFileSync(STORE_PATH, 'utf-8')) as unknown;
      if (!Array.isArray(parsed)) return;
      this.suggestions = parsed
        .filter(
          (s): s is SuggestionRecord =>
            Boolean(s) &&
            typeof (s as SuggestionRecord).id === 'string' &&
            typeof (s as SuggestionRecord).phone === 'string' &&
            typeof (s as SuggestionRecord).text === 'string' &&
            typeof (s as SuggestionRecord).at === 'string'
        )
        .map((s) => ({ ...s, name: typeof s.name === 'string' ? s.name : '' }))
        .slice(-MAX_SUGGESTIONS);
    } catch {
      // Arquivo corrompido: começa vazio em vez de derrubar o bot.
      this.suggestions = [];
    }
  }

  private save(): void {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const tmp = `${STORE_PATH}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.suggestions), 'utf-8');
    fs.renameSync(tmp, STORE_PATH);
  }

  add(
    phone: string,
    name: string,
    rawText: string
  ): { ok: true; suggestion: SuggestionRecord } | { ok: false; error: string; status: number } {
    const text = String(rawText || '').trim();
    if (text.length < 3) {
      return { ok: false, error: 'Escreva sua sugestão antes de enviar.', status: 400 };
    }
    if (text.length > SUGGESTION_MAX_LENGTH) {
      return {
        ok: false,
        error: `Sugestão muito longa. Use no máximo ${SUGGESTION_MAX_LENGTH} caracteres.`,
        status: 400,
      };
    }
    const now = Date.now();
    const recent = this.suggestions.filter(
      (s) => s.phone === phone && now - Date.parse(s.at) < RATE_WINDOW_MS
    );
    if (recent.length >= RATE_MAX_PER_WINDOW) {
      return {
        ok: false,
        error: 'Você já mandou várias sugestões agora há pouco. Tenta de novo daqui a pouco.',
        status: 429,
      };
    }
    const last = recent[recent.length - 1];
    if (last && last.text === text) {
      return { ok: false, error: 'Essa sugestão você já mandou.', status: 409 };
    }
    const suggestion: SuggestionRecord = {
      id: crypto.randomBytes(8).toString('hex'),
      phone,
      name: String(name || '').trim().slice(0, 60),
      text,
      at: new Date(now).toISOString(),
    };
    this.suggestions.push(suggestion);
    if (this.suggestions.length > MAX_SUGGESTIONS) {
      this.suggestions = this.suggestions.slice(-MAX_SUGGESTIONS);
    }
    try {
      this.save();
    } catch {
      // Se o disco falhar, não finge que salvou.
      this.suggestions = this.suggestions.filter((s) => s.id !== suggestion.id);
      return { ok: false, error: 'Não foi possível salvar sua sugestão agora.', status: 500 };
    }
    return { ok: true, suggestion };
  }

  list(): SuggestionRecord[] {
    return [...this.suggestions].reverse();
  }
}

export const suggestionsStore = new SuggestionsStore();
