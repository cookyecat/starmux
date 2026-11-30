import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,writeFile,mkdir} from 'node:fs/promises';
import path from 'node:path';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {Client as ModernClient,StreamableHTTPClientTransport as ModernTransport} from '@modelcontextprotocol/client';
import {CreateMessageRequestSchema,ToolListChangedNotificationSchema,ListRootsRequestSchema,ElicitRequestSchema} from '@modelcontextprotocol/sdk/types.js';
import {createGatewayRuntime} from '../dist/src/dc-workspace-http.js';
import {createAccessControl} from '../dist/src/access-control.js';
import {namespaceUri,resolveNamespacedUri} from '../dist/src/resource-namespace.js';
async function fixture(t,{readOnly=false}={}){
 await mkdir('.internal',{recursive:true});const root=await mkdtemp(path.resolve('.internal/gateway-upgrade-wire-'));t.after(()=>rm(root,{recursive:true,force:true}));
 const upstreamFile=path.join(root,'upstreams.json'),middlewareFile=path.join(root,'middlewares.json'),accessFile=path.join(root,'access.json');
 const definition={id:'fixture',transport:'stdio',command:process.execPath,args:[path.resolve('tests/fixtures/gateway-upstream.mjs'),'first'],allowTools:['echo','wait','ask','progress'],...(readOnly?{allowToolsInReadOnly:['echo']}:{})};
 const save=async(def=definition,middlewares=[])=>{await writeFile(upstreamFile,JSON.stringify({version:1,upstreams:[def]}),{mode:0o600});await writeFile(middlewareFile,JSON.stringify(middlewares),{mode:0o600});};
 await save();const access=await createAccessControl(accessFile);
 const runtime=createGatewayRuntime({env:{STARMUX_PROJECT_ROOT:root,STARMUX_PROJECT_PORT:'0',STARMUX_PERMISSION_MODE:'global',STARMUX_WORKSPACE_MODE:readOnly?'read-only':'read-write',STARMUX_DEV_COMMANDS:'trusted-project',STARMUX_DC_ACCESS_MODE:readOnly?'workspace':'native',STARMUX_UPSTREAMS_FILE:upstreamFile,STARMUX_ACCESS_FILE:accessFile},audit:()=>{}});
 t.after(()=>runtime.close());await runtime.start();
 const connect=async(name,capabilities={})=>{const client=new Client({name,version:'1'},{capabilities});const transport=new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${runtime.port}/mcp`));t.after(()=>client.close());return {client,transport,start:()=>client.connect(transport)};};
 return {runtime,root,access,definition,save,upstreamFile,middlewareFile,connect};
}

const modernVersion='2026-07-28';
function modernPost(port,method,params={},options={}){
 const version=options.version??modernVersion;
 const headers={
  accept:'application/json, text/event-stream','content-type':'application/json',
  'mcp-protocol-version':version,'mcp-method':method,
  ...(params.name?{'mcp-name':params.name}:{}),...options.headers
 };
 const body={jsonrpc:'2.0',id:options.id??'openai-mcp-discover',method,params:{...params,_meta:{
  'io.modelcontextprotocol/protocolVersion':version,
  'io.modelcontextprotocol/clientInfo':{name:'openai-mcp',version:'1.0.0'},
  'io.modelcontextprotocol/clientCapabilities':{
   experimental:{'openai/visibility':{enabled:true}},
   extensions:{'io.modelcontextprotocol/ui':{mimeTypes:['text/html;profile=mcp-app']}}
  }
 }}};
 return fetch(`http://127.0.0.1:${port}/mcp`,{method:'POST',headers,body:JSON.stringify(body)});
}
async function modernResult(response,id='openai-mcp-discover'){
 const body=await response.text();
 assert.equal(response.status,200,body);
 assert.equal(response.headers.get('mcp-session-id'),null);
 const messages=response.headers.get('content-type').includes('text/event-stream')
  ?body.split(/\r?\n/).filter(line=>/^data:\s*\{/.test(line)).map(line=>JSON.parse(line.slice(5)))
  :[JSON.parse(body)];
 const message=messages.find(item=>item.id===id);
 assert.ok(message,body);
 assert.equal(message.error,undefined,body);
 assert.equal(message.result.resultType,'complete');
 return message.result;
}

test('modern discovery and stateless calls share authentication and read-only grants with legacy sessions',{timeout:30000},async t=>{
 const f=await fixture(t,{readOnly:true});
 const credential=await f.access.create('wire-test',null,true);
 const headers={authorization:`Bearer ${credential.key}`};
 const post=(method,params,options={})=>modernPost(f.runtime.port,method,params,{headers,...options});
 assert.equal((await modernPost(f.runtime.port,'server/discover')).status,401);
 const legacy=new Client({name:'legacy-wire-test',version:'1'});
 t.after(()=>legacy.close());
 const url=new URL(`http://127.0.0.1:${f.runtime.port}/mcp`);
 const transport=new StreamableHTTPClientTransport(url,{requestInit:{headers}});
 await legacy.connect(transport);
 assert.ok(transport.sessionId);

 const discover=await modernResult(await post('server/discover'));
 assert.ok(discover.supportedVersions.includes(modernVersion));
 assert.ok(discover.capabilities.tools);
 assert.equal(discover._meta['io.modelcontextprotocol/serverInfo'].name,legacy.getServerVersion().name);
 const listed=await modernResult(await post('tools/list',{},{id:1}),1);
 const legacyTools=(await legacy.listTools()).tools;
 const legacyNames=legacyTools.map(tool=>tool.name).sort();
 const modernFields=listed.tools.find(tool=>tool.name==='fixture__echo').inputSchema.properties;
 assert.deepEqual(modernFields,{text:{type:'string'},options:{type:'object',properties:{'x-mcp-header':{type:'string'}},default:{'x-mcp-header':'argument data'}}});
 const legacyFields=legacyTools.find(tool=>tool.name==='fixture__echo').inputSchema.properties;
 assert.equal(legacyFields.text['x-mcp-header'],'Text');
 assert.equal(legacyFields.options.properties['x-mcp-header']['x-mcp-header'],'Option');
 assert.deepEqual(listed.tools.map(tool=>tool.name).sort(),legacyNames);
 assert.ok(legacyNames.includes('fixture__echo'));
 assert.ok(!legacyNames.includes('fixture__wait'));

 const call={name:'fixture__echo',arguments:{text:'read-only request'}};
 const modern=new ModernClient({name:'modern-wire-test',version:'1'},{versionNegotiation:{mode:'auto'}});
 t.after(()=>modern.close());
 await modern.connect(new ModernTransport(url,{requestInit:{headers}}));
 assert.equal(modern.getProtocolEra(),'modern');
 assert.equal(modern.getNegotiatedProtocolVersion(),modernVersion);
 assert.deepEqual((await modern.listTools()).tools.map(tool=>tool.name).sort(),legacyNames);
 const result=await modern.callTool(call);
 assert.deepEqual(result.structuredContent,(await legacy.callTool(call)).structuredContent);
 assert.equal(result.content[0].text,'first');
 const uri=namespaceUri('fixture','ui://fixture/app.html');
 assert.ok((await modern.listResources()).resources.some(resource=>resource.uri===uri));
 assert.equal((await modern.readResource({uri})).contents[0].text,'first');
 assert.ok((await modern.listPrompts()).prompts.some(prompt=>prompt.name==='fixture__hello'));
 assert.equal((await modern.getPrompt({name:'fixture__hello'})).messages[0].content.text,'first');
 const denied=await modernResult(await post('tools/call',{name:'fixture__wait',arguments:{}},{id:3}),3);
 assert.equal(denied.isError,true);
 assert.match(denied.content[0].text,/READ_ONLY_MODE/);
 await f.access.revoke(credential.id);
 assert.equal((await post('tools/call',call)).status,401);
});

test('modern requests report invalid routing headers and unsupported versions before dispatch',{timeout:30000},async t=>{
 const {runtime}=await fixture(t);
 const call={name:'fixture__echo',arguments:{}};
 for(const headers of [{'mcp-method':'tools/list'},{'mcp-name':'fixture__wait'},{'mcp-protocol-version':'2025-11-25'}]){
  const response=await modernPost(runtime.port,'tools/call',call,{headers});
  assert.equal(response.status,400);
  assert.equal((await response.json()).error.code,-32020);
 }
 const unsupported=await modernPost(runtime.port,'server/discover',{},{version:'2099-01-01'});
 assert.equal(unsupported.status,400);
 const {error}=await unsupported.json();
 assert.equal(error.code,-32022);
 assert.ok(error.data.supported.includes(modernVersion));
 const unknown=await modernPost(runtime.port,'unknown/method');
 assert.equal(unknown.status,404);
 assert.equal((await unknown.json()).error.code,-32601);
});
test('live replacement pins old calls, updates existing sessions, and preserves old version on candidate failure',{timeout:30000},async t=>{
 const f=await fixture(t),{client,start}=await f.connect('lifecycle');await start();let changed=0;client.setNotificationHandler(ToolListChangedNotificationSchema,()=>{changed++;});
 const pending=client.callTool({name:'fixture__wait',arguments:{delay:300}});await new Promise(r=>setTimeout(r,40));
 await f.save({...f.definition,args:[f.definition.args[0],'second']});await f.runtime.apply(f.upstreamFile,f.middlewareFile);
 assert.equal((await pending).content[0].text,'first');assert.equal((await client.callTool({name:'fixture__echo'})).content[0].text,'second');
 assert.ok(changed>=1);
 await f.save({...f.definition,command:path.join(f.root,'missing')});await assert.rejects(f.runtime.apply(f.upstreamFile,f.middlewareFile));
 assert.equal((await client.callTool({name:'fixture__echo'})).content[0].text,'second');
});
test('resources, templates, prompts and app URI ownership survive namespacing',{timeout:30000},async t=>{
 const f=await fixture(t),{client,start}=await f.connect('resources');await start();
 const tools=await client.listTools();assert.equal(tools.tools.find(t=>t.name==='fixture__echo')._meta.ui.resourceUri,namespaceUri('fixture','ui://fixture/app.html'));
 const resources=await client.listResources();const owned=resources.resources.find(r=>r.uri.startsWith('starmux://fixture/'));assert.ok(owned);
 assert.equal((await client.readResource({uri:owned.uri})).contents[0].uri,owned.uri);
 const templates=await client.listResourceTemplates();assert.ok(templates.resourceTemplates.some(t=>t.uriTemplate===namespaceUri('fixture','fixture://docs/{name}')));
 assert.equal((await client.readResource({uri:namespaceUri('fixture','fixture://docs/readme')})).contents[0].text,'first');
 assert.ok((await client.listPrompts()).prompts.some(p=>p.name==='fixture__hello'));
 assert.equal((await client.getPrompt({name:'fixture__hello'})).messages[0].content.text,'first');
 assert.deepEqual(resolveNamespacedUri(namespaceUri('fixture','file:///a%20b?q=1#x')),{serverId:'fixture',uri:'file:///a%20b?q=1#x'});
});
test('sampling is isolated to the originating client; progress and cancellation are forwarded',{timeout:30000},async t=>{
 const f=await fixture(t);const clients=[];
 for(const name of ['client-a','client-b']){const c=await f.connect(name,{sampling:{},roots:{},elicitation:{form:{}}});c.client.setRequestHandler(CreateMessageRequestSchema,async()=>({model:'fixture',role:'assistant',content:{type:'text',text:name}}));c.client.setRequestHandler(ListRootsRequestSchema,async()=>({roots:[{uri:'file:///'+name}]}));c.client.setRequestHandler(ElicitRequestSchema,async()=>({action:'accept',content:{answer:name}}));await c.start();clients.push(c.client);}
 const outputs=await Promise.all(clients.map(c=>c.callTool({name:'fixture__ask'})));assert.deepEqual(outputs.map(o=>o.content[0].text),['client-a','client-b']);
 for(const kind of ['roots','elicitation']){const answers=await Promise.all(clients.map(c=>c.callTool({name:'fixture__ask',arguments:{kind}})));assert.deepEqual(answers.map(r=>r.content[0].text),kind==='roots'?['file:///client-a','file:///client-b']:['client-a','client-b']);}
 const progress=[];await clients[0].callTool({name:'fixture__progress'},undefined,{onprogress:p=>progress.push(p)});assert.equal(progress[0].progress,1);
 const controller=new AbortController();const pending=clients[0].callTool({name:'fixture__wait',arguments:{delay:5000}},undefined,{signal:controller.signal});setTimeout(()=>controller.abort(),50);await assert.rejects(pending);
 assert.equal((await clients[1].callTool({name:'fixture__echo'})).content[0].text,'first');
});
test('plugin replacement preserves the old response chain for an in-flight call',{timeout:30000},async t=>{
 const f=await fixture(t);const module=path.resolve('tests/fixtures/middleware-plugin.mjs');
 await f.save(f.definition,[{id:'version',module,options:{tag:'old'}}]);await f.runtime.apply(f.upstreamFile,f.middlewareFile);
 const {client,start}=await f.connect('hot-plugin');await start();
 const pending=client.callTool({name:'fixture__wait',arguments:{delay:250}});await new Promise(r=>setTimeout(r,40));
 await f.save(f.definition,[{id:'version',module,options:{tag:'new'}}]);await f.runtime.apply(f.upstreamFile,f.middlewareFile);
 assert.equal((await pending).content.at(-1).text,'old');assert.equal((await client.callTool({name:'fixture__echo'})).content.at(-1).text,'new');
});

test('changing one service preserves unchanged plugin worker state',{timeout:30000},async t=>{
 const f=await fixture(t),module=path.resolve('tests/fixtures/middleware-plugin.mjs');const middleware=[{id:'counter',module,options:{counter:true}}];
 await f.save(f.definition,middleware);await f.runtime.apply(f.upstreamFile,f.middlewareFile);
 const {client,start}=await f.connect('unchanged-plugin');await start();assert.equal((await client.callTool({name:'fixture__echo'})).structuredContent.args.sequence,1);
 await f.save({...f.definition,args:[f.definition.args[0],'changed']},middleware);await f.runtime.apply(f.upstreamFile,f.middlewareFile);
 assert.equal((await client.callTool({name:'fixture__echo'})).structuredContent.args.sequence,2);
});

test('HTTP body byte limit is identical for Content-Length and chunked requests, with UTF-8 intact',{timeout:30000},async t=>{
 const {request}=await import('node:http');
 const f=await fixture(t),{client,transport,start}=await f.connect('body-limits');await start();
 const limit=1024*1024;
 const send=(body,chunked,split=body.length)=>new Promise((resolve,reject)=>{
  const req=request(`http://127.0.0.1:${f.runtime.port}/mcp`,{method:'POST',headers:{'content-type':'application/json',accept:'application/json, text/event-stream','mcp-session-id':transport.sessionId,...(chunked?{'transfer-encoding':'chunked'}:{'content-length':body.length})}},res=>{let text='';res.on('data',d=>text+=d);res.on('end',()=>resolve({status:res.statusCode,text}));});
  req.on('error',reject);req.write(body.subarray(0,split));setImmediate(()=>req.end(body.subarray(split)));
 });
 const raw=Buffer.from(JSON.stringify({jsonrpc:'2.0',id:999,method:'tools/call',params:{name:'fixture__echo',arguments:{text:'你好🙂'}}}));
 for(const chunked of [false,true]){
  for(const size of [65537,limit,limit+1]){
   const response=await send(Buffer.concat([raw,Buffer.alloc(size-raw.length,32)]),chunked,raw.indexOf(Buffer.from('你'))+1);
   assert.equal(response.status,size>limit?413:200,JSON.stringify({chunked,size,response}));
   if(size<=limit)assert.ok(response.text.includes('你好🙂'),'multibyte UTF-8 split across chunks must survive');
  }
 }
 assert.equal((await client.callTool({name:'fixture__echo'})).isError,undefined);
});
