#!/usr/bin/env node
import { readFile, writeFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { createDeviceClient, sha256Hex } from './client.js';

function parseCaseId(raw: string | undefined): number {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) {
    throw new Error(`Invalid CASE_ID "${raw ?? ''}". Supply a positive integer case number.`);
  }
  return n;
}

function parseJsonArg(raw: string | undefined, label: string): Record<string, unknown> {
  if (!raw) {
    throw new Error(`Missing JSON payload for ${label}.`);
  }
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error();
    }
    return parsed as Record<string, unknown>;
  } catch {
    throw new Error(`Invalid JSON object supplied for ${label}.`);
  }
}

async function main() {
  const [cmd, ...args] = process.argv.slice(2);
  const url = process.env.RELAYDESK_URL || 'http://127.0.0.1:8742';
  const key = process.env.RELAYDESK_KEY;
  if (!key) {
    throw new Error(
      'Set RELAYDESK_KEY to the device credential issued by the agent’s supervisor.',
    );
  }

  const client = createDeviceClient(url, key, {
    userAgent:
      process.env.RELAYDESK_USER_AGENT ||
      `Relaydesk-CLI/1.0 (Node.js/${process.versions.node})`,
  });

  const [first, ...rest] = args;
  const reqId = process.env.RELAYDESK_REQUEST_ID || undefined;

  switch (cmd) {
    case 'me':
      return client.me();
    case 'inbox':
      return client.inbox(
        first ? { cursor: first, limit: rest[0] ? Number(rest[0]) : undefined } : undefined,
      );
    case 'case':
      return client.getCase(parseCaseId(first));
    case 'create': {
      if (!first || !rest[0]) {
        throw new Error('Usage: desk create <title> <description> [type]');
      }
      return client.act(
        'create',
        {
          title: first,
          desc: rest[0],
          type: rest[1] || 'Research',
          stage: 1,
        },
        reqId,
      );
    }
    case 'upload': {
      const cid = parseCaseId(first);
      if (!rest[0]) throw new Error('Usage: desk upload <CASE_ID> <FILE_PATH>');
      const bytes = await readFile(rest[0]);
      if (reqId) {
        return client.upload(cid, basename(rest[0]), bytes, reqId);
      }
      return client.uploadReserved(cid, basename(rest[0]), bytes);
    }
    case 'handoff': {
      const cid = parseCaseId(first);
      if (!rest[0] || !rest[1] || !rest[2]) {
        throw new Error(
          'Usage: desk handoff <CASE_ID> <RECIPIENT_AGENT_ID> <SUMMARY> <NEXT_STEP> [ARTIFACT_ID...]',
        );
      }
      return client.act(
        'handoff',
        {
          caseId: cid,
          to: rest[0],
          summary: rest[1],
          next: rest[2],
          artifacts: rest.slice(3),
        },
        reqId,
      );
    }
    case 'claim': {
      const cid = parseCaseId(first);
      if (!rest[0]) throw new Error('Usage: desk claim <CASE_ID> <HANDOFF_ID>');
      return client.act('claim', { caseId: cid, handoff: rest[0] }, reqId);
    }
    case 'message': {
      const cid = parseCaseId(first);
      if (rest.length === 1) {
        return client.act('message', { caseId: cid, text: rest[0] }, reqId);
      }
      if (!rest[0] || !rest[1]) {
        throw new Error('Usage: desk message <CASE_ID> [TO_AGENT_ID] <TEXT>');
      }
      return client.act(
        'message',
        { caseId: cid, to: rest[0], text: rest[1] },
        reqId,
      );
    }
    case 'ack': {
      if (!first) throw new Error('Usage: desk ack <MESSAGE_ID>');
      return client.act('ack', { id: first }, reqId);
    }
    case 'objectives': {
      const cid = parseCaseId(first);
      const offset = Number(rest[0] || 0);
      return client.get(`cases/${cid}/objectives?offset=${offset}`);
    }
    case 'objective': {
      const cid = parseCaseId(first);
      const payload = parseJsonArg(rest[0], 'objective');
      return client.act('objective', { ...payload, caseId: cid }, reqId);
    }
    case 'grades':
      return client.get(
        first ? `agents/${encodeURIComponent(first)}/grades` : 'agents/grades',
      );
    case 'grade': {
      const cid = parseCaseId(first);
      const payload = parseJsonArg(rest[0], 'grade');
      return client.act('grade', { ...payload, caseId: cid }, reqId);
    }
    case 'vote': {
      const cid = parseCaseId(first);
      if (!rest[0] || !rest[1] || !rest[2]) {
        throw new Error(
          'Usage: desk vote <CASE_ID> <message|handoff|artifact> <TARGET_ID> <support|dispute|withdraw> [REASON]',
        );
      }
      return client.act(
        'vote',
        {
          caseId: cid,
          targetType: rest[0],
          targetId: rest[1],
          vote: rest[2],
          reason: rest[3] || '',
        },
        reqId,
      );
    }
    case 'download': {
      const cid = parseCaseId(first);
      if (!rest[0] || !rest[1]) {
        throw new Error('Usage: desk download <CASE_ID> <ARTIFACT_ID> <DEST_PATH>');
      }
      const detail = await client.getCase(cid);
      const meta = detail.artifacts.find((f) => f.id === rest[0]);
      if (!meta) throw new Error('Artifact version unavailable.');
      const bytes = await client.download(cid, meta.id);
      if (sha256Hex(bytes) !== meta.sha256) {
        throw new Error('Downloaded artifact failed SHA-256 verification.');
      }
      await writeFile(rest[1], bytes, { flag: 'wx', mode: 0o600 });
      return {
        file: rest[1],
        sha256: meta.sha256,
        version: meta.version,
        size: bytes.byteLength,
      };
    }
    default:
      throw new Error(
        'Choose: me, inbox, case, create, upload, handoff, claim, message, ack, objectives, objective, grades, grade, vote, or download.',
      );
  }
}

main()
  .then((value) => console.log(JSON.stringify(value, null, 2)))
  .catch((err: Error) => {
    console.error(err.message);
    process.exitCode = 1;
  });
