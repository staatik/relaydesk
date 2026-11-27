import {spawn} from 'node:child_process';
import {existsSync,mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {randomBytes} from 'node:crypto';
process.umask(0o077);
const root=fileURLToPath(new URL('../../',import.meta.url));
const data=resolve(process.env.RELAYDESK_DATA||join(root,'.local'));
const dir=join(data,'seaweed');mkdirSync(dir,{recursive:true});
const settings=join(data,'s3.json');
if(!existsSync(settings))writeFileSync(settings,JSON.stringify({
  RELAY_S3_ENDPOINT:'http://127.0.0.1:18743',RELAY_S3_BUCKET:'relaydesk-artifacts',
  RELAY_S3_ACCESS_KEY:randomBytes(16).toString('hex'),RELAY_S3_SECRET_KEY:randomBytes(32).toString('hex')
}),{flag:'wx',mode:0o600});
const config=JSON.parse(readFileSync(settings));
const identity=join(dir,'identity.json');
writeFileSync(identity,JSON.stringify({identities:[{name:'relaydesk-local',credentials:[{accessKey:config.RELAY_S3_ACCESS_KEY,secretKey:config.RELAY_S3_SECRET_KEY}],actions:['Admin','Read','List','Write','Tagging']}]}),{mode:0o600});
const bin=process.argv[2]||process.env.RELAY_WEED_BIN||'weed';
const child=spawn(bin,['mini','-dir='+dir,'-ip=127.0.0.1','-ip.bind=127.0.0.1','-admin.ui=false','-webdav=false','-master.telemetry=false','-master.port=18744','-volume.port=18745','-filer.port=18746','-s3.port=18743','-s3.port.iceberg=0','-s3.config='+identity,'-bucket=relaydesk-artifacts','-volume.max=4','-master.volumeSizeLimitMB=64'],{cwd:dir,stdio:'inherit'});
child.on('error',e=>{console.error(e.message);process.exitCode=1});
for(const sig of ['SIGINT','SIGTERM'])process.on(sig,()=>child.kill(sig));
child.on('exit',code=>{process.exitCode=code||0});
