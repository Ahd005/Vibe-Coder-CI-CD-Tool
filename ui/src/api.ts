let authToken = '';
let bootstrapInfo: {
  token: string;
  dataDir: string;
  mcpCommand: string;
  runtimeInfo?: {
    nodeVersion: string;
    sandboxAvailable: boolean;
    credentialBackend: string;
    dbIntegrity: string;
  };
} | null = null;

export async function initApi() {
  if (bootstrapInfo) return bootstrapInfo;
  const res = await fetch('/api/bootstrap');
  if (!res.ok) throw new Error('Failed to connect to local VibeCI engine.');
  bootstrapInfo = await res.json();
  authToken = bootstrapInfo!.token;
  return bootstrapInfo!;
}

export function getAuthToken(): string {
  return authToken;
}

export async function apiRequest<T = any>(path: string, init?: RequestInit): Promise<T> {
  if (!authToken) await initApi();
  const method = (init?.method ?? 'GET').toUpperCase();
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'X-VibeCI-Token': authToken,
    ...(method !== 'GET' && method !== 'HEAD' ? { 'X-VibeCI-CSRF': '1' } : {}),
    ...((init?.headers as Record<string, string>) ?? {}),
  };
  const res = await fetch(path, { ...init, headers });
  const text = await res.text();
  let data: any;
  try {
    data = JSON.parse(text);
  } catch {
    data = { raw: text };
  }
  if (!res.ok) {
    throw new Error(data?.error || `Request failed (${res.status})`);
  }
  return data as T;
}

export function downloadReportUrl(projectId: string, format: 'html' | 'json' | 'markdown'): string {
  return `/api/projects/${encodeURIComponent(projectId)}/report/${format}?token=${encodeURIComponent(authToken)}`;
}
