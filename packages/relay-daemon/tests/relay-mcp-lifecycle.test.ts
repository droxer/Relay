import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createMcpReconciler, bootstrapRelayMcp} from '../src/relay-mcp-bootstrap.js';
import {managedMcpForwarder} from '../src/relay-mcp-managed.js';
import {createProjectManagerBridge} from '../src/project-manager.js';

test('managed bridge pins its backend and forwards Python protocol without a user credential',async()=>{
 const root=mkdtempSync(join(tmpdir(),'relay-scoped-mcp-'));const calls:unknown[]=[];
 const message={jsonrpc:'2.0',id:1,method:'tools/list'};
 const bridge=createProjectManagerBridge(root,async(tool,args)=>{calls.push([tool,args]);return {jsonrpc:'2.0',id:1,result:{tools:[]}};});
 try{
  const context={backendUrl:'https://relay.example',projectId:'a',bridgePath:join(root,bridge.toolPath)};
  const forward=managedMcpForwarder('https://relay.example',JSON.stringify(context));
  assert.deepEqual(await forward(message),{jsonrpc:'2.0',id:1,result:{tools:[]}});
  assert.deepEqual(calls,[['mcp',{message}]]);
  await assert.rejects(managedMcpForwarder('https://other.example',JSON.stringify(context))(message),/scope|disabled/);
  await assert.rejects(managedMcpForwarder('https://relay.example','{"disabled":true}')(message),/disabled/);
 }finally{await bridge.dispose();rmSync(root,{recursive:true,force:true});}
});

test('MCP reconciliation retries failure and installs newly ready runtimes without repeating successful work',async()=>{
 let now=0;let attempts=0;let fail=true;
 const reconcile=createMcpReconciler(async(runtimes)=>{attempts++;if(fail)throw new Error('temporary');return [...runtimes];},()=>now);
 assert.equal((await reconcile(['codex'])).status,'retrying');
 await reconcile(['codex']);assert.equal(attempts,1);
 now=31_000;fail=false;assert.equal((await reconcile(['codex'])).status,'ready');
 await reconcile(['codex']);assert.equal(attempts,2);
 await reconcile(['codex','claude']);assert.equal(attempts,3);
 now+=16*60_000;await reconcile(['codex','claude']);assert.equal(attempts,4);
});

test('bootstrap checks an existing credential, persists renewal and reports revocation without deleting it',async()=>{
 const home=mkdtempSync(join(tmpdir(),'relay-mcp-renew-'));let state='initial';let requests=0;
 const options={home,stateDir:join(home,'state'),sandboxId:'computer',backendUrl:'https://relay.example',nodeToken:'node',runtimes:['codex'],env:{},fetchFn:(async(_url:unknown,request:RequestInit)=>{
  requests++;const body=JSON.parse(String(request.body));
  if(state==='initial'){assert.equal(body.existingToken,undefined);return Response.json({token:'relay_mcp_first'});}
  assert.equal(body.existingToken,state==='renew'?'relay_mcp_first':'relay_mcp_second');
  if(state==='renew')return Response.json({token:'relay_mcp_second',renewed:true});
  return Response.json({detail:'mcp_token_revoked'},{status:403});
 }) as typeof fetch};
 try{
  await bootstrapRelayMcp(options);state='renew';await bootstrapRelayMcp(options);
  const path=join(home,'state','credentials','mcp.token');assert.equal(readFileSync(path,'utf8').trim(),'relay_mcp_second');
  state='revoked';await assert.rejects(bootstrapRelayMcp(options),/revoked/);
  assert.equal(readFileSync(path,'utf8').trim(),'relay_mcp_second');assert.equal(requests,3);
 }finally{rmSync(home,{recursive:true,force:true});}
});

test('daemon proxy issues a command-bound token and uses it for every Project operation',async()=>{
 const {createRunMcpProxy}=await import('../src/relay-mcp-managed.js');
 let issued=0;const calls:string[]=[];
 const invoke=createRunMcpProxy({backendUrl:'https://relay.example',sandboxId:'node',nodeToken:'node-secret',commandId:'command',leaseId:'lease',projectId:'a',signal:new AbortController().signal,fetchFn:(async(url:unknown,request:RequestInit)=>{
  const path=new URL(String(url)).pathname;calls.push(path);
  if(path.endsWith('/mcp-token')){
   issued++;assert.deepEqual(JSON.parse(String(request.body)),{commandId:'command',leaseId:'lease'});
   assert.equal((request.headers as any).Authorization,'Bearer node-secret');
   return Response.json({token:'relay_mcp_run'});
  }
  assert.equal((request.headers as any).Authorization,'Bearer relay_mcp_run');
  if(request.body&&path!=='/api/v1/mcp')assert.equal(JSON.parse(String(request.body)).arguments.projectId,'a');
  return Response.json({agentId:'manager',runId:'run'});
 }) as typeof fetch});
 await assert.rejects(invoke('overview',{projectId:'b'}),/scope/);assert.equal(calls.length,0);
 await invoke('overview',{});await invoke('propose',{operations:[]});
 await invoke('mcp',{message:{jsonrpc:'2.0',id:1,method:'tools/list'}});assert.equal(issued,1);
 assert.deepEqual(calls,['/api/v1/daemon-nodes/node/mcp-token','/api/v1/mcp/projects/a/tools','/api/v1/mcp/projects/a/tools','/api/v1/mcp']);
});

test('installer recovers a dead-owner lock and keeps an active installer exclusive',async()=>{
 const {installRelayMcp}=await import('../src/relay-mcp-install.js');
 const {mkdirSync,writeFileSync}=await import('node:fs');
 const home=mkdtempSync(join(tmpdir(),'relay-mcp-lock-'));const lock=join(home,'.relay','mcp','install.lock');
 const options={home,runtimes:['codex'],configFile:join(home,'config.json'),serverName:'relay-test'};
 try{
  mkdirSync(lock,{recursive:true});writeFileSync(join(lock,'owner.json'),JSON.stringify({pid:2147483647}));
  installRelayMcp(options);assert.match(readFileSync(join(home,'.codex','config.toml'),'utf8'),/env_vars = \["RELAY_MCP_RUN_CONTEXT"\]/);
  mkdirSync(lock);writeFileSync(join(lock,'owner.json'),JSON.stringify({pid:process.pid}));
  assert.throws(()=>installRelayMcp(options),/active/);
 }finally{rmSync(home,{recursive:true,force:true});}
});

test('managed runtime configuration does not depend on or revive a standalone credential',async()=>{
 const {configureRelayMcp}=await import('../src/relay-mcp-bootstrap.js');
 const {existsSync}=await import('node:fs');
 const home=mkdtempSync(join(tmpdir(),'relay-managed-install-'));
 try{
  configureRelayMcp({home,stateDir:join(home,'state'),sandboxId:'computer',backendUrl:'https://relay.example',runtimes:['codex','claude'],env:{}});
  assert.equal(existsSync(join(home,'state','credentials','mcp.token')),false);
  assert.match(readFileSync(join(home,'.codex','config.toml'),'utf8'),/env_vars = \["RELAY_MCP_RUN_CONTEXT"\]/);
  assert.equal(JSON.parse(readFileSync(join(home,'.claude.json'),'utf8')).mcpServers[Object.keys(JSON.parse(readFileSync(join(home,'.claude.json'),'utf8')).mcpServers)[0]!].env.RELAY_MCP_RUN_CONTEXT,'${RELAY_MCP_RUN_CONTEXT:-}');
 }finally{rmSync(home,{recursive:true,force:true});}
});

test('real managed stdio forwards Python responses without reading a persistent token',async()=>{
 const {spawn}=await import('node:child_process');const {fileURLToPath}=await import('node:url');const {writeFileSync}=await import('node:fs');
 const home=mkdtempSync(join(tmpdir(),'relay-managed-stdio-'));const calls:string[]=[];
 const bridge=createProjectManagerBridge(home,async(tool,args)=>{calls.push(tool);const message=args.message as any;
  return {jsonrpc:'2.0',id:message.id,result:message.params.arguments.projectId==='a'?{structuredContent:{agentId:'manager'}}:{isError:true}};
 });
 try{
  const config=join(home,'config.json');writeFileSync(config,JSON.stringify({backendUrl:'https://relay.example',tokenFile:join(home,'must-not-be-read')}));
  const context=JSON.stringify({backendUrl:'https://relay.example',projectId:'a',bridgePath:join(home,bridge.toolPath)});
  const child=spawn(process.execPath,[fileURLToPath(new URL('../src/relay-mcp.js',import.meta.url)),'--config',config],{env:{...process.env,RELAY_MCP_RUN_CONTEXT:context}});
  let output='';child.stdout.on('data',chunk=>{output+=chunk;});let stderr='';child.stderr.on('data',chunk=>{stderr+=chunk;});
  child.stdin.end(['a','b'].map((projectId,id)=>JSON.stringify({jsonrpc:'2.0',id,method:'tools/call',params:{name:'relay_project_overview',arguments:{projectId}}})).join('\n')+'\n');
  const code=await new Promise<number|null>((resolve,reject)=>{child.on('exit',resolve);child.on('error',reject);});
  assert.equal(code,0,stderr);const results=output.trim().split('\n').map(line=>JSON.parse(line)).sort((a,b)=>a.id-b.id);
  assert.equal(results[0].result.structuredContent.agentId,'manager');assert.equal(results[1].result.isError,true);assert.deepEqual(calls,['mcp','mcp']);
 }finally{await bridge.dispose();rmSync(home,{recursive:true,force:true});}
});

test('run proxy refreshes an expiring credential once for concurrent calls',async t=>{
 const {createRunMcpProxy}=await import('../src/relay-mcp-managed.js');
 let now=Date.parse('2026-11-10T00:00:00Z'),issued=0;
 t.mock.method(Date,'now',()=>now);
 const authorizations:string[]=[];
 const invoke=createRunMcpProxy({backendUrl:'https://relay.example',sandboxId:'node',nodeToken:'node',commandId:'command',leaseId:'lease',signal:new AbortController().signal,fetchFn:(async(url:unknown,request:RequestInit)=>{
  if(String(url).endsWith('/mcp-token')){
   issued++;assert.deepEqual(JSON.parse(String(request.body)),{commandId:'command',leaseId:'lease'});
   return Response.json({token:`relay_mcp_run${issued}`,expiresAt:new Date(now+86400000).toISOString()});
  }
  authorizations.push(new Headers(request.headers).get('Authorization')!);
  return Response.json({jsonrpc:'2.0',id:1,result:{tools:[]}});
 }) as typeof fetch});
 const call=()=>invoke('mcp',{message:{jsonrpc:'2.0',id:1,method:'tools/list'}});
 await call();now+=86400000;
 await Promise.all([call(),call()]);
 assert.equal(issued,2);
 assert.deepEqual(authorizations,['Bearer relay_mcp_run1','Bearer relay_mcp_run2','Bearer relay_mcp_run2']);
});

test('run proxy invalidates a refused token for the next call without replaying the request',async()=>{
 const {createRunMcpProxy}=await import('../src/relay-mcp-managed.js');
 let issued=0,attempts=0;
 const invoke=createRunMcpProxy({backendUrl:'https://relay.example',sandboxId:'node',nodeToken:'node',commandId:'command',leaseId:'lease',signal:new AbortController().signal,fetchFn:(async(url:unknown)=>{
  if(String(url).endsWith('/mcp-token'))return Response.json({token:`relay_mcp_run${++issued}`});
  attempts++;
  if(attempts===1)return Response.json({detail:'expired'},{status:401});
  return Response.json({jsonrpc:'2.0',id:1,result:{}});
 }) as typeof fetch});
 const call=()=>invoke('mcp',{message:{jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'relay_create_task',arguments:{title:'work'}}}});
 await assert.rejects(call(),/401/);
 assert.equal(attempts,1,'the failed write must never be replayed automatically');
 await call();assert.equal(issued,2);assert.equal(attempts,2);
});

test('a late refusal for an old run token cannot discard a refreshed credential',async t=>{
 const {createRunMcpProxy}=await import('../src/relay-mcp-managed.js');
 let now=Date.parse('2026-11-10T00:00:00Z'),issued=0;
 t.mock.method(Date,'now',()=>now);
 const entered=Promise.withResolvers<void>(),reply=Promise.withResolvers<Response>();
 const invoke=createRunMcpProxy({backendUrl:'https://relay.example',sandboxId:'node',nodeToken:'node',commandId:'command',leaseId:'lease',signal:new AbortController().signal,fetchFn:(async(url:unknown,request:RequestInit)=>{
  if(String(url).endsWith('/mcp-token'))return Response.json({token:`relay_mcp_run${++issued}`,expiresAt:new Date(now+86400000).toISOString()});
  if(new Headers(request.headers).get('Authorization')==='Bearer relay_mcp_run1'){entered.resolve();return reply.promise;}
  return Response.json({jsonrpc:'2.0',id:1,result:{tools:[]}});
 }) as typeof fetch});
 const call=()=>invoke('mcp',{message:{jsonrpc:'2.0',id:1,method:'tools/list'}});
 const old=call();
 await entered.promise;now+=86400000;await call();
 reply.resolve(Response.json({detail:'expired'},{status:401}));
 await assert.rejects(old,/401/);
 await call();assert.equal(issued,2);
});

test('expired credentials cannot bypass an ended run lease by falling back to the old token',async t=>{
 const {createRunMcpProxy}=await import('../src/relay-mcp-managed.js');
 let now=Date.parse('2026-11-10T00:00:00Z'),issued=0,toolCalls=0;
 t.mock.method(Date,'now',()=>now);
 const invoke=createRunMcpProxy({backendUrl:'https://relay.example',sandboxId:'node',nodeToken:'node',commandId:'command',leaseId:'lease',signal:new AbortController().signal,fetchFn:(async(url:unknown)=>{
  if(String(url).endsWith('/mcp-token')){
   if(++issued>1)return Response.json({detail:'Run lease is no longer active'},{status:409});
   return Response.json({token:'relay_mcp_run1',expiresAt:new Date(now+86400000).toISOString()});
  }
  toolCalls++;return Response.json({jsonrpc:'2.0',id:1,result:{tools:[]}});
 }) as typeof fetch});
 const call=()=>invoke('mcp',{message:{jsonrpc:'2.0',id:1,method:'tools/list'}});
 await call();now+=86400000;
 await assert.rejects(call(),/409/);assert.equal(toolCalls,1);assert.equal(issued,2);
});

for(const failure of ['network','server']){
 test(`run proxy never retries an uncertain write after a ${failure} failure`,async()=>{
  const {createRunMcpProxy}=await import('../src/relay-mcp-managed.js');
  let calls=0;
  const invoke=createRunMcpProxy({backendUrl:'https://relay.example',sandboxId:'node',nodeToken:'node',commandId:'command',leaseId:'lease',signal:new AbortController().signal,fetchFn:(async(url:unknown)=>{
   if(String(url).endsWith('/mcp-token'))return Response.json({token:'relay_mcp_run'});
   calls++;
   if(failure==='network')throw new Error('lost response');
   return Response.json({detail:'unavailable'},{status:503});
  }) as typeof fetch});
  await assert.rejects(invoke('mcp',{message:{jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'relay_create_task',arguments:{title:'work'}}}}));
  assert.equal(calls,1);
 });
}

test('run proxy consumes only the next empty ready notice on a negotiated stateless transport', async () => {
 const {createRunMcpProxy}=await import('../src/relay-mcp-managed.js');
 const methods:string[]=[];
 let sessionful=false;
 const invoke=createRunMcpProxy({
  backendUrl:'https://relay.example',sandboxId:'node',nodeToken:'node',commandId:'command',signal:new AbortController().signal,
  fetchFn:async(url,init)=>{
   if(String(url).endsWith('/mcp-token'))return Response.json({token:'relay_mcp_run'});
   const {method,id}=JSON.parse(String(init?.body));
   methods.push(method);
   if(!id)return new Response(null,{status:202});
   return Response.json({jsonrpc:'2.0',id,result:{protocolVersion:'2025-11-25'}},{
    headers:{'X-Relay-MCP-Stateless':'1',...(sessionful?{'MCP-Session-Id':'session'}:{})},
   });
  },
 });
 const start=()=>invoke('mcp',{message:{jsonrpc:'2.0',id:1,method:'initialize'}});
 const ready=()=>invoke('mcp',{message:{jsonrpc:'2.0',method:'notifications/initialized',params:{}}});
 await start();
 assert.equal(await ready(),null);
 assert.deepEqual(methods,['initialize']);
 await ready();
 sessionful=true;
 await start();
 await ready();
 assert.deepEqual(methods,['initialize','notifications/initialized','initialize','notifications/initialized']);
});

test('only concurrent identical stateless probes share a run request, preserving caller ids', async () => {
 const {createRunMcpProxy}=await import('../src/relay-mcp-managed.js');
 let sent=0, sessionful=false;
 const invoke=createRunMcpProxy({
  backendUrl:'https://relay.example',sandboxId:'node',nodeToken:'node',commandId:'command',signal:new AbortController().signal,
  fetchFn:async(url,init)=>{
   if(String(url).endsWith('/mcp-token'))return Response.json({token:'relay_mcp_run'});
   const {id}=JSON.parse(String(init?.body));
   sent++;
   return Response.json({jsonrpc:'2.0',id,result:{protocolVersion:'2025-11-25'}},{
    headers:{'X-Relay-MCP-Stateless':'1',...(sessionful?{'MCP-Session-Id':'session'}:{})},
   });
  },
 });
 const call=(method:string,id:number,params={})=>invoke('mcp',{message:{jsonrpc:'2.0',id,method,params}});
 for(const method of ['initialize','server/discover','tools/list']) {
  sent=0;
  const results=await Promise.all([call(method,1),call(method,2)]);
  assert.deepEqual(results.map(reply=>reply?.id),[1,2]);
  assert.equal(sent,1);
  await call(method,3);
  assert.equal(sent,2);
 }
 sent=0;
 await Promise.all([call('tools/list',1),call('tools/list',2,{cursor:'next'})]);
 await Promise.all([call('tools/call',1),call('tools/call',2)]);
 sessionful=true;
 await Promise.all([call('initialize',1),call('initialize',2)]);
 assert.equal(sent,6);
});
