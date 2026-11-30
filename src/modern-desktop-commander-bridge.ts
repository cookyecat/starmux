import {isSpecType, Server} from '@modelcontextprotocol/server';
import {bridgeInfo, createBridgeHandlers, type BridgeOptions, type BridgeUpstream} from './desktop-commander-facade.js';
import {mcpCallContext} from './mcp-call-context.js';
import type {AuditSink} from './contracts.js';
import {isRecord} from './validation.js';

function bodyParameterSchema<T extends {properties?:unknown}>(schema:T):T {
  const inputSchema=structuredClone(schema);
  const properties:unknown[]=[inputSchema.properties];
  // This gateway routes tool arguments in the body. Only property schemas can declare header mirrors.
  while(properties.length){
    const group=properties.pop();
    if(!isRecord(group))continue;
    for(const field of Object.values(group)){
      if(!isRecord(field))continue;
      delete field['x-mcp-header'];
      if(field.properties)properties.push(field.properties);
    }
  }
  return inputSchema;
}

export function createModernDesktopCommanderBridge(upstream:BridgeUpstream, audit:AuditSink, options:BridgeOptions) {
  const {prompts, resources, listTools, callTool} = createBridgeHandlers(upstream, audit, options);
  const server = new Server(bridgeInfo, {
    supportedProtocolVersions:['2026-07-28'],
    capabilities:{tools:{}, ...(prompts && {prompts:{}}), ...(resources && {resources:{}})}
  });
  server.setRequestHandler('tools/list',async () => {
    const {tools} = await listTools();
    const catalog = {tools:tools.map(tool=>({...tool,inputSchema:bodyParameterSchema(tool.inputSchema)}))};
    if(!isSpecType.ListToolsResult(catalog))throw Error('Invalid MCP tool catalog');
    return catalog;
  });
  server.setRequestHandler('tools/call',async ({params}, {mcpReq}) => {
    const progressToken = params._meta?.progressToken;
    const result = await mcpCallContext.run({
      signal:mcpReq.signal,
      progress:async progress => {
        if(progressToken!==undefined)await mcpReq.notify({method:'notifications/progress',params:{...progress,progressToken}});
      }
    }, () => callTool(params));
    return server.projectCallToolResult(result,undefined);
  });
  if(prompts){
    server.setRequestHandler('prompts/list',prompts.list);
    server.setRequestHandler('prompts/get',({params})=>prompts.get(params.name,params.arguments));
  }
  if(resources){
    server.setRequestHandler('resources/list',resources.list);
    server.setRequestHandler('resources/read',({params})=>resources.read(params.uri));
    server.setRequestHandler('resources/templates/list',resources.templates);
  }
  return server;
}
