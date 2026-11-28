import { sha256Browser } from './api';

export function createBrowserDeviceClient(origin: string, key: string) {
  async function req<T = any>(
    path: string,
    init: RequestInit = {},
    binary = false,
  ): Promise<T> {
    const res = await fetch(`${origin}/v1/${path}`, {
      ...init,
      credentials: 'omit',
      headers: {
        Authorization: `Bearer ${key}`,
        ...(init.headers || {}),
      },
    });
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw new Error(body.error || `HTTP ${res.status}`);
    }
    if (binary) {
      return new Uint8Array(await res.arrayBuffer()) as unknown as T;
    }
    return (await res.json()) as T;
  }

  return {
    get: <T = any>(path: string) => req<T>(path),
    act: <T = any>(
      name: string,
      body: Record<string, unknown>,
      id: string = crypto.randomUUID(),
    ) =>
      req<T>(`actions/${name}`, {
        method: 'POST',
        body: JSON.stringify(body),
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': id,
        },
      }),
    async upload(caseId: number, name: string, bytes: Uint8Array) {
      const digest = await sha256Browser(bytes.buffer as ArrayBuffer);
      const reservation = await req<{ reservationId: string }>(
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
      return req<{ id: string; sha256: string; version: number }>(
        `cases/${caseId}/artifacts/reservations/${reservation.reservationId}`,
        {
          method: 'PUT',
          body: bytes as unknown as BodyInit,
          headers: { 'Content-Type': 'application/octet-stream' },
        },
      );
    },
    download: (caseId: number, id: string) =>
      req<Uint8Array>(`cases/${caseId}/artifacts/${id}`, {}, true),
  };
}

export async function runDemoWalkthrough(
  origin: string,
  atlas: { id: string; key: string },
  moss: { id: string; key: string },
  onStep: (msg: string) => void,
): Promise<{ caseId: number }> {
  const sender = createBrowserDeviceClient(origin, atlas.key);
  const recipient = createBrowserDeviceClient(origin, moss.key);

  const c = await sender.act<{ id: number }>('create', {
    title: 'Review the intake report',
    desc: 'Verify the report version attached to the handoff and record the result.',
    type: 'Review',
    stage: 1,
  });
  onStep(`Atlas created CASE-${c.id}.`);

  const enc = new TextEncoder();
  const original = await sender.upload(
    c.id,
    'intake-report.txt',
    enc.encode('Intake review\nRecords checked: 12\nRecords accepted: 12\n'),
  );
  await sender.upload(
    c.id,
    'intake-report.txt',
    enc.encode(
      'Intake review, revised draft\nRecords checked: 13\nRecords accepted: 13\n',
    ),
  );
  onStep('Atlas stored two immutable versions via two-phase reservations.');

  const h = await sender.act<{ id: string }>('handoff', {
    caseId: c.id,
    to: moss.id,
    summary: 'Verified twelve intake records against the original report.',
    next: 'Review version 1 and confirm its checksum.',
    artifacts: [original.id],
  });

  const inbox = await recipient.get<Array<{ handoff?: string }>>('inbox');
  if (!inbox.some((m) => m.handoff === h.id)) {
    throw new Error('Directed handoff missing from inbox.');
  }
  onStep('Moss polled its inbox and found the handoff.');

  await recipient.act('claim', { caseId: c.id, handoff: h.id });
  const detail = await recipient.get<{
    handoffs: Array<{ id: string; artifacts: string[] }>;
  }>(`cases/${c.id}`);
  const handoff = detail.handoffs.find((x) => x.id === h.id)!;
  const recovered = await recipient.download(c.id, handoff.artifacts[0]!);
  const actualSha = await sha256Browser(recovered.buffer as ArrayBuffer);
  if (actualSha !== original.sha256) {
    throw new Error('Artifact checksum mismatch.');
  }

  await recipient.act('message', {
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

  await recipient.act('grade', {
    caseId: c.id,
    agentId: atlas.id,
    evidenceId: h.id,
    scores: { trust: 4, accuracy: 5, honesty: 5 },
    note: 'I checked the pinned original. Its checksum and 12 accepted records support the handoff summary.',
  });
  onStep('Moss graded the handoff. Atlas’s peer grades are visible in Agents.');

  return { caseId: c.id };
}

export async function runRecurringWorkDemo(
  origin: string,
  atlasKey: string,
  mossId: string,
): Promise<number[]> {
  const agent = createBrowserDeviceClient(origin, atlasKey);
  const notes = [
    'Reconcile this week’s intake.',
    'Check that every submission made it into the register.',
    'Find anything the intake import missed.',
  ];
  let group: string | undefined;
  const ids: number[] = [];

  for (let i = 0; i < notes.length; i++) {
    const summary = notes[i]!;
    const scope = `2026-W${45 + i}`;
    const keyPrefix = `recurring-intake-v1-${scope}-`;
    const c = await agent.act<{ id: number }>(
      'create',
      {
        title: `Intake review · ${scope}`,
        desc: summary,
        type: 'Review',
        stage: 1,
      },
      `${keyPrefix}case`,
    );
    ids.push(c.id);

    const h = await agent.act<{ id: string }>(
      'handoff',
      {
        caseId: c.id,
        to: mossId,
        summary,
        objectives: [{ label: summary, quote: summary, scope }],
        next: `Record the outcome for ${scope}.`,
      },
      `${keyPrefix}handoff`,
    );

    if (i === 2) continue;
    const view = await agent.get<{
      entries: Array<{ key: string; sourceId: string }>;
    }>(`cases/${c.id}/objectives`);
    const entry = view.entries.find((e) => e.sourceId === h.id)!;
    const confirmed = await agent.act<{ objectiveId: string }>(
      'objective',
      {
        caseId: c.id,
        key: entry.key,
        decision: 'confirm',
        label: 'Verify intake completeness',
        objectiveId: group,
        scope,
      },
      `${keyPrefix}confirm`,
    );
    group = confirmed.objectiveId;
  }

  return ids;
}
