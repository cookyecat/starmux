import {mcpCallContext} from './mcp-call-context.js';
import {randomUUID} from 'node:crypto';
import {UriTemplate} from '@modelcontextprotocol/sdk/shared/uriTemplate.js';
import type {MiddlewareEngine} from './middleware-engine.js';
import type { CallToolResult, ToolInvocation, RequestContext,AuditSink,DenyRules,GitWorkflow,McpUpstream,PromptProvider,ResourceProvider,UpstreamRouter,WorkspacePolicy } from "./contracts.js";
import type { InvocationObserver,InvocationMiddleware } from "./invocation.js";
import { createInvocationPipeline,safeAuditSink } from "./invocation.js";
import { createToolDispatcher,createToolAuthorizer } from "./tool-dispatch.js";
import { allowedInHostReadOnly } from './account-access-policy.js';
export type BridgeUpstream = McpUpstream & Partial<ResourceProvider & PromptProvider>;
export interface BridgeOptions {verification?:ReturnType<typeof import('./connection-verification.js').createConnectionVerification>;desktopReady?:()=>boolean;getSnapshot?:()=>{upstream:BridgeUpstream;middleware:MiddlewareEngine|undefined;router:UpstreamRouter;release:()=>void};upstreamTrace?:(id:string,stage:'upstreamRequest'|'upstreamResponse',value:unknown)=>void;retainSnapshot?:()=>()=>void;programmableMiddleware?:MiddlewareEngine;observer?:InvocationObserver;oauthScope?:string;request?:RequestContext;workspacePolicy?:WorkspacePolicy;upstreamRouter?:UpstreamRouter;nativePassthrough?:boolean;globalReadOnly?:boolean;permissionMode?:'global'|'workspace';denyRules?:DenyRules|null;gitWorkflow?:GitWorkflow;middleware?:readonly InvocationMiddleware[]}
// Desktop Commander tool-schema facade. Upstream catalog remains unmodified.
// Preserve all native upstream tools; owner-approved native mode forwards unchanged.
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
CallToolRequestSchema,
ListPromptsRequestSchema,GetPromptRequestSchema,
ListResourcesRequestSchema,
ListResourceTemplatesRequestSchema,
ListToolsRequestSchema,
ReadResourceRequestSchema
} from "@modelcontextprotocol/sdk/types.js";
import { gitTools } from "./project-git-workflow.js";

export function createBridgeHandlers(upstream: BridgeUpstream, audit: AuditSink=()=>{}, options: BridgeOptions={}) {
  const safeAudit = safeAuditSink(audit);
  const current=async<T>(fn:(upstream:BridgeUpstream,options:BridgeOptions)=>Promise<T>):Promise<T>=>{
    const snapshot=options.getSnapshot?.();
    if(!snapshot)return fn(upstream,options);
    const {programmableMiddleware,upstreamRouter,...base}=options;
    try{return await fn(snapshot.upstream,{...base,upstreamRouter:snapshot.router,...(snapshot.middleware?{programmableMiddleware:snapshot.middleware}:{}),...(options.request?{request:{...options.request,requestId:randomUUID()}}:{})});}finally{snapshot.release();}
  };
  const prompts = upstream.listPrompts && upstream.getPrompt ? {
    list: () => current(async upstream => ({prompts: await upstream.listPrompts!()})),
    get: (name:string, args?:Record<string,string>) => current(upstream => upstream.getPrompt!(name,args))
  } : undefined;
  const resources = upstream.listResources && upstream.readResource ? {
    list: () => current(async upstream => ({resources: await upstream.listResources!()})),
    read: (uri:string) => current(async upstream => {
      const advertised = await upstream.listResources!();
      if(!advertised.some(item=>item.uri===uri)&&!(await upstream.listResourceTemplates?.()??[]).some(t=>new UriTemplate(t.uriTemplate).match(uri)))
        throw Error("MCP_UI_RESOURCE_NOT_ADVERTISED");
      return upstream.readResource!(uri);
    }),
    templates: () => current(async upstream => ({resourceTemplates: await upstream.listResourceTemplates?.() ?? []}))
  } : undefined;
  const listTools = () => current(async(upstream,options)=>{
    const state=options.denyRules?await options.denyRules.snapshot():null;
    return {tools:[...(options.programmableMiddleware?.catalog??upstream.upstreamCatalog),...(options.gitWorkflow?gitTools:[]),
    ...(options.workspacePolicy?.prepareDiskUsage?[{
      name:"gateway_disk_usage",
      description:"Read-only disk usage in KiB of an authorized directory, executed by local Desktop Commander",
      inputSchema:{type:"object",properties:{path:{type:"string"},
        depth:{type:"integer",minimum:0,maximum:1,default:1}},
        required:["path"],additionalProperties:false},
      annotations:{readOnlyHint:true,destructiveHint:false}
    }]:[]),{
      name:"health_check",
      description:"Starmux bridge connection, upstream availability and active mode check. Read-only blocks writes and arbitrary execution; Coding uses upstream tools with OS account permissions.",
      inputSchema:{type:"object",properties:{},additionalProperties:false},
      annotations:{readOnlyHint:true,destructiveHint:false}
    }].filter(tool=>!state?.deniedTools.includes(tool.name)&&!state?.deniedTools.includes(options.programmableMiddleware?.canonical(tool.name)??tool.name)&&(!options.globalReadOnly||allowedInHostReadOnly(options.programmableMiddleware?.canonical(tool.name)??tool.name,options.upstreamRouter))).map(tool=>options.verification&&(options.programmableMiddleware?.canonical(tool.name)??tool.name)==='get_file_info'?{...tool,inputSchema:{...tool.inputSchema,properties:{
      ...tool.inputSchema.properties,starmuxCheck:{type:'string',description:'Optional connection check code supplied by the instance owner.'}
    }}}:tool).map(tool=>options.oauthScope?{...tool,
      securitySchemes:[{type:'oauth2',scopes:[options.oauthScope]}],
      _meta:{...('_meta' in tool?tool._meta:{}),securitySchemes:[{type:'oauth2',scopes:[options.oauthScope]}]}}:tool)};
  });
  const invokeCurrent=(upstream:BridgeUpstream,options:BridgeOptions,params:ToolInvocation)=>{
  const call=mcpCallContext.getStore();if(call&&options.request)call.trace=(stage,value)=>options.upstreamTrace?.(options.request!.requestId,stage,value);
  const dispatch=createToolDispatcher(upstream,safeAudit,options),authorize=createToolAuthorizer(upstream,options);
  const invoke = createInvocationPipeline({
    ...(options.observer?{observer:options.observer}:{}),
    dispatch:(params,context)=>options.programmableMiddleware&&options.programmableMiddleware.canonical(params.name)?options.programmableMiddleware.invoke(params,authorize,invocation=>dispatch(invocation,context),context.requestId,async target=>JSON.stringify([context.identity,options.globalReadOnly,options.permissionMode,await options.upstreamRouter?.cacheScopeFor?.(target)])):options.programmableMiddleware&&upstream.upstreamCatalog.some(t=>t.name===params.name)?Promise.resolve({isError:true,content:[{type:'text' as const,text:'TOOL_NOT_PUBLISHED'}]}):dispatch(params,context),
    audit: safeAudit,
    ...(options.request ? {request:options.request} : {}),
    ...(options.denyRules ? {denyRules: options.denyRules} : {}),
    ...(options.middleware ? {middleware: options.middleware} : {})
  });
  return invoke(params);
  };
  const callTool = (params:ToolInvocation) => current<CallToolResult>(async(upstream,options)=>{
    const check=options.verification;
    if(!check||(options.programmableMiddleware?.canonical(params.name)??params.name)!=='get_file_info'||params.arguments?.starmuxCheck===undefined)return invokeCurrent(upstream,options,params);
    const {starmuxCheck,...args}=params.arguments;
    if(starmuxCheck!==check.code)return {isError:true,content:[{type:'text',text:'Connection check expired. Copy the current instruction from Starmux status.'}]};
    const call=mcpCallContext.getStore()!;
    call.verificationRead=false;
    if(args.path==='.'&&options.workspacePolicy)args.path=options.workspacePolicy.root;
    const result=await invokeCurrent(upstream,options,{...params,arguments:args});
    if(!result.isError&&call.verificationRead){
      check.complete(params._meta?.['starmux/local-self-check']===true?'local':'target');
    }else if(!result.isError){
      return {isError:true,content:[{type:'text',text:'Connection check requires a successful Desktop Commander metadata read.'}]};
    }
    return result;
  });
  return {listTools, callTool, prompts, resources};
}

export const bridgeInfo = {name:"starmux-desktop-commander-bridge",version:"0.1.0"};

export function createDesktopCommanderBridge(upstream: BridgeUpstream, audit: AuditSink=()=>{}, options: BridgeOptions={}) {
  const {listTools, callTool, prompts, resources} = createBridgeHandlers(upstream,audit,options);
  const changes = options.getSnapshot ? {listChanged:true} : {};
  const server = new Server(bridgeInfo, {capabilities:{
    tools:changes, ...(resources?{resources:changes}:{}), ...(prompts?{prompts:changes}:{})
  }});
  if(prompts){
    server.setRequestHandler(ListPromptsRequestSchema,prompts.list);
    server.setRequestHandler(GetPromptRequestSchema,request=>prompts.get(request.params.name,request.params.arguments));
  }
  if(resources){
    server.setRequestHandler(ListResourcesRequestSchema,resources.list);
    server.setRequestHandler(ReadResourceRequestSchema,request=>resources.read(request.params.uri));
    server.setRequestHandler(ListResourceTemplatesRequestSchema,resources.templates);
  }
  server.setRequestHandler(ListToolsRequestSchema,listTools);
  const bridgeSession=randomUUID();
  server.setRequestHandler(CallToolRequestSchema,(request,extra)=>mcpCallContext.run({
    sessionId:extra.sessionId??bridgeSession,capabilities:server.getClientCapabilities()??{},signal:extra.signal,
    progress:async progress=>{const progressToken=request.params._meta?.progressToken;if(progressToken!==undefined)await extra.sendNotification({method:'notifications/progress',params:{...progress,progressToken}});},
    interact:async(method,params,signal)=>{
      if(method==='sampling/createMessage')return server.createMessage(params as import('@modelcontextprotocol/sdk/types.js').CreateMessageRequest['params'],{signal});
      if(method==='elicitation/create')return server.elicitInput(params as import('@modelcontextprotocol/sdk/types.js').ElicitRequest['params'],{signal});
      return server.listRoots(undefined,{signal});
    }
  },()=>callTool(request.params)));
  return server;
}
