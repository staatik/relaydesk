import {mkdir, readFile, writeFile, unlink} from 'node:fs/promises';
import {join} from 'node:path';

// Only server-generated IDs reach this interface. Keys are never taken from filenames.
export async function objectStore(data, env=process.env) {
  if (env.RELAY_S3_BUCKET) {
    // Loaded only when S3 is configured, so the default local-file setup needs no AWS SDK.
    const {S3Client, PutObjectCommand, GetObjectCommand, DeleteObjectCommand}=await import('@aws-sdk/client-s3');
    const Bucket=env.RELAY_S3_BUCKET;
    const client=new S3Client({
      endpoint:env.RELAY_S3_ENDPOINT, region:env.RELAY_S3_REGION||'us-east-1',
      forcePathStyle:true, credentials:{accessKeyId:env.RELAY_S3_ACCESS_KEY,secretAccessKey:env.RELAY_S3_SECRET_KEY},
      requestChecksumCalculation:'WHEN_REQUIRED',responseChecksumValidation:'WHEN_REQUIRED'
    });
    return {name:'S3 · '+Bucket,
      put:(Key,Body)=>client.send(new PutObjectCommand({Bucket,Key,Body,ContentType:'application/octet-stream'})),
      async get(Key){const obj=await client.send(new GetObjectCommand({Bucket,Key}));return Buffer.from(await obj.Body.transformToByteArray())},
      remove:Key=>client.send(new DeleteObjectCommand({Bucket,Key}))
    };
  }
  const dir=join(data,'objects');await mkdir(dir,{recursive:true,mode:0o700});
  return {name:'Private local files',put:(id,bytes)=>writeFile(join(dir,id),bytes,{flag:'wx',mode:0o600}),
    get:id=>readFile(join(dir,id)),remove:id=>unlink(join(dir,id))};
}
