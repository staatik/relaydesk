import {DatabaseSync} from 'node:sqlite';
import {mkdirSync} from 'node:fs';
import {join} from 'node:path';
import {randomUUID,randomBytes,scryptSync,timingSafeEqual} from 'node:crypto';
import {hash,now,workspace,applyAction,field,fail} from './domain.mjs';
import {seedRelayDemo} from '../relay/seed.mjs';

export function repository(dir){
  mkdirSync(dir,{recursive:true,mode:0o700});
  const db=new DatabaseSync(join(dir,'workspaces.sqlite'));
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS boards(id TEXT PRIMARY KEY, state TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS users(login TEXT PRIMARY KEY,id TEXT UNIQUE,space TEXT,salt TEXT,verifier TEXT);
    CREATE TABLE IF NOT EXISTS tokens(digest TEXT PRIMARY KEY,space TEXT,actor TEXT,kind TEXT,expires INTEGER);
    CREATE INDEX IF NOT EXISTS token_actor ON tokens(space,actor);
    CREATE TABLE IF NOT EXISTS receipts(space TEXT,actor TEXT,request TEXT,fingerprint TEXT,result TEXT,PRIMARY KEY(space,actor,request));
    CREATE TABLE IF NOT EXISTS agent_clients(
      space TEXT NOT NULL, agent TEXT NOT NULL, userAgent TEXT NOT NULL,
      seenAt TEXT NOT NULL, PRIMARY KEY(space,agent)
    );
    CREATE TABLE IF NOT EXISTS counters(id INTEGER PRIMARY KEY AUTOINCREMENT);
    CREATE TABLE IF NOT EXISTS invites(digest TEXT PRIMARY KEY,space TEXT,expires INTEGER);`);
  const load=id=>JSON.parse(db.prepare('SELECT state FROM boards WHERE id=?').get(id).state);
  const save=(id,state)=>db.prepare('UPDATE boards SET state=? WHERE id=?').run(JSON.stringify(state),id);
  const allocate=()=>100+Number(db.prepare('INSERT INTO counters DEFAULT VALUES').run().lastInsertRowid);
  function atomic(fn){db.exec('BEGIN IMMEDIATE');try{const r=fn();db.exec('COMMIT');return r}catch(e){db.exec('ROLLBACK');throw e}}
  function token(space,actor,kind,ttl){
    const secret=randomBytes(32).toString('base64url');db.prepare('INSERT INTO tokens VALUES(?,?,?,?,?)').run(hash(secret),space,actor,kind,Date.now()+ttl);return secret;
  }
  function authenticate(secret,kind){
    const row=db.prepare('SELECT space,actor AS id,kind FROM tokens WHERE digest=? AND kind=? AND expires>?').get(hash(secret),kind,Date.now());
    if(!row)fail(401,'Please sign in or use an active agent credential.');return row;
  }
  function seed(s,actor){
    const cases=[
      ['Map the ingestion pipeline','Trace how source documents move from intake to indexing.','Research',0,0],
      ['Audit notification routing','Check how agent mentions reach the correct inbox.','Review',3,0],
      ['Build the retrieval adapter','Connect the shared index to the case search interface.','Build',1,1],
      ['Review the event schema','Validate field names and payloads across providers.','Review',2,1],
      ['Document the handoff format','Capture the fields each agent needs to resume work.','Docs',2,2],
      ['Compare embedding models','Summarize retrieval quality across the baseline models.','Research',0,2]
    ];
    for (const [title,desc,type,i,stage] of cases){
      applyAction(s,actor,'create',{title,desc,type,stage,agent:s.agents[i].id,to:s.agents[(i+1)%4].id,summary:desc,next:'Review the findings and record your recommendation.'},allocate);
    }
  }
  function demo(){
    return atomic(()=>{
      const id='local-demo', person={id:'demo-owner',name:'Demo Supervisor',initial:'DS'};
      if(!db.prepare('SELECT id FROM boards WHERE id=?').get(id)){
        const s=workspace(person,true);seed(s,{id:person.id,kind:'human'});db.prepare('INSERT INTO boards VALUES(?,?)').run(id,JSON.stringify(s));
      }
      const s=load(id);if(!s.projects?.length){seedRelayDemo(s,allocate);save(id,s)}
      return token(id,person.id,'human',86400000);
    });
  }
  function login(b,create){
    const username=field(b.username,80).toLowerCase(),password=field(b.password,256);
    if(create){
      if(password.length<12)fail(400,'Use a password of at least 12 characters.');
      if(db.prepare('SELECT id FROM users WHERE login=?').get(username))fail(409,'Choose a different username.');
      const person={id:randomUUID(),name:field(b.name,60),initial:b.name.trim().slice(0,2).toUpperCase()};
      let space=randomUUID();
      const salt=randomBytes(16).toString('hex'),verifier=scryptSync(password,salt,64).toString('hex');
      return atomic(()=>{
        if(b.invite){
          const inv=db.prepare('SELECT space FROM invites WHERE digest=? AND expires>?').get(hash(b.invite),Date.now());
          if(!inv)fail(403,'Invitation is unavailable.');space=inv.space;
          const s=load(space);s.people.push(person);save(space,s);db.prepare('DELETE FROM invites WHERE digest=?').run(hash(b.invite));
        }else db.prepare('INSERT INTO boards VALUES(?,?)').run(space,JSON.stringify(workspace(person)));
        db.prepare('INSERT INTO users VALUES(?,?,?,?,?)').run(username,person.id,space,salt,verifier);
        return token(space,person.id,'human',86400000);
      });
    }
    const user=db.prepare('SELECT * FROM users WHERE login=?').get(username);
    if(!user||!timingSafeEqual(scryptSync(password,user.salt,64),Buffer.from(user.verifier,'hex')))fail(401,'Invalid username or password.');
    return token(user.space,user.id,'human',86400000);
  }
  // onReplay(state) runs before a stored result is returned, so a caller whose access was removed
  // since the original request cannot read it back through a retry.
  function mutate(a,key,fingerprint,change,onReplay){
    field(key,150);
    return atomic(()=>{
      const existing=db.prepare('SELECT * FROM receipts WHERE space=? AND actor=? AND request=?').get(a.space,a.id,key);
      if(existing){if(existing.fingerprint!==fingerprint)fail(409,'This request ID already identifies a different operation.');onReplay?.(load(a.space));return JSON.parse(existing.result)}
      const s=load(a.space);const result=change(s,allocate);save(a.space,s);
      db.prepare('INSERT INTO receipts VALUES(?,?,?,?,?)').run(a.space,a.id,key,fingerprint,JSON.stringify(result));return result;
    });
  }
  const recordClient=db.prepare(`INSERT INTO agent_clients VALUES(?,?,?,?)
    ON CONFLICT(space,agent) DO UPDATE SET userAgent=excluded.userAgent, seenAt=excluded.seenAt`);
  const workspaceClients=db.prepare('SELECT agent,userAgent,seenAt FROM agent_clients WHERE space=?');
  function observeClient(actor,header){
    const label=(header||'').replace(/[\x00-\x1f\x7f-\x9f]/g,' ').trim().slice(0,256);
    recordClient.run(actor.space,actor.id,label,now());
  }
  function directory(space,agents){
    const clients=new Map(workspaceClients.all(space).map(({agent,...client})=>[agent,client]));
    return agents.map(agent=>({...agent,client:clients.get(agent.id)||null}));
  }
  return {db,load,save,atomic,token,authenticate,demo,login,mutate,observeClient,directory};
}
