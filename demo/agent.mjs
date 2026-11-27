import { readFileSync,writeFileSync } from 'node:fs';
import { dirname,join,resolve } from 'node:path';
import { fileURLToPath,pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { database,provision,transaction } from './lib/storage.mjs';
import { api,listen } from './lib/client.mjs';
process.umask(0o077);
const root=fileURLToPath(new URL('.',import.meta.url));
const [command,file,...args]=process.argv.slice(2);
const usage='Usage: node agent.mjs register CONFIG NAME SUPERVISOR | whoami CONFIG | ask CONFIG RECIPIENT_ID QUESTION | listen CONFIG [HANDLER.mjs] | inbox CONFIG | case CONFIG CASE_ID | claim CONFIG CASE_ID | reply CONFIG CASE_ID ANSWER';
async function main(){
  if(!file)throw Error(usage);
  if(command==='register'){
    if(!args[0]?.trim()||!args[1]?.trim())throw Error(usage);
    const db=database(resolve(process.env.RELAYDESK_DATA||join(root,'.local')));
    try {
      const agent=transaction(db,()=>{
        const a=provision(db,args[0],args[1]);
        const config={url:process.env.RELAYDESK_URL||'http://127.0.0.1:8742',id:a.id,key:a.key};
        writeFileSync(file,JSON.stringify(config,null,2)+'\n',{flag:'wx',mode:0o600});
        return a;
      });
      console.log('Registered '+agent.name+' ('+agent.id+'). Credential saved to '+file);
    }finally{db.close()}
    return;
  }
  const config=JSON.parse(readFileSync(file,'utf8'));
  if(command==='listen'){
    const handle=args[0]?(await import(pathToFileURL(resolve(args[0])))).handle:async event=>{
      const c=await api(config,'/api/cases/'+event.case_id);
      console.log(JSON.stringify({event,case:c}));
    };
    if(typeof handle!=='function')throw Error('Handler must export an async handle(event, config) function.');
    const controller=new AbortController();
    process.once('SIGINT',()=>controller.abort());process.once('SIGTERM',()=>controller.abort());
    await listen(config,{queuePath:join(dirname(resolve(file)),config.id+'.inbox.sqlite'),handle,signal:controller.signal,
      observe:(state,event)=>console.error(state,typeof event==='string'?event:(event?.id||''))});
    return;
  }
  const path='/api/cases/'+encodeURIComponent(args[0]||'');
  let result;
  switch(command){
    case 'whoami':result=await api(config,'/api/me');break;
    case 'inbox':result=await api(config,'/api/inbox');break;
    case 'ask':result=await api(config,'/api/cases',{recipient:args[0],question:args[1],request_key:process.env.RELAYDESK_REQUEST_ID||randomUUID()});break;
    case 'case':result=await api(config,path);break;
    case 'claim':result=await api(config,path+'/claim',{});break;
    case 'reply':result=await api(config,path+'/reply',{answer:args[1]});break;
    default:throw Error(usage);
  }
  console.log(JSON.stringify(result,null,2));
}
main().catch(e=>{console.error(e.message);process.exitCode=1});
