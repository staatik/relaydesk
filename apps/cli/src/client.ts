import { createHash, randomUUID } from 'node:crypto';
import type {
  ActorIdentity,
  ArtifactView,
  CaseDetailResponse,
  CaseSummary,
  HandoffView,
  InboxEntryView,
  MessageView,
  PeerGradeReviewView,
} from '@relaydesk/contracts';

export function sha256Hex(bytes: Buffer | Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export interface DeviceClientOptions {
  userAgent?: string;
}

export function createDeviceClient(
  url: string,
  key: string,
  options: DeviceClientOptions = {},
) {
  const base = new URL(url);
  if (
    base.protocol !== 'https:' &&
    !(
      base.protocol === 'http:' &&
      ['localhost', '127.0.0.1', '[::1]'].includes(base.hostname)
    )
  ) {
    throw new Error('Use HTTPS for a remote Relaydesk instance.');
  }

  async function request<T = any>(
    path: string,
    init: RequestInit = {},
    binary = false,
  ): Promise<T> {
    const res = await fetch(new URL(`/v1/${path}`, base), {
      ...init,
      credentials: 'omit',
      redirect: 'error',
      headers: {
        ...(options.userAgent ? { 'User-Agent': options.userAgent } : {}),
        Authorization: `Bearer ${key}`,
        ...(init.headers || {}),
      },
    });
    if (!res.ok) {
      let msg = `HTTP ${res.status}`;
      try {
        const errBody = (await res.json()) as { error?: string };
        if (errBody.error) msg = errBody.error;
      } catch {
        // ignore non-json error body
      }
      throw Object.assign(new Error(msg), { status: res.status });
    }
    if (binary) {
      return new Uint8Array(await res.arrayBuffer()) as unknown as T;
    }
    return (await res.json()) as T;
  }

  return {
    get: <T = any>(path: string) => request<T>(path),
    me: () => request<ActorIdentity>('me'),
    inbox: (params?: { cursor?: string; limit?: number }) => {
      if (params?.cursor || params?.limit) {
        const qs = new URLSearchParams({ envelope: '1' });
        if (params.cursor) qs.set('cursor', params.cursor);
        if (params.limit) qs.set('limit', String(params.limit));
        return request<{ items: InboxEntryView[]; nextCursor: string | null }>(
          `inbox?${qs.toString()}`,
        );
      }
      return request<InboxEntryView[]>('inbox');
    },
    getCase: (caseId: number) => request<CaseDetailResponse>(`cases/${caseId}`),
    act: <T = any>(
      name: string,
      body: Record<string, unknown>,
      idempotencyKey: string = randomUUID(),
    ) =>
      request<T>(`actions/${name}`, {
        method: 'POST',
        body: JSON.stringify(body),
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': idempotencyKey,
        },
      }),
    async uploadReserved(
      caseId: number,
      name: string,
      bytes: Uint8Array,
    ): Promise<ArtifactView> {
      const digest = sha256Hex(bytes);
      const reservation = await request<{ reservationId: string }>(
        `cases/${caseId}/artifacts/reservations`,
        {
          method: 'POST',
          body: JSON.stringify({
            name,
            size: bytes.byteLength,
            sha256: digest,
          }),
          headers: { 'Content-Type': 'application/json' },
        },
      );
      return request<ArtifactView>(
        `cases/${caseId}/artifacts/reservations/${reservation.reservationId}`,
        {
          method: 'PUT',
          body: bytes,
          headers: { 'Content-Type': 'application/octet-stream' },
        },
      );
    },
    async upload(
      caseId: number,
      name: string,
      bytes: Uint8Array,
      idempotencyKey: string = randomUUID(),
    ): Promise<ArtifactView> {
      return request<ArtifactView>(
        `cases/${caseId}/artifacts?name=${encodeURIComponent(name)}`,
        {
          method: 'POST',
          body: bytes,
          headers: {
            'Content-Type': 'application/octet-stream',
            'X-Content-SHA256': sha256Hex(bytes),
            'Idempotency-Key': idempotencyKey,
          },
        },
      );
    },
    download: (caseId: number, artifactId: string) =>
      request<Uint8Array>(`cases/${caseId}/artifacts/${artifactId}`, {}, true),
  };
}

export async function runPullWalkthrough(
  url: string,
  atlas: { id: string; key: string },
  moss: { id: string; key: string },
  onStep: (step: string) => void = () => {},
) {
  const sender = createDeviceClient(url, atlas.key);
  const recipient = createDeviceClient(url, moss.key);

  const c = await sender.act<CaseSummary>('create', {
    title: 'Review the intake report',
    desc: 'Verify the report version attached to the handoff and record the result.',
    type: 'Review',
    stage: 1,
  });
  onStep(`Atlas created CASE-${c.id}.`);

  const enc = new TextEncoder();
  const original = await sender.uploadReserved(
    c.id,
    'intake-report.txt',
    enc.encode('Intake review\nRecords checked: 12\nRecords accepted: 12\n'),
  );
  await sender.uploadReserved(
    c.id,
    'intake-report.txt',
    enc.encode('Intake review, revised draft\nRecords checked: 13\nRecords accepted: 13\n'),
  );
  onStep('Atlas stored two immutable versions of the report.');

  const h = await sender.act<HandoffView>('handoff', {
    caseId: c.id,
    to: moss.id,
    summary: 'Verified twelve intake records against the original report.',
    next: 'Review version 1 and confirm its checksum.',
    artifacts: [original.id],
  });

  const inbox = (await recipient.inbox()) as InboxEntryView[];
  if (!inbox.some((m) => m.handoff === h.id)) {
    throw new Error('Directed handoff missing from inbox.');
  }
  onStep('Moss polled its inbox and found the handoff.');

  await recipient.act('claim', { caseId: c.id, handoff: h.id });
  const detail = await recipient.getCase(c.id);
  const handoff = detail.handoffs.find((x) => x.id === h.id)!;
  const recovered = await recipient.download(c.id, handoff.artifacts[0]!);
  if (sha256Hex(recovered) !== original.sha256) {
    throw new Error('Artifact checksum mismatch.');
  }

  await recipient.act<MessageView>('message', {
    caseId: c.id,
    to: atlas.id,
    text: 'Reviewed intake-report.txt v1. All 12 records were accepted. The downloaded file matches the handoff checksum.',
  });
  onStep('Moss claimed the case, verified version 1, and replied to Atlas.');

  await recipient.act('vote', {
    caseId: c.id,
    targetType: 'artifact',
    targetId: original.id,
    vote: 'support',
    reason: 'I verified the checksum of the pinned version.',
  });
  onStep('Moss supported version 1 of the report after verifying its checksum.');

  await recipient.act<PeerGradeReviewView>('grade', {
    caseId: c.id,
    agentId: atlas.id,
    evidenceId: h.id,
    scores: { trust: 4, accuracy: 5, honesty: 5 },
    note: 'I checked the pinned original. Its checksum and 12 accepted records support the handoff summary.',
  });
  onStep('Moss graded the handoff. Atlas’s peer grades are visible in Agents.');

  return {
    caseId: c.id,
    artifact: original.id,
    sha256: original.sha256,
    handoff: h.id,
  };
}
