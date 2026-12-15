// Keeps the WhatsApp session backed up in the Render service environment
// (WHATSAPP_SESSION_B64), so a deploy/restart on the ephemeral free-tier disk
// restores the session automatically instead of asking for a new QR scan.
//
// Requires RENDER_API_KEY in the service environment (created by the owner in
// the Render dashboard; never sent through chat). Updating an env var through
// the Render API does not trigger a deploy, so this cannot loop.

const DEFAULT_SERVICE_ID = 'srv-dcdi7tifngtc73euaf30';

export function isSessionSyncConfigured(): boolean {
  return Boolean(process.env.RENDER_API_KEY?.trim());
}

export async function syncSessionToRender(sessionB64: string): Promise<void> {
  const apiKey = process.env.RENDER_API_KEY?.trim();
  if (!apiKey) return;
  const serviceId = process.env.RENDER_SERVICE_ID?.trim() || DEFAULT_SERVICE_ID;
  const res = await fetch(
    `https://api.render.com/v1/services/${encodeURIComponent(serviceId)}/env-vars/WHATSAPP_SESSION_B64`,
    {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({ value: sessionB64 }),
      signal: AbortSignal.timeout(30000),
    }
  );
  if (!res.ok) {
    throw new Error(`Render API respondeu ${res.status} ao guardar a sessão.`);
  }
}
