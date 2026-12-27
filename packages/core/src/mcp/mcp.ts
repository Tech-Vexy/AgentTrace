import {
  GEN_AI_ATTRS,
  JSONRPC_ATTRS,
  MCP_ATTRS,
} from "../schema/attributes.js";
import {
  SpanKind,
  SpanStatusCode,
  dateToUnixNano,
  generateSpanId,
  generateTraceId,
  type AgentSpan,
  type SpanProvenance,
} from "../schema/span.js";

/**
 * Model Context Protocol support.
 *
 * MCP is JSON-RPC 2.0. This module turns a request/response exchange into
 * canonical AgentTrace spans that follow the OpenTelemetry GenAI MCP
 * conventions:
 * - Span kind is CLIENT for the caller side (default) or SERVER.
 * - Span name is `{method} {tool}`, `{method} {prompt}`, or `{method}`.
 * - Tool calls carry `gen_ai.operation.name = execute_tool`.
 * - Request arguments and results are NEVER copied into a span.
 */

export const MCP_METHODS = [
  "initialize",
  "ping",
  "tools/list",
  "tools/call",
  "resources/list",
  "resources/templates/list",
  "resources/read",
  "resources/subscribe",
  "resources/unsubscribe",
  "prompts/list",
  "prompts/get",
  "sampling/createMessage",
  "completion/complete",
  "logging/setLevel",
] as const;

export type KnownMcpMethod = (typeof MCP_METHODS)[number];

export interface McpJsonRpcError {
  code?: number | undefined;
  message?: string | undefined;
}

export interface McpJsonRpcMessage {
  jsonrpc?: string | undefined;
  id?: string | number | null | undefined;
  method?: string | undefined;
  params?: Record<string, unknown> | undefined;
  result?: unknown;
  error?: McpJsonRpcError | undefined;
}

/** Parses one JSON-RPC message. Returns null for malformed or non-object input. */
export function parseMcpJsonRpc(raw: string): McpJsonRpcMessage | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    return parsed as McpJsonRpcMessage;
  } catch {
    return null;
  }
}

function hasRequestId(message: McpJsonRpcMessage): boolean {
  return message.id !== undefined && message.id !== null;
}

export function isMcpRequest(message: McpJsonRpcMessage): boolean {
  return typeof message.method === "string" && message.method.length > 0 && hasRequestId(message);
}

export function isMcpResponse(message: McpJsonRpcMessage): boolean {
  return (
    message.method === undefined &&
    hasRequestId(message) &&
    (message.result !== undefined || message.error !== undefined)
  );
}

function stringField(obj: unknown, key: string): string | undefined {
  if (!obj || typeof obj !== "object") {
    return undefined;
  }
  const value = (obj as Record<string, unknown>)[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

export interface McpTargetInfo {
  toolName?: string | undefined;
  promptName?: string | undefined;
  resourceUri?: string | undefined;
}

/** Extracts only safe identifiers (never arguments or results) from params. */
export function extractMcpTarget(method: string, params: unknown): McpTargetInfo {
  if (method === "tools/call") {
    const name = stringField(params, "name");
    return name ? { toolName: name } : {};
  }
  if (method === "prompts/get") {
    const name = stringField(params, "name");
    return name ? { promptName: name } : {};
  }
  if (method === "resources/read" || method === "resources/subscribe" || method === "resources/unsubscribe") {
    const uri = stringField(params, "uri");
    return uri ? { resourceUri: uri } : {};
  }
  return {};
}

export function mcpSpanName(method: string, target: McpTargetInfo = {}): string {
  if (target.toolName) {
    return `${method} ${target.toolName}`;
  }
  if (target.promptName) {
    return `${method} ${target.promptName}`;
  }
  return method;
}

export interface McpRequestContext extends McpTargetInfo {
  method: string;
  protocolVersion?: string | undefined;
  sessionId?: string | undefined;
  serverName?: string | undefined;
  requestId?: string | undefined;
  isError?: boolean | undefined;
  errorType?: string | undefined;
  errorMessage?: string | undefined;
}

export function mcpAttributes(ctx: McpRequestContext): Record<string, unknown> {
  const attrs: Record<string, unknown> = {
    [MCP_ATTRS.METHOD_NAME]: ctx.method,
  };
  if (ctx.toolName) {
    attrs[GEN_AI_ATTRS.TOOL_NAME] = ctx.toolName;
  }
  if (ctx.promptName) {
    attrs[GEN_AI_ATTRS.PROMPT_NAME] = ctx.promptName;
  }
  if (ctx.resourceUri) {
    attrs[MCP_ATTRS.RESOURCE_URI] = ctx.resourceUri;
  }
  if (ctx.protocolVersion) {
    attrs[MCP_ATTRS.PROTOCOL_VERSION] = ctx.protocolVersion;
  }
  if (ctx.sessionId) {
    attrs[MCP_ATTRS.SESSION_ID] = ctx.sessionId;
    // Sentry's agent conversation view groups spans by gen_ai.conversation.id.
    attrs[GEN_AI_ATTRS.CONVERSATION_ID] = ctx.sessionId;
  }
  if (ctx.serverName) {
    attrs[MCP_ATTRS.SERVER_NAME] = ctx.serverName;
  }
  if (ctx.requestId) {
    attrs[JSONRPC_ATTRS.REQUEST_ID] = ctx.requestId;
  }
  // Tool calls are compatible with GenAI execute_tool spans.
  if (ctx.method === "tools/call") {
    attrs[GEN_AI_ATTRS.OPERATION_NAME] = "execute_tool";
    attrs[GEN_AI_ATTRS.OPERATION_TYPE] = "tool";
  }
  if (ctx.isError || ctx.errorType) {
    attrs["error.type"] = ctx.errorType ?? "tool_execution_error";
  }
  if (ctx.errorMessage) {
    attrs["error.message"] = ctx.errorMessage;
  }
  return attrs;
}

export interface BuildMcpSpanInput extends McpRequestContext {
  traceId: string;
  spanId: string;
  parentSpanId?: string | undefined;
  kind?: number | undefined;
  startMs: number;
  endMs?: number | undefined;
  statusCode?: number | undefined;
  provenance: SpanProvenance;
}

export function buildMcpSpan(input: BuildMcpSpanInput): AgentSpan {
  const target: McpTargetInfo = {
    ...(input.toolName !== undefined ? { toolName: input.toolName } : {}),
    ...(input.promptName !== undefined ? { promptName: input.promptName } : {}),
    ...(input.resourceUri !== undefined ? { resourceUri: input.resourceUri } : {}),
  };
  const failed = input.statusCode === SpanStatusCode.ERROR;
  return {
    traceId: input.traceId,
    spanId: input.spanId,
    ...(input.parentSpanId !== undefined ? { parentSpanId: input.parentSpanId } : {}),
    name: mcpSpanName(input.method, target),
    startTimeUnixNano: dateToUnixNano(input.startMs),
    ...(input.endMs !== undefined ? { endTimeUnixNano: dateToUnixNano(input.endMs) } : {}),
    kind: input.kind ?? SpanKind.CLIENT,
    status: {
      code: input.statusCode ?? (failed ? SpanStatusCode.ERROR : SpanStatusCode.OK),
      ...(input.errorMessage ? { message: input.errorMessage } : {}),
    },
    attributes: mcpAttributes(input),
    provenance: input.provenance,
  };
}

export interface McpRecorderOptions {
  /** Fixed trace id for every span from this recorder. Generated when omitted. */
  traceId?: string | undefined;
  sessionId?: string | undefined;
  protocolVersion?: string | undefined;
  serverName?: string | undefined;
  now?: (() => number) | undefined;
  provenance?: SpanProvenance | undefined;
  /** Maximum unanswered requests kept in memory; oldest are evicted first. */
  maxPendingCalls?: number | undefined;
}

export const DEFAULT_MAX_PENDING_MCP_CALLS = 1024;

interface PendingMcpCall {
  traceId: string;
  spanId: string;
  parentSpanId?: string | undefined;
  method: string;
  target: McpTargetInfo;
  startMs: number;
}

const DEFAULT_PROVENANCE: SpanProvenance = { coverage: "direct", source: "mcp-jsonrpc" };

/** JSON-RPC ids are typed: numeric `1` and string `"1"` must not collide. */
function pendingKey(id: string | number): string {
  return `${typeof id}:${String(id)}`;
}

/**
 * Stateful recorder for one MCP client (or server) connection. Feed it JSON-RPC
 * messages; it matches requests and responses by id and returns one span per
 * completed exchange. It keeps only ids, method names, timings, and safe
 * target identifiers — never arguments or results.
 */
export class McpSpanRecorder {
  private readonly traceId: string;
  private sessionId: string | undefined;
  private protocolVersion: string | undefined;
  private serverName: string | undefined;
  private readonly now: () => number;
  private readonly provenance: SpanProvenance;
  private readonly pending = new Map<string, PendingMcpCall>();
  private readonly maxPendingCalls: number;
  private readonly kind: number;

  constructor(options: McpRecorderOptions = {}) {
    this.traceId = options.traceId ?? generateTraceId();
    this.sessionId = options.sessionId;
    this.protocolVersion = options.protocolVersion;
    this.serverName = options.serverName;
    this.now = options.now ?? Date.now;
    this.provenance = options.provenance ?? DEFAULT_PROVENANCE;
    this.maxPendingCalls = options.maxPendingCalls ?? DEFAULT_MAX_PENDING_MCP_CALLS;
    this.kind = SpanKind.CLIENT;
  }

  setSessionId(sessionId: string | undefined): void {
    this.sessionId = sessionId;
  }

  setProtocolVersion(version: string | undefined): void {
    this.protocolVersion = version;
  }

  setServerName(name: string | undefined): void {
    this.serverName = name;
  }

  /** Learns session identifiers from an `initialize` response. */
  observeInitializeResponse(message: McpJsonRpcMessage): void {
    const version = stringField(message.result, "protocolVersion");
    if (version) {
      this.protocolVersion = version;
    }
  }

  /**
   * Registers an outgoing request and returns its handle. Notifications
   * (no id) return null; use `recordNotification` for those.
   */
  recordRequest(
    message: McpJsonRpcMessage,
    options: { startMs?: number | undefined; parentSpanId?: string | undefined } = {},
  ): string | null {
    const method = message.method;
    if (typeof method !== "string" || method.length === 0 || !hasRequestId(message)) {
      return null;
    }
    const rawId = message.id as string | number;
    const key = pendingKey(rawId);
    if (!this.pending.has(key) && this.pending.size >= this.maxPendingCalls) {
      const oldest = this.pending.keys().next().value;
      if (oldest !== undefined) {
        this.pending.delete(oldest);
      }
    }
    const target = extractMcpTarget(method, message.params);
    this.pending.set(key, {
      traceId: this.traceId,
      spanId: generateSpanId(),
      parentSpanId: options.parentSpanId,
      method,
      target,
      startMs: options.startMs ?? this.now(),
    });
    return String(rawId);
  }

  /** Completes a pending request from its JSON-RPC response. */
  recordResponse(
    message: McpJsonRpcMessage,
    options: { endMs?: number | undefined } = {},
  ): AgentSpan | null {
    if (!hasRequestId(message)) {
      return null;
    }
    const rawId = message.id as string | number;
    const id = String(rawId);
    const key = pendingKey(rawId);
    const pending = this.pending.get(key);
    if (!pending) {
      return null;
    }
    this.pending.delete(key);
    const startMs = pending.startMs;
    const endMs = options.endMs ?? this.now();
    if (pending.method === "initialize") {
      this.observeInitializeResponse(message);
    }
    const resultIsError =
      message.result && typeof message.result === "object"
        ? (message.result as Record<string, unknown>).isError === true
        : false;
    const rpcError = message.error;
    const failed = rpcError !== undefined || resultIsError;
    const errorType =
      rpcError !== undefined
        ? String(rpcError.code ?? "jsonrpc_error")
        : resultIsError
          ? "tool_execution_error"
          : undefined;

    return buildMcpSpan({
      traceId: pending.traceId,
      spanId: pending.spanId,
      ...(pending.parentSpanId !== undefined ? { parentSpanId: pending.parentSpanId } : {}),
      method: pending.method,
      ...pending.target,
      ...(this.protocolVersion !== undefined ? { protocolVersion: this.protocolVersion } : {}),
      ...(this.sessionId !== undefined ? { sessionId: this.sessionId } : {}),
      ...(this.serverName !== undefined ? { serverName: this.serverName } : {}),
      requestId: id,
      kind: this.kind,
      startMs,
      endMs,
      statusCode: failed ? SpanStatusCode.ERROR : SpanStatusCode.OK,
      ...(errorType !== undefined ? { errorType } : {}),
      ...(rpcError?.message !== undefined ? { errorMessage: rpcError.message } : {}),
      provenance: this.provenance,
    });
  }

  /** Records a one-way notification as a zero-duration span. */
  recordNotification(
    message: McpJsonRpcMessage,
    options: { atMs?: number | undefined; parentSpanId?: string | undefined } = {},
  ): AgentSpan | null {
    const method = message.method;
    if (typeof method !== "string" || method.length === 0) {
      return null;
    }
    const atMs = options.atMs ?? this.now();
    const target = extractMcpTarget(method, message.params);
    return buildMcpSpan({
      traceId: this.traceId,
      spanId: generateSpanId(),
      ...(options.parentSpanId !== undefined ? { parentSpanId: options.parentSpanId } : {}),
      method,
      ...target,
      ...(this.protocolVersion !== undefined ? { protocolVersion: this.protocolVersion } : {}),
      ...(this.sessionId !== undefined ? { sessionId: this.sessionId } : {}),
      ...(this.serverName !== undefined ? { serverName: this.serverName } : {}),
      kind: this.kind,
      startMs: atMs,
      endMs: atMs,
      statusCode: SpanStatusCode.OK,
      provenance: this.provenance,
    });
  }

  /** Number of requests still awaiting a response. */
  get pendingCount(): number {
    return this.pending.size;
  }
}
