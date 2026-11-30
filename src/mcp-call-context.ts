import {AsyncLocalStorage} from 'node:async_hooks';
import type {ClientCapabilities,Progress} from '@modelcontextprotocol/sdk/types.js';
interface CallContext {
 verificationRead?:boolean;
 trace?:(stage:'upstreamRequest'|'upstreamResponse',value:unknown)=>void;
 signal:AbortSignal;
 progress:(progress:Progress)=>Promise<void>;
}
export interface InteractiveCallContext extends CallContext {
 sessionId:string;
 capabilities:ClientCapabilities;
 interact:(method:'sampling/createMessage'|'elicitation/create'|'roots/list',params:unknown,signal:AbortSignal)=>Promise<unknown>;
}
export type McpCallContext = InteractiveCallContext | (CallContext & {capabilities?:never});
export const mcpCallContext=new AsyncLocalStorage<McpCallContext>();
