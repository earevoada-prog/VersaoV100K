import type {
  BotConfig,
  ChannelLookupPreview,
  DashboardState,
  GroupLookupPreview,
  PublicDashboardState,
  PublicWebJobStatus,
} from './types';

export class ApiError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

export async function apiFetch<T>(path: string, options: RequestInit = {}, token?: string): Promise<T> {
  const headers = new Headers(options.headers);
  if (!(options.body instanceof FormData) && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  if (token) {
    headers.set('Authorization', `Bearer ${token}`);
  }

  const res = await fetch(path, { ...options, headers });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new ApiError(data.error || `Erro na requisição (${res.status})`, res.status);
  }
  return data as T;
}

// ==========================================
// Public Website APIs
// ==========================================

export async function fetchPublicState() {
  return apiFetch<PublicDashboardState>('/api/public/state');
}

const ACCESS_TOKEN_KEY = 'zapsticker_access_token';

export function getAccessToken(): string | null {
  try {
    const saved = localStorage.getItem(ACCESS_TOKEN_KEY);
    if (saved) return saved;
  } catch {
    // segue para o cookie
  }
  // Cookie de reserva: se o navegador limpar o armazenamento, continua logado.
  const match = document.cookie.match(new RegExp(`(?:^|; )${ACCESS_TOKEN_KEY}=([^;]*)`));
  return match ? decodeURIComponent(match[1]) : null;
}

export function setAccessToken(token: string | null): void {
  try {
    if (token) localStorage.setItem(ACCESS_TOKEN_KEY, token);
    else localStorage.removeItem(ACCESS_TOKEN_KEY);
  } catch {
    // Ignore storage errors
  }
  try {
    document.cookie = token
      ? `${ACCESS_TOKEN_KEY}=${encodeURIComponent(token)}; max-age=${60 * 60 * 24 * 365}; path=/; SameSite=Lax`
      : `${ACCESS_TOKEN_KEY}=; max-age=0; path=/; SameSite=Lax`;
  } catch {
    // Ignore cookie errors
  }
}

export interface AccessRequestResult {
  status: 'pending' | 'approved' | 'banned';
  phone: string;
  token?: string;
  claimed?: boolean;
  groupLink?: string;
}

export async function requestAccess(phone: string, password: string) {
  return apiFetch<AccessRequestResult>('/api/public/access/request', {
    method: 'POST',
    headers: { 'x-access-token': getAccessToken() || '' },
    body: JSON.stringify({ phone, password }),
  });
}

export async function verifyAccessToken() {
  const token = getAccessToken();
  if (!token) throw new ApiError('Acesso não liberado.', 401);
  return apiFetch<{
    ok: boolean;
    status: 'pending' | 'approved' | 'banned';
    phone: string;
    groupLink?: string;
  }>('/api/public/access/verify', {
    headers: { 'x-access-token': token },
  });
}


export interface PersonView {
  phone: string;
  name?: string;
  status: 'pending' | 'approved' | 'banned';
  requestedAt: string;
  approvedAt: string | null;
  bannedAt: string | null;
  lastUsedAt: string | null;
  stickersCount: number;
  history: Array<{ at: string; kind: 'link' | 'upload' | 'grupo'; type?: 'audio' | 'foto'; url?: string; stickerId?: string }>;
}

export async function openStickerPreview(adminToken: string, stickerId: string): Promise<void> {
  const res = await fetch(`/api/admin/sticker-preview/${encodeURIComponent(stickerId)}`, {
    headers: { Authorization: `Bearer ${adminToken}` },
  });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new ApiError(data.error || 'Prévia não disponível.', res.status);
  }
  const url = URL.createObjectURL(await res.blob());
  window.open(url, '_blank', 'noopener,noreferrer');
}

export async function fetchPeople(adminToken: string) {
  return apiFetch<{ people: PersonView[] }>('/api/admin/people', {}, adminToken);
}

export async function approveGroupMembers(adminToken: string) {
  return apiFetch<{ ok: boolean; approved: string[]; stillPending: string[] }>(
    '/api/admin/people/approve-group-members',
    { method: 'POST', body: JSON.stringify({}) },
    adminToken
  );
}

export async function secondChance(adminToken: string, phone: string) {
  return apiFetch<{ ok: boolean; removed: boolean }>(
    '/api/admin/people/second-chance',
    { method: 'POST', body: JSON.stringify({ phone }) },
    adminToken
  );
}

export async function personAction(
  adminToken: string,
  phone: string,
  action: 'approve' | 'ban' | 'unban' | 'remove'
) {
  const encoded = encodeURIComponent(phone);
  if (action === 'remove') {
    return apiFetch<{ ok: boolean }>(`/api/admin/people/${encoded}`, { method: 'DELETE' }, adminToken);
  }
  return apiFetch<{ ok: boolean }>(
    `/api/admin/people/${encoded}/${action}`,
    { method: 'POST', body: JSON.stringify({}) },
    adminToken
  );
}

export async function submitPublicSticker(payload: {
  url: string;
  withAudio: boolean;
  mode?: 'audio' | 'foto';
  requesterName?: string;
}) {
  return apiFetch<{ job: PublicWebJobStatus; state: PublicDashboardState }>('/api/public/stickers', {
    method: 'POST',
    headers: { 'x-access-token': getAccessToken() || '' },
    body: JSON.stringify(payload),
  });
}

export function submitUploadedSticker(
  file: File,
  withAudio: boolean,
  requesterName?: string,
  onUploadProgress?: (percent: number) => void,
  mode: 'audio' | 'foto' = 'audio'
): Promise<{ job: PublicWebJobStatus; state: PublicDashboardState }> {
  const form = new FormData();
  form.append('media', file);
  form.append('withAudio', withAudio ? 'true' : 'false');
  form.append('mode', mode);
  if (requesterName) {
    form.append('requesterName', requesterName);
  }

  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', '/api/public/stickers/upload');
    xhr.setRequestHeader('x-access-token', getAccessToken() || '');
    xhr.timeout = 300000; // video da galeria (ate 50 MB) no 4G pode passar de 90s

    xhr.upload.onprogress = (ev) => {
      if (ev.lengthComputable && ev.total > 0 && onUploadProgress) {
        const pct = Math.min(99, Math.max(1, Math.round((ev.loaded / ev.total) * 100)));
        onUploadProgress(pct);
      }
    };

    xhr.onload = () => {
      let data: { error?: string; job?: PublicWebJobStatus; state?: PublicDashboardState } = {};
      try {
        data = JSON.parse(xhr.responseText || '{}');
      } catch {
        data = {};
      }
      if (xhr.status >= 200 && xhr.status < 300 && data.job && data.state) {
        onUploadProgress?.(100);
        resolve({ job: data.job, state: data.state });
      } else {
        reject(new ApiError(data.error || `Erro no envio (${xhr.status})`, xhr.status || 400));
      }
    };

    xhr.onerror = () => {
      reject(new ApiError('Falha de conexão ao enviar o arquivo. Verifique sua internet e tente de novo.', 0));
    };

    xhr.ontimeout = () => {
      reject(new ApiError('O envio demorou muito e expirou. Tente com um arquivo menor ou tente novamente.', 408));
    };

    xhr.send(form);
  });
}

export async function fetchPublicJob(id: string) {
  return apiFetch<PublicWebJobStatus>(`/api/public/jobs/${encodeURIComponent(id)}`);
}

// ==========================================
// Protected Admin APIs (Bearer Token in Memory)
// ==========================================

export async function adminLogin(passcode: string) {
  return apiFetch<{ token: string; expiresAt: string; state: DashboardState }>('/api/admin/login', {
    method: 'POST',
    body: JSON.stringify({ passcode }),
  });
}

export async function updateAdminPasscode(
  token: string,
  currentPasscode: string,
  newPasscode: string
) {
  return apiFetch<{ ok: boolean; state: DashboardState }>(
    '/api/admin/passcode',
    {
      method: 'PUT',
      body: JSON.stringify({ currentPasscode, newPasscode }),
    },
    token
  );
}

export async function fetchAdminState(token: string) {
  return apiFetch<DashboardState>('/api/admin/state', {}, token);
}

export async function connectWhatsApp(token: string, phoneNumber?: string) {
  return apiFetch<DashboardState>(
    '/api/admin/bot/connect',
    {
      method: 'POST',
      body: JSON.stringify({ phoneNumber: phoneNumber || undefined }),
    },
    token
  );
}

export async function disconnectWhatsApp(token: string) {
  return apiFetch<DashboardState>('/api/admin/bot/disconnect', { method: 'POST' }, token);
}

export async function logoutWhatsApp(token: string) {
  return apiFetch<DashboardState>('/api/admin/bot/logout', { method: 'POST' }, token);
}

export async function pingWhatsAppHealth(token: string) {
  return apiFetch<DashboardState>('/api/admin/bot/ping-health', { method: 'POST' }, token);
}

export async function syncWhatsAppGroups(token: string) {
  return apiFetch<DashboardState>('/api/admin/bot/sync-groups', { method: 'POST' }, token);
}

export async function lookupGroupByLink(token: string, inviteLink: string) {
  return apiFetch<{ group: GroupLookupPreview; state: DashboardState }>(
    '/api/admin/bot/lookup-group-link',
    {
      method: 'POST',
      body: JSON.stringify({ inviteLink }),
    },
    token
  );
}

export async function syncGroupByLink(token: string, inviteLink: string) {
  return apiFetch<DashboardState>(
    '/api/admin/bot/sync-group-link',
    {
      method: 'POST',
      body: JSON.stringify({ inviteLink }),
    },
    token
  );
}

export async function selectParticipatingGroup(token: string, jid: string, inviteLink?: string) {
  return apiFetch<DashboardState>(
    '/api/admin/bot/select-group',
    {
      method: 'POST',
      body: JSON.stringify({ jid, inviteLink }),
    },
    token
  );
}

export async function clearTargetGroup(token: string) {
  return apiFetch<DashboardState>(
    '/api/admin/bot/target-group',
    {
      method: 'DELETE',
    },
    token
  );
}

export async function verifyTargetGroup(token: string) {
  return apiFetch<{
    verification: {
      jid: string;
      name: string;
      isMember: boolean;
      isAdmin: boolean;
      isAdminOnly: boolean;
      participantCount: number;
    };
    state: DashboardState;
  }>(
    '/api/admin/bot/verify-target-group',
    {
      method: 'POST',
    },
    token
  );
}

export async function welcomeSinceMidnight(token: string) {
  const d = new Date(); d.setHours(0,0,0,0);
  return apiFetch<{ ok: boolean; found: number; welcomed: number }>('/api/admin/welcome-since', { method: 'POST', body: JSON.stringify({ sinceMs: d.getTime() }) }, token);
}

export async function sendWelcomeTest(token: string) {
  return apiFetch<{ ok: boolean }>('/api/admin/bot/welcome-test', { method: 'POST', body: JSON.stringify({}) }, token);
}

export async function deleteChannelPost(token: string, at: string) {
  return apiFetch<{ ok: boolean; serverId: string; postAt: string }>('/api/admin/bot/channel-delete-post', { method: 'POST', body: JSON.stringify({ at }) }, token);
}

export async function syncWelcomeGroupByLink(token: string, inviteLink: string) {
  return apiFetch<DashboardState>(
    '/api/admin/bot/sync-welcome-group-link',
    {
      method: 'POST',
      body: JSON.stringify({ inviteLink }),
    },
    token
  );
}

export async function selectWelcomeGroup(token: string, jid: string, inviteLink?: string) {
  return apiFetch<DashboardState>(
    '/api/admin/bot/select-welcome-group',
    {
      method: 'POST',
      body: JSON.stringify({ jid, inviteLink }),
    },
    token
  );
}

export async function verifyWelcomeGroup(token: string) {
  return apiFetch<{
    verification: {
      jid: string;
      name: string;
      isMember: boolean;
      isAdmin: boolean;
      isAdminOnly: boolean;
      participantCount: number;
    };
    state: DashboardState;
  }>(
    '/api/admin/bot/verify-welcome-group',
    {
      method: 'POST',
    },
    token
  );
}

export async function clearWelcomeGroup(token: string) {
  return apiFetch<DashboardState>(
    '/api/admin/bot/welcome-group',
    {
      method: 'DELETE',
    },
    token
  );
}

export async function lookupChannelByLink(token: string, channelInput: string) {
  return apiFetch<{ channel: ChannelLookupPreview; state: DashboardState }>(
    '/api/admin/bot/lookup-channel-link',
    {
      method: 'POST',
      body: JSON.stringify({ channelInput }),
    },
    token
  );
}

export async function syncChannelByLink(token: string, channelInput: string) {
  return apiFetch<DashboardState>(
    '/api/admin/bot/sync-channel-link',
    {
      method: 'POST',
      body: JSON.stringify({ channelInput }),
    },
    token
  );
}

export async function verifyTargetChannel(token: string) {
  return apiFetch<{ verification: ChannelLookupPreview; state: DashboardState }>(
    '/api/admin/bot/verify-target-channel',
    {
      method: 'POST',
    },
    token
  );
}

export async function syncWhatsAppChannels(token: string) {
  return apiFetch<DashboardState>('/api/admin/bot/sync-channels', { method: 'POST' }, token);
}

export async function selectParticipatingChannel(token: string, jid: string) {
  return apiFetch<DashboardState>(
    '/api/admin/bot/select-channel',
    {
      method: 'POST',
      body: JSON.stringify({ jid }),
    },
    token
  );
}

export async function deleteChannel(token: string, jid: string) {
  return apiFetch<DashboardState>(
    `/api/admin/channels/${encodeURIComponent(jid)}`,
    {
      method: 'DELETE',
    },
    token
  );
}

export async function clearTargetChannel(token: string) {
  return apiFetch<DashboardState>(
    '/api/admin/bot/target-channel',
    {
      method: 'DELETE',
    },
    token
  );
}

export async function exportSessionBackup(token: string) {
  return apiFetch<{ sessionB64: string }>('/api/admin/bot/session-backup', {}, token);
}

export async function restoreSessionBackup(token: string, sessionB64: string) {
  return apiFetch<DashboardState>(
    '/api/admin/bot/session-restore',
    {
      method: 'POST',
      body: JSON.stringify({ sessionB64 }),
    },
    token
  );
}

export async function updateBotConfig(token: string, patch: Partial<BotConfig>) {
  return apiFetch<DashboardState>(
    '/api/admin/config',
    {
      method: 'PUT',
      body: JSON.stringify(patch),
    },
    token
  );
}

export async function updateGroup(
  token: string,
  jid: string,
  patch: { enabled?: boolean; welcomeEnabled?: boolean; name?: string }
) {
  return apiFetch<DashboardState>(
    `/api/admin/groups/${encodeURIComponent(jid)}`,
    {
      method: 'PATCH',
      body: JSON.stringify(patch),
    },
    token
  );
}

export async function deleteGroup(token: string, jid: string) {
  return apiFetch<DashboardState>(
    `/api/admin/groups/${encodeURIComponent(jid)}`,
    {
      method: 'DELETE',
    },
    token
  );
}

export async function clearAdminErrors(token: string) {
  return apiFetch<DashboardState>(
    '/api/admin/errors',
    {
      method: 'DELETE',
    },
    token
  );
}

export async function removePendingNotInGroup(adminToken: string) {
  return apiFetch<{ ok: boolean; removed: string[]; keptPending: string[] }>(
    '/api/admin/people/remove-pending-not-in-group',
    { method: 'POST', body: JSON.stringify({}) },
    adminToken
  );
}

export async function clearOldApproved(adminToken: string, before: string) {
  return apiFetch<{ ok: boolean; removed: number }>(
    '/api/admin/people/clear-old-approved',
    { method: 'POST', body: JSON.stringify({ before }) },
    adminToken
  );
}
