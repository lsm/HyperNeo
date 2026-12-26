process.env.HYPERNEO_SPACE ??= 'on';
import { createLocalSocket } from '../../../packages/daemon/src/lib/pairing/local-credential.ts';
import assert from 'node:assert/strict';
import { createPollingGitFixture } from './github-poll-git.ts';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createDaemonApp } from '../../../packages/daemon/src/app.ts';
import { getConfig } from '../../../packages/daemon/src/config.ts';
import { ExternalEventExtensionConfigStore } from '../../../packages/daemon/src/lib/external-events/extension-config-store.ts';
import { GitHubEventExtension } from '../../../packages/daemon/src/lib/external-events/github/github-event-extension.ts';
import { SessionEventSubscriptionRepository } from '../../../packages/daemon/src/storage/repositories/session-event-subscription-repository.ts';

const run = resolve(process.argv[2]);
assert.equal(process.env.NODE_ENV, 'test'); assert.equal(process.env.HOME, join(run, 'home'));
assert.equal(process.env.HYPERNEO_DATA_DIR, join(run, 'data')); assert(!existsSync(join(run, 'data')));
assert.equal(process.env.PATH?.split(':')[0], join(run, 'bin'));
assert.equal(process.env.GH_TOKEN, undefined); assert.equal(process.env.GITHUB_TOKEN, undefined);
mkdirSync(join(run, 'bin')); mkdirSync(join(run, 'evidence'));
const sites = ['comments', 'checks', 'detail', 'reviews', 'reactions'];
const defaultHead = createPollingGitFixture(run, sites.map(site => 'synthetic/' + site));
writeFileSync(join(run, 'bin/gh'), `#!${process.execPath}
const fs=require('node:fs'),root=${JSON.stringify(run)},args=process.argv.slice(2);
const path=args.find(a=>a.startsWith('/repos/')||a==='/user'); if(args[0]!=='api'||!path)process.exit(2);
const url=new URL(path,'https://api.github.com'),repo=url.pathname.split('/')[3],p=url.pathname;
const site=p.endsWith('/issues/comments')?'comments':p.endsWith('/check-runs')?'checks':p.endsWith('/pulls/7')?'detail':p.endsWith('/pulls/7/reviews')?'reviews':p.endsWith('/issues/7/reactions')?'reactions':'other';
const phase=fs.readFileSync(root+'/phase','utf8');
let status=200,body=[];
if(path==='/user')body={login:'synthetic-human'};
else if(p==='/repos/synthetic/'+repo)body={default_branch:'main'};
else if(p.endsWith('/git/ref/heads/main'))body={object:{sha:${JSON.stringify(defaultHead)}}};
else if(site==='checks')body={check_runs:[]};
else if(site==='detail')body={number:7,state:'open',mergeable:true,head:{sha:'a'.repeat(40)}};
let text=JSON.stringify(body);
if(phase==='down'&&site===repo){status=500;text='synthetic '+site+' down';}
if(phase==='empty'&&site===repo){status=500;text='';}
if(phase==='denied'&&site===repo){status=403;text='Resource not accessible';}
if(phase==='limited'&&repo==='reviews'&&site==='reviews'){status=403;text='secondary rate limit';}
fs.appendFileSync(root+'/evidence/requests.jsonl',JSON.stringify({phase,path:path.replace(/since=[^&]+/,'since=T'),status})+'\\n');
await new Promise(done=>process.stdout.write('HTTP/2.0 '+status+' Synthetic\\r\\nX-RateLimit-Remaining: 4900\\r\\nX-RateLimit-Limit: 5000\\r\\nX-RateLimit-Resource: core\\r\\n\\r\\n'+text,done));
process.exitCode=status>=400?1:0;
`, {mode:0o700});
const network = globalThis.fetch;
globalThis.fetch = (()=>{throw new Error('Real HTTP refused');}) as typeof fetch;
let app: Awaited<ReturnType<typeof createDaemonApp>> | undefined, ws: WebSocket | undefined;
const cycles: unknown[] = [];
try {
 app=await createDaemonApp({config:getConfig({port:0,host:'127.0.0.1',dbPath:join(run,'data/daemon.db')}),verbose:false});
 await app.jobProcessor.stop();assert.notEqual(app.server.port,8399);
 const db=app.db.getDatabase(),github=app.extensionManager.getExtension('github') as GitHubEventExtension;
 await app.db.createSession({id:'owner',title:'Synthetic owner',workspacePath:join(run,'home'),createdAt:new Date().toISOString(),lastActiveAt:new Date().toISOString(),status:'active',config:{},metadata:{messageCount:0,totalTokens:0,inputTokens:0,outputTokens:0,totalCost:0,toolCallCount:0}});
 const subscriptions=new SessionEventSubscriptionRepository(db);
 for(const repo of sites) {
  const row=github.repo.upsertWatchedRepo({spaceId:'sessions',owner:'synthetic',repo,pollingEnabled:true});
  subscriptions.upsert({sessionId:'owner',topic:'github/synthetic/'+repo+'/pull_request/7.*'});
  db.prepare('UPDATE github_session_watched_repos SET poll_cursor=? WHERE id=?').run(JSON.stringify({lastSeenAt:Date.now()-3600_000,recentPullRequestNumbers:[7],recentPullRequestHeadShas:{7:'a'.repeat(40)}}),row.id);
 }
 await new ExternalEventExtensionConfigStore(db).setGlobalConfig('github',{source:'github',globallyEnabled:true,capabilities:{polling:true,rpcConfig:true}});
 ws=createLocalSocket('ws://127.0.0.1:'+app.server.port+'/ws');
 await new Promise<void>((done,fail)=>{ws!.onopen=()=>done();ws!.onerror=()=>fail(new Error('RPC unavailable'));});
 const poll=()=>new Promise<unknown>((done,fail)=>{
  const id=crypto.randomUUID(),timer=setTimeout(()=>fail(new Error('RPC deadline')),30000);
  ws!.onmessage=event=>{const m=JSON.parse(String(event.data));if(m.id!==id&&m.requestId!==id)return;clearTimeout(timer);m.error?fail(new Error(JSON.stringify(m.error))):done(m.data);};
  ws!.send(JSON.stringify({id,type:'REQ',method:'space.github.pollOnce',data:{},sessionId:'global',timestamp:new Date().toISOString(),version:'1.0.0'}));
 });
 for(const phase of ['down','empty','denied','healthy','limited']) {
  writeFileSync(join(run,'phase'),phase);
  await poll();
  const rows=github.repo.listPollingRepos().map(r=>({repo:r.repo,error:r.pollCursor?.lastPollError??null,partial:r.pollCursor?.lastPartialPollError??null})).sort((a,b)=>a.repo.localeCompare(b.repo));
  cycles.push({phase,rows});
 }
 const requests=readFileSync(join(run,'evidence/requests.jsonl'),'utf8').trim().split('\n').map(l=>JSON.parse(l));
 const failed=new Set(requests.filter(r=>r.status>=400).map(r=>r.phase));
 assert.deepEqual([...failed].sort(),['denied','down','empty','limited']);
 writeFileSync(join(run,'evidence/outcomes.json'),JSON.stringify({cycles,requests},null,2));
 console.log(JSON.stringify(cycles));
} finally {
 ws?.close();await app?.cleanup();globalThis.fetch=network;
}
