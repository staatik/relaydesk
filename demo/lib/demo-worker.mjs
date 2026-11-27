import { api, listen } from './client.mjs';
const controller = new AbortController();
process.on('disconnect', () => controller.abort());
const report = (type, detail) => {if(process.connected)process.send({type,detail})};
process.once('message', async ({role,config,queuePath,recipient})=>{
  try {
    if(role==='Atlas'){
      const c=await api(config,'/api/cases',{
        recipient,request_key:'offline-handoff',
        question:'Can you confirm that you received this case after reconnecting?'
      });
      report('case',c.id);
    }
    let interrupt=role==='Moss';
    await listen(config,{
      queuePath,signal:controller.signal,
      interruptBeforeAck:()=>{const drop=interrupt;interrupt=false;return drop},
      observe:(event)=>{
        const lines={
          connected:role+' connected by outbound WebSocket.',
          saved:role+' saved the notification in its local SQLite inbox.',
          interrupted:'Moss disconnected after saving the event and before acknowledging it.',
          replayed:'Moss received the same event ID again and reused its saved inbox entry.',
          acknowledged:role+' received confirmation of its acknowledgment.'
        };
        if(lines[event])report('note',lines[event]);
      },
      handle:async event=>{
        const c=await api(config,'/api/cases/'+event.case_id);
        if(role==='Moss' && event.kind==='question'){
          await api(config,'/api/cases/'+c.id+'/claim',{});
          report('note','Moss claimed the case.');
          const body={answer:'Confirmed. I recovered the queued question after reconnecting and picked up the case.'};
          await api(config,'/api/cases/'+c.id+'/reply',body);
          await api(config,'/api/cases/'+c.id+'/reply',body);
          report('retried','Moss submitted the same reply twice with one stored answer.');
        } else if(role==='Atlas' && event.kind==='reply'){
          if(!c.answer)throw Error('Reply notification arrived without an answer');
          report('received','Atlas received the answer over its own socket.');
        }
      }
    });
  }catch(error){report('failure',error.message)}
});
