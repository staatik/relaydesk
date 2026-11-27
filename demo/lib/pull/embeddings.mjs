import {execFile} from 'node:child_process';
import {rmSync} from 'node:fs';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';

const exec = promisify(execFile);
const vectors = new Map();
let binary;
let queue = Promise.resolve();
async function build() {
  if (process.platform !== 'darwin') return null;
  const dir = await mkdtemp(join(tmpdir(), 'relaydesk-embed-'));
  const path = join(dir, 'embed');
  try {
    await exec('/usr/bin/clang', ['-fobjc-arc', '-framework', 'Foundation', '-framework', 'NaturalLanguage',
      fileURLToPath(new URL('embed.m', import.meta.url)), '-o', path], {timeout: 30000});
    process.once('exit', () => { try { rmSync(dir, {recursive:true,force:true}); } catch {} });
    return path;
  } catch {
    await rm(dir, {recursive: true, force: true});
    return null;
  }
}
async function encode(texts) {
  const result = new Map();
  const path = await (binary ??= build());
  if (!path) return result;
  const missing = [];
  for (const text of new Set(texts)) {
    if (vectors.has(text)) result.set(text, vectors.get(text));
    else missing.push(text);
  }
  for (let i = 0; i < missing.length; i += 128) {
    const batch = missing.slice(i, i + 128);
    const operation = exec(path, [], {encoding: 'buffer', maxBuffer: 4 * 1024 * 1024, timeout: 10000});
    operation.child.stdin.on('error', () => {});
    operation.child.stdin.end(JSON.stringify(batch));
    const {stdout} = await operation;
    const width = stdout.length / (batch.length * 4);
    if (!Number.isInteger(width) || !width) throw Error('Invalid sentence vectors');
    batch.forEach((text, row) => {
      const vector = new Float32Array(width);
      let norm = 0;
      for (let k = 0; k < width; k++) {
        vector[k] = stdout.readFloatLE(4 * (row * width + k));
        norm += vector[k] ** 2;
      }
      const magnitude = Math.sqrt(norm);
      if (magnitude) for (let k = 0; k < width; k++) vector[k] /= magnitude;
      if (vectors.size >= 4096) vectors.delete(vectors.keys().next().value);
      vectors.set(text, vector);
      result.set(text, vector);
    });
  }
  return result;
}
export function sentenceVectors(texts) {
  const job = queue.then(() => encode(texts)).catch(() => new Map());
  queue = job.then(() => {});
  return job;
}
