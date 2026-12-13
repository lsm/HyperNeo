process.env.HYPERNEO_SPACE ??= 'on';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createServer } from 'node:http';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { reserveNeoConversation } from '../../../packages/daemon/src/storage/repositories/neo-conversation-reservation.ts';
import { DevicePairingRepository } from '../../../packages/daemon/src/storage/repositories/device-pairing-repository.ts';
import { NeoRepository } from '../../../packages/daemon/src/storage/repositories/neo-repository.ts';
import { createOperationMcpHandler } from '../../../packages/daemon/src/lib/operations/mcp-adapter.ts';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import { MessageHub, WebSocketClientTransport, subscribeToStructuredLogs } from '../../../packages/shared/src/mod.ts';

const [mode, ...args] = process.argv.slice(2), run = resolve(args.at(-1)!);
const daemonPort = Number(process.env.VERIFY_SPEECH_PORT ?? 18554);
const fixturePort = daemonPort + 1, asrPort = daemonPort + 2;
const upstream = mode === 'upstream' ? new URL(args[0]) : null;
assert(['verify','serve','upstream'].includes(mode)); assert.equal(process.env.NODE_ENV,'test');
assert.equal(process.env.HOME, join(run,'home'));
for (const dir of ['workspace','bin','evidence']) mkdirSync(join(run,dir), { recursive:true });
const timingEvents: {stage:string;metadata:Record<string,unknown>}[]=[];
const stopTiming = subscribeToStructuredLogs(event=>{
  if (event.module==='hyperneo:daemon:voice' && /^(voice\.(input|publication|speech|tts)\.)/.test(event.message))
    timingEvents.push({stage:event.message,metadata:event.metadata});
});
writeFileSync(join(run,'bin/gh'), '#!/bin/sh\nexit 1\n', { mode:0o700 });
const network = globalThis.fetch;
globalThis.fetch = ((input, init) => {
  const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
  assert(['127.0.0.1','localhost', ...(upstream ? [upstream.hostname] : [])].includes(url.hostname), 'external network disabled');
  return network(input, init);
}) as typeof fetch;
process.env.HYPERNEO_SPEECH_URL = upstream?.href ?? `http://127.0.0.1:${fixturePort}`;
const app = await createDaemonApp({ config: { ...getConfig({ port:mode === 'serve' ? daemonPort : 0, host:'127.0.0.1', dbPath:join(run,'data/daemon.db') }), disableWorktrees:true, disableGoalProcessing:true }, verbose:false });
assert.notEqual(app.server.port,8399);
const sessionId = 'neo:10000000-0000-4000-8000-000000000001';
await app.spaceRuntimeService.ready(); await app.jobProcessor.stop();
await app.db.createSession({ id:sessionId, title:'Public speech fixture', workspacePath:join(run,'workspace'), createdAt:new Date().toISOString(), lastActiveAt:new Date().toISOString(), status:'active', config:{queryMode:'manual'}, metadata:{messageCount:0,totalTokens:0,inputTokens:0,outputTokens:0,totalCost:0,toolCallCount:0} });
reserveNeoConversation(app.db.getDatabase(), sessionId.slice(4), Date.now());
new NeoRepository(app.db.getDatabase()).reserveBinding({ sessionId, kind:'neo', projectId:null });
const mcp = createOperationMcpHandler(() => app.sessionManager.getOperationRegistry(), () => ({sessionId, role:'neo'}));
const speak = async (requestId: string, text = '好，我帮你查一下订单。') => {
  const response = await mcp({ name:'neo.speech.say', input:{requestId,text} });
  const result=JSON.parse(response.content[0].text);
  if(result.ok && ['queued','playing','played'].includes(result.state)) {
    assert.equal(result.guidance,'Already sent for speech; no assistant text this turn except a requested transcript/record or required scheduled-wake summary.');
    assert(!result.guidance.includes(text));
  } else assert(!('guidance' in result));
  return result;
};
const inputFacts = () => app.db.getSDKMessageRepo().getUserMessages(sessionId).flatMap(row=>{
  const message=app.db.getSDKMessageRepo().getMessageByUuid(sessionId,row.uuid);
  const content=message?.type==='user' ? message.message.content : [];
  const prefix = Array.isArray(content) ? content[0] : undefined;
  return prefix?.type === 'text' ? prefix.text.match(/\[input: [a-z_]+\]/g) ?? [] : [];
});
const evidence = () => ({ inputFacts:inputFacts(), messages:app.db.getSDKMessageRepo().getUserMessages(sessionId).map(row=>app.db.getSDKMessageRepo().getMessageByUuid(sessionId,row.uuid)), syntheses:timingEvents.filter(event=>event.stage==='voice.tts.request_started').length, asr:{active:asrActive,accepted:asrAccepted,rejected:asrRejected}, speech:[...new Map((app.db.getDatabase().prepare("SELECT reason FROM operation_refusals WHERE operation='neo.speech' ORDER BY rowid").all() as {reason:string}[]).map(row=>{const value=JSON.parse(row.reason); return [JSON.stringify([value.id,value.clientId]),value];})).values()], publications:app.db.getDatabase().prepare('SELECT COUNT(*) AS n FROM neo_publications').get() });
const wait = async (check: () => boolean) => { for(let i=0;i<1500 && !check();i++) await new Promise(done => setTimeout(done,20)); assert(check()); };
const clients: { hub:MessageHub; transport:WebSocketClientTransport; events:unknown[] }[] = [];
let finish = () => {};
const finished = new Promise<void>(done => { finish = done; });
let sequence=0, asrActive=0, asrAccepted=0, asrRejected=0, catalogAvailable=true;
const asrConnections = new Set<{send(data:string):unknown}>();
const sharedVoices: string[] = [];
const flightFrames: unknown[] = [];
const fixture = createServer(async (request,response) => {
  try {
    response.setHeader('Content-Type','application/json');
    if (request.url === '/flight-trace') {
      let body=''; for await (const part of request) body+=part;
      flightFrames.push(JSON.parse(body));
      response.end('{}'); return;
    }
    if (request.url === '/flight-evidence') { response.end(JSON.stringify({frames:flightFrames})); return; }
    if (request.url === '/grow-transcript') {
      for (const ws of asrConnections) ws.send(JSON.stringify({type:'Results',is_final:false,channel:{alternatives:[{transcript:'Public live transcript. These are additional public fixture words that continue across several lines while the person keeps speaking. The indicator must keep its original size while only the text capsule grows taller.'}]}}));
      response.end('{}'); return;
    }
    if (request.url === '/working' || request.url === '/idle') {
      await app.internalEventBus.publish('session.updated', {sessionId, processingState:{status:request.url === '/working' ? 'processing' : 'idle'}});
      response.end('{}'); return;
    }
    if (request.url === '/speak-long') { response.end(JSON.stringify(await speak('ui-'+(++sequence),'Public long voice comparison fixture.'))); return; }
    if (request.url === '/speak') { response.end(JSON.stringify(await speak('ui-'+(++sequence)))); return; }
    if (request.url === '/evidence') { response.end(JSON.stringify(evidence())); return; }
    if (request.url === '/stop') { response.end('{}'); finish(); return; }
    if (request.url === '/v1/audio/voices') {
      if (!catalogAvailable) { response.statusCode=503; response.end('{}'); return; }
      response.end(JSON.stringify({ model:'fixture', data:[{id:'vivian',name_en:'Vivian',name_zh:'薇薇安'},{id:'ryan',name_en:'Ryan',name_zh:'瑞恩'}] })); return;
    }
    if (request.url === '/v1/audio/transcriptions') {
      for await (const _ of request) {}
      response.end(JSON.stringify({text:'Public conversation fixture'})); return;
    }
    if (request.url === '/v1/audio/speech') {
      let body=''; for await (const part of request) body+=part;
      const {input,voice}=JSON.parse(body);
      if (input==='Shared voice check.') sharedVoices.push(voice);
      const blocks=input==='Public long voice comparison fixture.' ? 150 : 40;
      response.setHeader('Content-Type','audio/pcm');
      const pcm=Buffer.alloc(3840);
      for(let i=0;i<1920;i++) pcm.writeInt16LE(Math.round(Math.sin(i*2*Math.PI*220/24000)*3000),i*2);
      for(let i=0;i<blocks && !response.destroyed;i++) { response.write(pcm); await new Promise(done=>setTimeout(done,80)); }
      response.end(); return;
    }
    response.statusCode=404; response.end('{}');
  } catch { response.statusCode=500; response.end('{}'); }
});
const asrFixture = mode === 'serve' ? Bun.serve<{sent:boolean;transcript:boolean;voiced:boolean}>({port:asrPort, hostname:'127.0.0.1',
  fetch(request, server) {
    if(asrActive >= (args.includes('multi') ? 2 : 1)) { asrRejected++; return new Response('Busy',{status:403}); }
    if(server.upgrade(request,{data:{sent:false,transcript:true,voiced:false}})) { asrActive++; asrAccepted++; return; }
    return new Response('fixture');
  },
  websocket:{ open(ws) { asrConnections.add(ws); }, message(ws, data) {
    const result=(final:boolean)=>JSON.stringify({type:'Results',is_final:final,channel:{alternatives:[{transcript:ws.data.voiced && ws.data.transcript ? 'Public live transcript' : ''}]}});
    if(typeof data!=='string' && Buffer.from(data).some(byte=>byte!==0)) ws.data.voiced=true;
    if(typeof data==='string' && data.includes('CloseStream')) { ws.send(result(true)); ws.close(); }
    else if(typeof data!=='string' && Buffer.from(data).some(byte=>byte!==0) && ws.data.transcript && !ws.data.sent) { ws.data.sent=true; ws.send(result(false)); }
  }, close(ws) { asrConnections.delete(ws); asrActive--; }}
}) : null;
try {
  await new Promise<void>(done => fixture.listen(fixturePort,'127.0.0.1',done));
  if (mode === 'serve') {
    app.db.updateGlobalSettings({voice:{enabled:true,endpoint:`http://127.0.0.1:${fixturePort}/v1/audio/transcriptions`,model:'fixture',mode:'streaming',streamEndpoint:`ws://127.0.0.1:${asrPort}/v1/listen`,streamProtocol:'deepgram',allowPrivateNetwork:true}});
    console.log(`ready: daemon=${daemonPort} fixture=${fixturePort}`);
    process.once('SIGTERM',finish); process.once('SIGINT',finish);
    await Promise.race([finished,new Promise(done=>setTimeout(done,30*60_000).unref())]);
  } else {
    for(let i=0;i<2;i++) {
      const hub=new MessageHub({defaultSessionId:'global'}), transport=new WebSocketClientTransport({createSocket:createLocalSocket,url:`ws://127.0.0.1:${app.server.port}/ws`,autoReconnect:false}), events:unknown[]=[];
      hub.registerTransport(transport); hub.onEvent('neo.speech', event=>events.push(event));
      await transport.initialize(); clients.push({hub,transport,events});
    }
    const call=(name:string,input:unknown,index=0)=>clients[index].hub.request<{ok:boolean;state?:string}>('operation.invoke',{name:'neo.speech.'+name,input});
    await clients[0].hub.request('operation.invoke',{name:'neo.open',input:{}});
    const inputId='20000000-0000-4000-8000-000000000001';
    const intake=await clients[0].hub.request<{ok:boolean}>('operation.invoke',{name:'neo.message.send',input:{sessionId,requestId:inputId,content:'Public short voice input',inputMode:'live_voice',speech:true}});
    assert(intake.ok);
    await wait(()=>inputFacts().includes('[input: live_voice]'));
    const raw=app.db.getSDKMessageRepo().getMessageByUuid(sessionId,inputId);
    assert(!JSON.stringify(raw).includes('Briefly acknowledge'));
    const shown=JSON.stringify(app.db.getDatabase().prepare('SELECT payload_json FROM neo_conversation_asks').all());
    assert(shown.includes('Public short voice input')); assert(!shown.includes('[input:'));
    if (!upstream) {
      const voices=['vivian','ryan'];
      for (const order of [[0,1],[1,0]]) {
        for (const index of order)
          assert((await call('listen',{sessionId,enabled:true,audio:true,voice:voices[index]},index)).ok);
        const reply=await speak('order-'+order[0],'Shared voice check.');
        assert(reply.created);
        for (const index of order) {
          const events=clients[index].events as {type:string;id?:string}[];
          await wait(()=>events.some(event=>event.id===reply.id && event.type==='end'));
          assert.equal(events.filter(event=>event.id===reply.id && event.type==='audio').length,40);
          assert((await call('ack',{sessionId,id:reply.id,state:'played'},index)).ok);
          assert((await call('listen',{sessionId,enabled:false},index)).ok);
          await wait(()=>events.some(event=>event.type==='stop'));
          events.length=0;
        }
      }
      writeFileSync(join(run,'evidence/shared-voices.json'),JSON.stringify(sharedVoices));
      assert.deepEqual(sharedVoices,['ryan','ryan']);
    }
    assert((await call('listen',{sessionId,enabled:true},1)).ok);
    assert((await call('listen',{sessionId,enabled:true})).ok);
    const sharedText='Public shared reply.';
    const shared=await speak('shared',sharedText); assert(shared.created);
    await wait(()=>clients.every(client=>client.events.length===1));
    for(const client of clients) assert.deepEqual(client.events.pop(),{type:'say',id:shared.id,sessionId,text:sharedText});
    assert((await call('listen',{sessionId,enabled:false},1)).ok);
    await wait(()=>clients[1].events.length===1);
    assert.deepEqual(clients[1].events.pop(),{type:'stop',sessionId});
    assert.equal((await call('ack',{sessionId,id:shared.id,state:'played'})).state,'played');
    assert((await call('listen',{sessionId,enabled:true})).ok);
    await wait(()=>clients[0].events.length===1);
    assert.deepEqual(clients[0].events.pop(),{type:'stop',sessionId});
    const saved=await speak('first'); assert(saved.ok && saved.created);
    await wait(()=>clients[0].events.length===1); assert.equal(clients[1].events.length,0);
    assert.equal((await speak('first')).created,false); assert.equal(clients[0].events.length,1);
    assert.equal((await call('ack',{sessionId,id:saved.id,state:'played'},1)).ok,false);
    assert.equal((await call('ack',{sessionId,id:saved.id,state:'playing'})).state,'playing');
    assert.equal((await call('ack',{sessionId,id:saved.id,state:'played'})).state,'played');
    const queued=await speak('second'); assert(queued.ok);
    for(let i=0;i<3;i++) assert((await speak('fill-'+i)).created);
    assert.equal((await speak('second')).created,false);
    assert.match((await speak('overflow')).reason,/^speech_queue_full:/);
    assert((await call('listen',{sessionId,enabled:true},1)).ok);
    const partial=await speak('partial'); assert(partial.created);
    await wait(()=>clients[1].events.length===1);
    assert.equal((clients[1].events.pop() as {id:string}).id,partial.id);
    const states=evidence().speech.filter(row=>row.id===partial.id).map(row=>row.state).sort();
    assert.deepEqual(states,['failed','queued']);
    assert.equal((await speak('partial')).created,false);
    assert((await call('listen',{sessionId,enabled:false},1)).ok);
    await wait(()=>clients[1].events.length===1);
    assert.deepEqual(clients[1].events.pop(),{type:'stop',sessionId});
    await clients[0].transport.close();
    await wait(()=>evidence().speech.some((row:unknown)=>(row as {id:string;state:string}).id===queued.id && (row as {state:string}).state==='cancelled'));
    assert.match((await speak('no-listener')).reason,/^voice_replies_off:/);
    assert((await call('listen',{sessionId,enabled:true},1)).ok);
    assert.equal((await speak('second')).created,false);
    assert.equal(clients[1].events.length,0);
    assert((await call('listen',{sessionId,enabled:true,audio:true,voice:'vivian'},1)).ok);
    assert((await call('catalog',{},1)).ok);
    if (!upstream) {
      catalogAvailable=false;
      assert.deepEqual(await call('catalog',{},1),{ok:false,reason:'speech_backend_unavailable'});
      catalogAvailable=true;
      assert((await call('catalog',{},1)).ok);
      fixture.closeAllConnections();
      await new Promise<void>(done=>fixture.close(()=>done()));
      assert.deepEqual(await call('catalog',{},1),{ok:false,reason:'speech_backend_unavailable'});
      await new Promise<void>(done=>fixture.listen(fixturePort,'127.0.0.1',done));
      assert((await call('catalog',{},1)).ok);
    }
    const streamed=await speak('streamed'); assert(streamed.ok);
    const streamEvents=()=>clients[1].events.filter((event:any)=>event.id===streamed.id) as any[];
    await wait(()=>streamEvents().some(event=>event.type==='audio'));
    assert(!streamEvents().some(event=>event.type==='end'), 'first audio arrives before synthesis completes');
    await wait(()=>streamEvents().some(event=>event.type==='end'));
    const frames=streamEvents().filter(event=>event.type==='audio');
    if (!upstream) assert.equal(frames.length,40); else assert(frames.length>0); frames.forEach((event,index)=>assert.equal(event.seq,index));
    const audioBytes=Buffer.concat(frames.map(event=>Buffer.from(event.pcm,'base64'))).length;
    if(!upstream) assert.equal(audioBytes,153600); else assert(audioBytes>0);
    assert((await call('ack',{sessionId,id:streamed.id,state:'played'},1)).ok);
    assert(timingEvents.some(event=>event.stage==='voice.input.accepted' && event.metadata.messageId===inputId));
    for(const stage of ['queued','request_started','first_chunk','first_chunk_sent','finished'])
      assert.equal(timingEvents.filter(event=>event.stage==='voice.tts.'+stage && event.metadata.speechId===streamed.id).length,1);
    if(process.argv.includes('workers')) {
      const workers=['40000000-0000-4000-8000-000000000001','40000000-0000-4000-8000-000000000002'];
      for(const id of workers) await app.db.createSession({...app.db.getSession(sessionId)!,id,title:'Synthetic worker',type:'worker',config:{queryMode:'manual'}});
      const finishWorker=(id:string,uuid:string,result:string)=>app.internalEventBus.publish('sdk.message',{sessionId:id,message:{type:'result',subtype:'success',uuid,is_error:false,result}});
      const eventsFor=(id:string)=>clients[1].events.filter((event:any)=>event.sessionId===id) as any[];
      assert((await call('listen',{sessionId:workers[0],enabled:true,audio:true,voice:'vivian'},1)).ok);
      await wait(()=>clients[1].events.some((event:any)=>event.type==='stop'&&event.sessionId===sessionId));
      const answer='The task is ready.\n```sh\nPRIVATE_TOOL_STEP\n```\nTests pass. You can review it. Extra details stay on screen.';
      await finishWorker(workers[0],'worker-turn-one',answer);
      await wait(()=>eventsFor(workers[0]).some(event=>event.type==='end'));
      const spoken=eventsFor(workers[0]).find(event=>event.type==='say');
      assert.equal(spoken.text,'The task is ready. Tests pass. You can review it.');
      assert.equal(eventsFor(workers[0]).filter(event=>event.type==='audio').length,40);
      assert((await call('ack',{sessionId:workers[0],id:spoken.id,state:'played'},1)).ok);
      await finishWorker(workers[0],'worker-turn-one',answer);
      assert.equal(eventsFor(workers[0]).filter(event=>event.type==='say').length,1);
      assert((await call('listen',{sessionId:workers[1],enabled:true},1)).ok);
      await wait(()=>eventsFor(workers[0]).some(event=>event.type==='stop'));
      await finishWorker(workers[0],'late-turn','Old composer must stay silent.');
      assert.equal(eventsFor(workers[0]).filter(event=>event.type==='say').length,1);
      await finishWorker(workers[1],'current-turn','Current composer reply.');
      await wait(()=>eventsFor(workers[1]).some(event=>event.type==='say'));
      assert.equal(eventsFor(workers[1]).find(event=>event.type==='say').text,'Current composer reply.');
      writeFileSync(join(run,'evidence/session-speech.json'),JSON.stringify({passed:true,realWebSocket:true,syntheticFinalResult:true,workerAudioChunks:40,oneListenedSession:true,oldComposerSilent:true,workers:workers.map(id=>({sessionId:id,events:eventsFor(id)}))},null,2));
    }
    if(!upstream) {
      await call('listen',{sessionId,enabled:false},1);
      const repo=new DevicePairingRepository(app.db.getDatabase());
      const code=repo.createCode('human',null,true,Date.now());
      const phone=repo.redeem(code.code,'Synthetic phone',Date.now())!;
      const bind=async()=>{
        const hub=new MessageHub({defaultSessionId:'global'}), events:unknown[]=[];
        const transport=new WebSocketClientTransport({url:`ws://127.0.0.1:${app.server.port}/ws`,autoReconnect:false,
          createSocket:url=>new WebSocket(url,{headers:{authorization:'Bearer '+phone.credential}})});
        hub.registerTransport(transport); hub.onEvent('neo.speech',event=>events.push(event));
        await transport.initialize();
        const index=clients.push({hub,transport,events})-1;
        assert((await call('listen',{sessionId,enabled:true,audio:true,lastAppliedPublicationSeq:42},index)).ok);
        return {events:events as {type:string;id:string}[],index,transport};
      };
      const first=await bind(), lost=await speak('interrupted');
      assert(lost.ok);
      await wait(()=>first.events.some(e=>e.id===lost.id && e.type==='end'));
      await first.transport.close();
      await wait(()=>evidence().speech.some(row=>row.id===lost.id && row.state==='cancelled'));
      const next=await bind();
      await call('catalog',{},next.index);
      assert.equal(next.events.filter(e=>e.type==='say' && e.id===lost.id).length,1,'missing same-device replay');
      await wait(()=>next.events.some(e=>e.id===lost.id && e.type==='end'));
      assert.equal(next.events.filter(e=>e.type==='audio').length,40);
      assert.equal((await call('ack',{sessionId,id:lost.id,state:'audio_end',lastAppliedPublicationSeq:43},next.index)).state,'queued');
      assert(timingEvents.some(e=>e.stage==='voice.speech.listen' && e.metadata.deviceId===phone.device.id && e.metadata.lastAppliedPublicationSeq===42));
      assert(timingEvents.some(e=>e.stage==='voice.speech.client' && e.metadata.deviceId===phone.device.id && e.metadata.speechId===lost.id && e.metadata.state==='audio_end' && e.metadata.lastAppliedPublicationSeq===43));
      assert((await call('ack',{sessionId,id:lost.id,state:'played'},next.index)).ok);
      await next.transport.close();
      const last=await bind();
      await call('catalog',{},last.index);
      assert.equal(last.events.length,0);
      console.log('same-device replay=1 chunks=40 after-played=0');
    }
    console.log(JSON.stringify({voiceMetadataShort:true, catalogTypedRejection:!upstream, catalogConnectionRefused:!upstream, serverAudioStreaming:true, upstream:upstream?.origin, audioBytes, chunks:frames.length, passed:true, realWebSocket:true, mcp:true, writerWorker:true, unrelatedClientSilent:true, noRequestRetryReplay:true, fullQueueRetry:true, ...evidence()}));
  }
} finally {
  stopTiming();
  writeFileSync(join(run,'evidence/voice-timing.json'),JSON.stringify(timingEvents,null,2));
  writeFileSync(join(run,'evidence/spoken-replies.json'),JSON.stringify(evidence(),null,2));
  asrFixture?.stop(true);
  fixture.closeAllConnections(); await new Promise<void>(done=>fixture.close(()=>done()));
  for(const client of clients) { await client.transport.close(); client.hub.cleanup(); }
  await app.cleanup(); globalThis.fetch=network;
}
