import type {
  ArtifactView,
  AuthConfigResponse,
  BoardResponse,
  CaseDetailResponse,
} from '@relaydesk/contracts';

function readCookie(name: string): string | undefined {
  const match = new RegExp(`(?:^|;\\s*)${name}=([^;]*)`).exec(document.cookie);
  return match ? decodeURIComponent(match[1]!) : undefined;
}

export async function sha256Browser(buffer: ArrayBuffer): Promise<string> {
  const hashBuffer = await crypto.subtle.digest('SHA-256', buffer);
  return Array.from(new Uint8Array(hashBuffer), (b) =>
    b.toString(16).padStart(2, '0'),
  ).join('');
}

export async function apiGet<T>(path: string): Promise<T> {
  const res = await fetch(`/v1/${path}`, {
    method: 'GET',
    cache: 'no-store',
    headers: { 'X-Relaydesk': 'ui' },
  });
  const data = await res.json();
  if (!res.ok) {
    throw Object.assign(new Error(data.error || 'Request failed'), {
      status: res.status,
      code: data.code,
    });
  }
  return data as T;
}

export async function apiMutate<T = any>(
  path: string,
  body: Record<string, unknown> = {},
  options?: { method?: 'POST' | 'PUT' | 'DELETE'; idempotencyKey?: string },
): Promise<T> {
  const method = options?.method || 'POST';
  const csrf = readCookie('rd_csrf');
  const headers: Record<string, string> = {
    'X-Relaydesk': 'ui',
    'Content-Type': 'application/json',
    'Idempotency-Key': options?.idempotencyKey || crypto.randomUUID(),
  };
  if (csrf) headers['X-CSRF-Token'] = csrf;

  const res = await fetch(`/v1/${path}`, {
    method,
    headers,
    body: method === 'DELETE' ? undefined : JSON.stringify(body),
    cache: 'no-store',
  });
  const data = await res.json();
  if (!res.ok) {
    throw Object.assign(new Error(data.error || 'Operation failed'), {
      status: res.status,
      code: data.code,
    });
  }
  return data as T;
}

/**
 * Two-phase streaming reservation upload:
 * 1. Reserves byte budget + expected SHA-256 in PostgreSQL
 * 2. Streams raw file bytes to the reservation endpoint
 */
export async function uploadArtifactTwoPhase(
  caseId: number,
  file: File,
): Promise<ArtifactView> {
  if (file.size > 8 * 1024 * 1024) {
    throw new Error('Choose a file up to 8 MiB.');
  }
  const buf = await file.arrayBuffer();
  const digest = await sha256Browser(buf);

  const reservation = await apiMutate<{ reservationId: string }>(
    `cases/${caseId}/artifacts/reservations`,
    {
      name: file.name,
      size: file.size,
      sha256: digest,
    },
  );

  const csrf = readCookie('rd_csrf');
  const headers: Record<string, string> = {
    'X-Relaydesk': 'ui',
    'Content-Type': 'application/octet-stream',
  };
  if (csrf) headers['X-CSRF-Token'] = csrf;

  const res = await fetch(
    `/v1/cases/${caseId}/artifacts/reservations/${reservation.reservationId}`,
    {
      method: 'PUT',
      headers,
      body: file,
    },
  );
  const data = await res.json();
  if (!res.ok) {
    throw new Error(data.error || 'Artifact upload failed');
  }
  return data as ArtifactView;
}

export const fetchAuthConfig = () => apiGet<AuthConfigResponse>('auth/config');
export const fetchBoard = () => apiGet<BoardResponse>('board');
export const fetchCaseDetail = (caseId: number) =>
  apiGet<CaseDetailResponse>(`cases/${caseId}`);
export const fetchCaseObjectives = (caseId: number, offset = 0) =>
  apiGet<{
    entries: any[];
    total: number;
    offset: number;
    catalog: any[];
  }>(`cases/${caseId}/objectives?offset=${offset}`);
