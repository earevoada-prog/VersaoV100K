// Keeps state that must survive deploys backed up in the Render service
// environment, so a deploy/restart on the ephemeral free-tier disk restores
// it automatically instead of losing it:
// - WHATSAPP_SESSION_B64: WhatsApp session (no new QR scan)
// - PEOPLE_B64: people control list (pending/approved/banned + history)
// - ZAPSTICKER_CONFIG_B64: bot configuration
//
// Requires RENDER_API_KEY in the service environment (created by the owner in
// the Render dashboard; never sent through chat). Updating an env var through
// the Render API does not trigger a deploy, so this cannot loop.

const DEFAULT_SERVICE_ID = 'srv-dcdi7tifngtc73euaf30';

export function isSessionSyncConfigured(): boolean {
  return Boolean(process.env.RENDER_API_KEY?.trim());
}

export async function syncEnvVarToRender(key: string, value: string): Promise<void> {
  const apiKey = process.env.RENDER_API_KEY?.trim();
  if (!apiKey) return;
  const serviceId = process.env.RENDER_SERVICE_ID?.trim() || DEFAULT_SERVICE_ID;
  const res = await fetch(
    `https://api.render.com/v1/services/${encodeURIComponent(serviceId)}/env-vars/${encodeURIComponent(key)}`,
    {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({ value }),
      signal: AbortSignal.timeout(30000),
    }
  );
  if (!res.ok) {
    throw new Error(`Render API respondeu ${res.status} ao guardar ${key}.`);
  }
}

export async function syncSessionToRender(sessionB64: string): Promise<void> {
  await syncEnvVarToRender('WHATSAPP_SESSION_B64', sessionB64);
}

export async function readEnvVarFromRender(key: string): Promise<string | null> {
  const apiKey = process.env.RENDER_API_KEY?.trim();
  if (!apiKey) return null;
  const serviceId = process.env.RENDER_SERVICE_ID?.trim() || DEFAULT_SERVICE_ID;
  const res = await fetch(
    `https://api.render.com/v1/services/${encodeURIComponent(serviceId)}/env-vars/${encodeURIComponent(key)}`,
    {
      headers: {
        Authorization: `Bearer ${apiKey}`,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(30000),
    }
  );
  if (!res.ok) return null;
  const data = (await res.json()) as { value?: string };
  return typeof data.value === 'string' ? data.value : null;
}

// During a deploy the old and new instances overlap and both write the
// same env-var backups. A plain overwrite lets the stale instance revert
// approvals made on the new one (observed 2026-12-16). Keys with a
// registered merger read the current remote value first and merge, so
// writes from either instance converge instead of clobbering.
type EnvVarMerger = (localValue: string, remoteValue: string | null) => string;
const mergers = new Map<string, EnvVarMerger>();
const writeChains = new Map<string, Promise<void>>();

export function registerEnvVarMerger(key: string, merger: EnvVarMerger): void {
  mergers.set(key, merger);
}

async function writeEnvVarMerged(key: string, value: string): Promise<void> {
  const merger = mergers.get(key);
  if (!merger) {
    await syncEnvVarToRender(key, value);
    return;
  }
  const remote = await readEnvVarFromRender(key).catch(() => null);
  const merged = merger(value, remote);
  await syncEnvVarToRender(key, merged);
}

function enqueueEnvVarWrite(key: string, value: string): Promise<void> {
  const prev = writeChains.get(key) || Promise.resolve();
  const run = prev.then(
    () => writeEnvVarMerged(key, value),
    () => writeEnvVarMerged(key, value)
  );
  writeChains.set(
    key,
    run.then(
      () => undefined,
      () => undefined
    )
  );
  return run;
}

// Debounced env-var backup shared by the people list and the config store.
// Changes are batched so sticker traffic does not hammer the Render API.
const pendingTimers = new Map<string, NodeJS.Timeout>();
const latestValues = new Map<string, string>();

export function scheduleEnvVarSync(key: string, value: string, delayMs = 15000): void {
  if (!isSessionSyncConfigured()) return;
  latestValues.set(key, value);
  const existing = pendingTimers.get(key);
  if (existing) clearTimeout(existing);
  const timer = setTimeout(() => {
    pendingTimers.delete(key);
    const current = latestValues.get(key);
    latestValues.delete(key);
    if (current === undefined) return;
    enqueueEnvVarWrite(key, current).catch((err) => {
      console.warn(
        `[RenderSync] Não foi possível guardar ${key}: ${err instanceof Error ? err.message : String(err)}`
      );
    });
  }, delayMs);
  timer.unref?.();
  pendingTimers.set(key, timer);
}

// Sends every debounced backup right now. Called on shutdown so a deploy
// cannot kill the process with an approval/config change still only in
// memory (the new instance would restore the stale env value and the
// change would silently revert).
export async function flushPendingEnvVarSyncs(): Promise<void> {
  const entries = [...latestValues.entries()];
  latestValues.clear();
  for (const [key, timer] of pendingTimers) {
    clearTimeout(timer);
    pendingTimers.delete(key);
  }
  await Promise.allSettled(entries.map(([key, value]) => enqueueEnvVarWrite(key, value)));
}
