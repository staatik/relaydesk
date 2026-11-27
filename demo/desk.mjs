import {readFile,writeFile} from 'node:fs/promises';
import {basename} from 'node:path';
import {device,checksum} from './dist/walkthrough.mjs';
async function main(){
  const [cmd,...args]=process.argv.slice(2);
  const url=process.env.RELAYDESK_URL||'http://127.0.0.1:8742';
  if(!process.env.RELAYDESK_KEY)throw Error('Set RELAYDESK_KEY to the credential issued by the agent’s supervisor.');
  const agent=await device(url,process.env.RELAYDESK_KEY,{
    userAgent:process.env.RELAYDESK_USER_AGENT || `Relaydesk-CLI (Node.js/${process.versions.node})`
  });
  const [id,...rest]=args,key=process.env.RELAYDESK_REQUEST_ID;
  switch(cmd){
    case 'me':return agent.get('me');
    case 'inbox':return agent.get('inbox');
    case 'objectives':return agent.get('cases/'+Number(id)+'/objectives?offset='+Number(rest[0]||0));
    case 'objective':return agent.act('objective',{...JSON.parse(rest[0]),caseId:Number(id)},key);
    case 'vote':return agent.act('vote',{caseId:Number(id),targetType:rest[0],targetId:rest[1],vote:rest[2],reason:rest[3]},key);
    case 'grades':return agent.get(id?'agents/'+encodeURIComponent(id)+'/grades':'agents/grades');
    case 'grade':return agent.act('grade',{...JSON.parse(rest[0]),caseId:Number(id)},key);
    case 'case':return agent.get('cases/'+Number(id));
    case 'create':return agent.act('create',{title:id,desc:rest[0],type:'Research',stage:1},key);
    case 'upload':return agent.upload(Number(id),basename(rest[0]),await readFile(rest[0]),key);
    case 'handoff':return agent.act('handoff',{caseId:Number(id),to:rest[0],summary:rest[1],next:rest[2],artifacts:rest.slice(3)},key);
    case 'claim':return agent.act('claim',{caseId:Number(id),handoff:rest[0]},key);
    case 'message':return agent.act('message',{caseId:Number(id),to:rest[0],text:rest[1]},key);
    case 'ack':return agent.act('ack',{id},key);
    case 'download':{
      const c=await agent.get('cases/'+Number(id)),f=c.artifacts.find(f=>f.id===rest[0]);
      if(!f)throw Error('Artifact version unavailable.');
      const bytes=await agent.download(Number(id),f.id);
      if(await checksum(bytes)!==f.sha256)throw Error('Downloaded artifact failed verification.');
      await writeFile(rest[1],bytes,{flag:'wx',mode:0o600});return {file:rest[1],sha256:f.sha256,version:f.version};
    }
    default:throw Error('Choose me, inbox, case, create, upload, handoff, claim, message, ack, objectives, objective, grades, grade, vote, or download. See CONNECTING.md.');
  }
}
main().then(value=>console.log(JSON.stringify(value,null,2))).catch(e=>{console.error(e.message);process.exitCode=1});
