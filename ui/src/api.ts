let authToken = '';
let csrfToken = '';
let bootstrapInfo: {
  token: string;
  csrfToken: string;
  dataDir: string;
  mcpCommand: string;
  runtimeInfo?: {
    nodeVersion: string;
    sandboxAvailable: boolean;
    credentialBackend: string;
    credentialSecurityNote?: string;
    dbIntegrity: string;
    migrationBackupPath?: string | null;
  };
} | null = null;

export async function initApi() {
  if (bootstrapInfo) return bootstrapInfo;
  const res = await fetch('/api/bootstrap');
  if (!res.ok) throw new Error('Failed to connect to local VibeCI engine.');
  bootstrapInfo = await res.json();
  authToken = bootstrapInfo!.token;
  csrfToken = bootstrapInfo!.csrfToken;
  return bootstrapInfo!;
}

export function getAuthToken(): string {
  return authToken;
}

export async function apiRequest<T = any>(path: string, init?: RequestInit): Promise<T> {
  if (!authToken || !csrfToken) await initApi();
  const method = (init?.method ?? 'GET').toUpperCase();
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'X-VibeCI-Token': authToken,
    ...(method !== 'GET' && method !== 'HEAD' ? { 'X-VibeCI-CSRF': csrfToken } : {}),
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

export function screenshotUrl(projectId: string, reportId: string, fileName: string): string {
  return `/api/projects/${encodeURIComponent(projectId)}/browser-tests/${encodeURIComponent(reportId)}/screenshots/${encodeURIComponent(fileName)}?token=${encodeURIComponent(authToken)}`;
}
