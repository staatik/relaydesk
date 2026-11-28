import {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  DeleteObjectCommand,
} from '@aws-sdk/client-s3';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, rename, stat, unlink } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fail } from '../errors.js';

export interface StreamPutResult {
  sizeBytes: number;
  sha256: string;
}

export interface ObjectStore {
  readonly name: string;
  putStream(
    objectKey: string,
    source: Readable,
    maxBytes: number,
  ): Promise<StreamPutResult>;
  getVerifiedBuffer(
    objectKey: string,
    expectedSha256: string,
    maxBytes: number,
  ): Promise<Buffer>;
  remove(objectKey: string): Promise<void>;
}

const KEY_PATTERN = /^[a-f0-9-]{36}$/;

function assertSafeKey(key: string): void {
  if (!KEY_PATTERN.test(key)) {
    throw new Error('Refusing unsafe object storage key');
  }
}

export async function createObjectStore(options: {
  dataDir: string;
  s3?: {
    endpoint?: string;
    bucket: string;
    region: string;
    accessKeyId: string;
    secretAccessKey: string;
  };
}): Promise<ObjectStore> {
  const tmpDir = resolve(options.dataDir, 'tmp-uploads');
  await mkdir(tmpDir, { recursive: true, mode: 0o700 });

  if (options.s3?.bucket) {
    const Bucket = options.s3.bucket;
    const client = new S3Client({
      endpoint: options.s3.endpoint,
      region: options.s3.region,
      forcePathStyle: Boolean(options.s3.endpoint),
      credentials: {
        accessKeyId: options.s3.accessKeyId,
        secretAccessKey: options.s3.secretAccessKey,
      },
    });

    return {
      name: `S3 · ${Bucket}`,
      async putStream(objectKey, source, maxBytes) {
        assertSafeKey(objectKey);
        // Stream to bounded local staging file while computing SHA-256 in O(1) RAM,
        // then stream to S3 with exact ContentLength and SHA-256 metadata.
        const stagePath = join(tmpDir, `${objectKey}.${randomUUID()}.part`);
        const hasher = createHash('sha256');
        let sizeBytes = 0;

        const meter = new Transform({
          transform(chunk: Buffer, _enc, cb) {
            sizeBytes += chunk.length;
            if (sizeBytes > maxBytes) {
              cb(
                Object.assign(new Error('Payload too large.'), {
                  status: 413,
                  code: 'PAYLOAD_TOO_LARGE',
                }),
              );
              return;
            }
            hasher.update(chunk);
            cb(null, chunk);
          },
        });

        try {
          await pipeline(
            source,
            meter,
            createWriteStream(stagePath, { flags: 'wx', mode: 0o600 }),
          );
          const sha256 = hasher.digest('hex');
          await client.send(
            new PutObjectCommand({
              Bucket,
              Key: objectKey,
              Body: createReadStream(stagePath),
              ContentLength: sizeBytes,
              ContentType: 'application/octet-stream',
            }),
          );
          return { sizeBytes, sha256 };
        } finally {
          await unlink(stagePath).catch(() => {});
        }
      },

      async getVerifiedBuffer(objectKey, expectedSha256, maxBytes) {
        assertSafeKey(objectKey);
        const obj = await client.send(new GetObjectCommand({ Bucket, Key: objectKey }));
        if (!obj.Body) {
          fail(502, 'Stored artifact body missing.', 'ARTIFACT_MISSING');
        }
        const hasher = createHash('sha256');
        const chunks: Buffer[] = [];
        let total = 0;
        for await (const chunk of obj.Body as AsyncIterable<Uint8Array>) {
          const buf = Buffer.from(chunk);
          total += buf.length;
          if (total > maxBytes) {
            fail(502, 'Stored artifact exceeded size bound.', 'INTEGRITY_ERROR');
          }
          hasher.update(buf);
          chunks.push(buf);
        }
        const actual = hasher.digest('hex');
        if (actual !== expectedSha256) {
          fail(502, 'Stored artifact failed SHA-256 verification.', 'INTEGRITY_ERROR');
        }
        return Buffer.concat(chunks);
      },

      async remove(objectKey) {
        assertSafeKey(objectKey);
        await client.send(new DeleteObjectCommand({ Bucket, Key: objectKey })).catch(() => {});
      },
    };
  }

  // Confined private local filesystem store
  const objectsDir = resolve(options.dataDir, 'objects');
  await mkdir(objectsDir, { recursive: true, mode: 0o700 });

  function confinedPath(key: string): string {
    assertSafeKey(key);
    const full = resolve(objectsDir, key);
    if (!full.startsWith(objectsDir + sep)) {
      throw new Error('Object path escaped storage directory');
    }
    return full;
  }

  return {
    name: 'Private local files',
    async putStream(objectKey, source, maxBytes) {
      const targetPath = confinedPath(objectKey);
      const stagePath = join(tmpDir, `${objectKey}.${randomUUID()}.part`);
      const hasher = createHash('sha256');
      let sizeBytes = 0;

      const meter = new Transform({
        transform(chunk: Buffer, _enc, cb) {
          sizeBytes += chunk.length;
          if (sizeBytes > maxBytes) {
            cb(
              Object.assign(new Error('Payload too large.'), {
                status: 413,
                code: 'PAYLOAD_TOO_LARGE',
              }),
            );
            return;
          }
          hasher.update(chunk);
          cb(null, chunk);
        },
      });

      try {
        await pipeline(
          source,
          meter,
          createWriteStream(stagePath, { flags: 'wx', mode: 0o600 }),
        );
        await rename(stagePath, targetPath);
        return { sizeBytes, sha256: hasher.digest('hex') };
      } catch (err) {
        await unlink(stagePath).catch(() => {});
        throw err;
      }
    },

    async getVerifiedBuffer(objectKey, expectedSha256, maxBytes) {
      const targetPath = confinedPath(objectKey);
      try {
        const info = await stat(targetPath);
        if (info.size > maxBytes) {
          fail(502, 'Stored artifact exceeded size bound.', 'INTEGRITY_ERROR');
        }
      } catch (err: any) {
        if (err?.status) throw err;
        fail(502, 'Stored artifact unavailable on storage backend.', 'ARTIFACT_MISSING');
      }

      const hasher = createHash('sha256');
      const chunks: Buffer[] = [];
      let total = 0;
      for await (const chunk of createReadStream(targetPath)) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        total += buf.length;
        if (total > maxBytes) {
          fail(502, 'Stored artifact exceeded size bound.', 'INTEGRITY_ERROR');
        }
        hasher.update(buf);
        chunks.push(buf);
      }
      if (hasher.digest('hex') !== expectedSha256) {
        fail(502, 'Stored artifact failed SHA-256 verification.', 'INTEGRITY_ERROR');
      }
      return Buffer.concat(chunks);
    },

    async remove(objectKey) {
      const targetPath = confinedPath(objectKey);
      await unlink(targetPath).catch(() => {});
    },
  };
}
