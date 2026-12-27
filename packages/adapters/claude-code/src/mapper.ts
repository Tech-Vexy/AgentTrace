import {
  AGENTTRACE_ATTRS,
  ERROR_ATTRS,
  GEN_AI_ATTRS,
  MCP_ATTRS,
  SpanKind,
  SpanStatusCode,
  dateToUnixNano,
  generateSpanId,
  generateTraceId,
  type AgentSpan,
} from "@agenttrace/core";
import { applyTranscriptUsage } from "./enrichment.js";
import type { ClaudeHookInput } from "./hook-input.js";
import {
  pushPendingSpan,
  queuePendingEnrichment,
  type OpenSubagent,
  type OpenToolSpan,
  type SessionState,
  type TurnState,
} from "./session-state.js";
import type { EnrichFn } from "./transcript.js";

export const ADAPTER_NAME = "claude-code";
export const ADAPTER_SOURCE = "claude-code-hooks";

/** Adapter label; a different harness can reuse the mapper via state labels. */
function adapterName(state: SessionState): string {
  return state.adapterName ?? ADAPTER_NAME;
}

function adapterSource(state: SessionState): string {
  return state.adapterSource ?? ADAPTER_SOURCE;
}

function baseAttrs(state: SessionState): Record<string, unknown> {
  return {
    [GEN_AI_ATTRS.AGENT_NAME]: adapterName(state),
    [GEN_AI_ATTRS.CONVERSATION_ID]: state.sessionId,
    [AGENTTRACE_ATTRS.ADAPTER]: adapterName(state),
    // Claude Code always runs on Anthropic models; tell Sentry up front so
    // spans are attributed even before transcript enrichment finds a model.
    ...(adapterName(state) === ADAPTER_NAME ? { [GEN_AI_ATTRS.PROVIDER_NAME]: "anthropic" } : {}),
  };
}

function directProvenance(state: SessionState) {
  return { coverage: "direct" as const, source: adapterSource(state) };
}

function inferredProvenance(state: SessionState) {
  return { coverage: "inferred" as const, source: adapterSource(state) };
}

function newTurn(state: SessionState, startMs: number, inferred: boolean): TurnState {
  const traceId = generateTraceId();
  state.lastTraceId = traceId;
  return {
    traceId,
    spanId: generateSpanId(),
    promptKey: `prompt-${startMs}-${generateSpanId()}`,
    startMs,
    enriched: false,
    inferred,
  };
}

/** Trace id for spans emitted outside an open turn (late tool events, etc.). */
function currentTraceId(state: SessionState): string {
  if (state.turn) {
    return state.turn.traceId;
  }
  if (!state.lastTraceId) {
    state.lastTraceId = generateTraceId();
  }
  return state.lastTraceId;
}

/** Returns the innermost (most recently opened) subagent span id, or the turn root. */
function currentParentSpanId(state: SessionState): string {
  const open = Object.values(state.openSubagents);
  if (open.length > 0) {
    return open[open.length - 1]!.spanId;
  }
  return state.turn?.spanId ?? "";
}

function closeTurnSpan(
  state: SessionState,
  endMs: number,
  statusCode: number,
  enrich: EnrichFn,
): void {
  const turn = state.turn;
  if (!turn) {
    return;
  }
  state.turn = null;
  const clampedEndMs = Math.max(turn.startMs, endMs);

  const span: AgentSpan = {
    traceId: turn.traceId,
    spanId: turn.spanId,
    name: `invoke_agent ${adapterName(state)}`,
    startTimeUnixNano: dateToUnixNano(turn.startMs),
    endTimeUnixNano: dateToUnixNano(clampedEndMs),
    kind: SpanKind.INTERNAL,
    status: { code: statusCode },
    attributes: {
      ...baseAttrs(state),
      [GEN_AI_ATTRS.OPERATION_NAME]: "invoke_agent",
      [GEN_AI_ATTRS.OPERATION_TYPE]: "agent",
    },
    provenance: turn.inferred
      ? { coverage: "inferred" as const, source: adapterSource(state), confidence: 0.5 }
      : directProvenance(state),
  };
  pushPendingSpan(state, span);

  const transcriptPath = state.transcriptPath;
  if (!turn.enriched && transcriptPath) {
    const extracted = enrich(transcriptPath, turn.startMs);
    if (extracted) {
      applyTranscriptUsage(span, extracted);
    } else {
      // The transcript may lag the Stop event; hold the span for bounded
      // reconciliation on subsequent hook invocations.
      span.attributes[AGENTTRACE_ATTRS.ENRICHMENT_STATUS] = "pending_reconciliation";
      queuePendingEnrichment(state, {
        spanId: span.spanId,
        transcriptPath,
        startMs: turn.startMs,
        closedAtMs: clampedEndMs,
        attempts: 1,
      });
    }
  } else {
    span.attributes[AGENTTRACE_ATTRS.ENRICHMENT_STATUS] = "not_attempted";
  }
}

function ensureTurn(state: SessionState, nowMs: number): TurnState {
  if (!state.turn) {
    state.turn = newTurn(state, nowMs, true);
    boundPendingEnrichment(state, nowMs);
  }
  return state.turn;
}

/** Caps enrichment for earlier closed turns at the start of a new turn. */
function boundPendingEnrichment(state: SessionState, nextTurnStartMs: number): void {
  for (const item of state.pendingEnrichment) {
    if (item.untilMs === undefined) {
      item.untilMs = nextTurnStartMs;
    }
  }
}

function openToolSpan(
  state: SessionState,
  toolUseId: string,
  toolName: string,
  startMs: number,
  mcp?: OpenToolSpan["mcp"],
): void {
  ensureTurn(state, startMs);
  const parentSpanId = currentParentSpanId(state);
  const spanId = generateSpanId();
  state.openTools[toolUseId] = {
    spanId,
    parentSpanId,
    toolName,
    startMs,
    ...(mcp !== undefined ? { mcp } : {}),
  } satisfies OpenToolSpan;
}

function buildToolSpan(
  state: SessionState,
  tool: OpenToolSpan,
  endMs: number,
  failed: boolean,
  errorMessage?: string,
  dangling = false,
): AgentSpan {
  const clampedEndMs = Math.max(tool.startMs, endMs);
  const span: AgentSpan = {
    traceId: currentTraceId(state),
    spanId: tool.spanId,
    ...(tool.parentSpanId ? { parentSpanId: tool.parentSpanId } : {}),
    name: tool.mcp
      ? `${tool.mcp.method} ${tool.toolName}`
      : `execute_tool ${tool.toolName}`,
    startTimeUnixNano: dateToUnixNano(tool.startMs),
    endTimeUnixNano: dateToUnixNano(clampedEndMs),
    kind: SpanKind.CLIENT,
    status: dangling
      ? { code: SpanStatusCode.UNSET }
      : failed
        ? { code: SpanStatusCode.ERROR, ...(errorMessage ? { message: errorMessage } : {}) }
        : { code: SpanStatusCode.OK },
    attributes: {
      ...baseAttrs(state),
      [GEN_AI_ATTRS.OPERATION_NAME]: "execute_tool",
      [GEN_AI_ATTRS.OPERATION_TYPE]: "tool",
      [GEN_AI_ATTRS.TOOL_NAME]: tool.toolName,
      ...(tool.mcp
        ? {
            [MCP_ATTRS.METHOD_NAME]: tool.mcp.method,
            ...(tool.mcp.serverName !== undefined
              ? { [MCP_ATTRS.SERVER_NAME]: tool.mcp.serverName }
              : {}),
            ...(tool.mcp.resourceUri !== undefined
              ? { [MCP_ATTRS.RESOURCE_URI]: tool.mcp.resourceUri }
              : {}),
          }
        : {}),
      ...(failed ? { [ERROR_ATTRS.TYPE]: "tool_execution_error" } : {}),
      ...(failed && errorMessage ? { [ERROR_ATTRS.MESSAGE]: errorMessage } : {}),
    },
    provenance: dangling ? inferredProvenance(state) : directProvenance(state),
  };
  return span;
}

function closeToolSpan(
  state: SessionState,
  toolUseId: string,
  endMs: number,
  failed: boolean,
  errorMessage?: string,
  dangling = false,
): void {
  const tool = state.openTools[toolUseId];
  if (!tool) {
    // PostToolUse without a matching PreToolUse: emit an inferred-duration
    // span rather than fabricating a start time we never observed.
    const orphanName = failed ? "tool (unpaired failure)" : "tool (unpaired)";
    pushPendingSpan(state, {
      traceId: currentTraceId(state),
      spanId: generateSpanId(),
      name: orphanName,
      startTimeUnixNano: dateToUnixNano(endMs),
      endTimeUnixNano: dateToUnixNano(endMs),
      kind: SpanKind.CLIENT,
      status: failed ? { code: SpanStatusCode.ERROR } : { code: SpanStatusCode.OK },
      attributes: {
        ...baseAttrs(state),
        [GEN_AI_ATTRS.OPERATION_NAME]: "execute_tool",
        [GEN_AI_ATTRS.OPERATION_TYPE]: "tool",
      },
      provenance: inferredProvenance(state),
    });
    return;
  }
  delete state.openTools[toolUseId];
  pushPendingSpan(state, buildToolSpan(state, tool, endMs, failed, errorMessage, dangling));
}

function openSubagentSpan(
  state: SessionState,
  agentId: string,
  agentType: string,
  startMs: number,
): void {
  ensureTurn(state, startMs);
  state.openSubagents[agentId] = {
    spanId: generateSpanId(),
    agentType,
    startMs,
  } satisfies OpenSubagent;
}

function closeSubagentSpan(
  state: SessionState,
  agentId: string,
  endMs: number,
  dangling = false,
): void {
  const sub = state.openSubagents[agentId];
  if (!sub) {
    return;
  }
  delete state.openSubagents[agentId];
  pushPendingSpan(state, {
    traceId: currentTraceId(state),
    spanId: sub.spanId,
    ...(state.turn ? { parentSpanId: state.turn.spanId } : {}),
    name: `subagent ${sub.agentType}`,
    startTimeUnixNano: dateToUnixNano(sub.startMs),
    endTimeUnixNano: dateToUnixNano(Math.max(sub.startMs, endMs)),
    kind: SpanKind.INTERNAL,
    status: { code: dangling ? SpanStatusCode.UNSET : SpanStatusCode.OK },
    attributes: {
      ...baseAttrs(state),
      [GEN_AI_ATTRS.OPERATION_NAME]: "invoke_agent",
      [GEN_AI_ATTRS.OPERATION_TYPE]: "agent",
    },
    provenance: dangling ? inferredProvenance(state) : directProvenance(state),
  });
}

/**
 * Applies one Claude Code hook event to the session state, appending any
 * newly closed spans to `state.pendingSpans`. Pure with respect to I/O —
 * the caller persists state and flushes pending spans.
 */
export function applyHookEvent(
  state: SessionState,
  event: ClaudeHookInput,
  nowMs: number,
  enrich: EnrichFn = () => null,
): void {
  if (event.transcript_path && !state.transcriptPath) {
    state.transcriptPath = event.transcript_path;
  }
  if (event.cwd && !state.cwd) {
    state.cwd = event.cwd;
  }

  switch (event.hook_event_name) {
    case "SessionStart":
      // Context initialization only; the session itself is represented by
      // its turns, not a synthetic root span.
      break;

    case "UserPromptSubmit": {
      if (state.turn) {
        // A new prompt arrived before Stop: close the previous turn rather
        // than leaking it open forever.
        closeTurnSpan(state, nowMs, SpanStatusCode.UNSET, enrich);
      }
      const promptKey =
        typeof event.prompt_id === "string" && event.prompt_id.length > 0
          ? event.prompt_id
          : `prompt-${nowMs}-${generateSpanId()}`;
      // Earlier closed turns cannot claim transcript entries from this turn on.
      boundPendingEnrichment(state, nowMs);
      state.turn = {
        ...newTurn(state, nowMs, false),
        promptKey,
      };
      break;
    }

    case "PreToolUse": {
      const toolUseId = typeof event.tool_use_id === "string" ? event.tool_use_id : null;
      const toolName = typeof event.tool_name === "string" ? event.tool_name : "unknown";
      if (toolUseId) {
        const mcpMethod =
          typeof event.mcp_method_name === "string" && event.mcp_method_name.length > 0
            ? event.mcp_method_name
            : undefined;
        openToolSpan(
          state,
          toolUseId,
          toolName,
          nowMs,
          mcpMethod
            ? {
                method: mcpMethod,
                ...(typeof event.mcp_server_name === "string" && event.mcp_server_name.length > 0
                  ? { serverName: event.mcp_server_name }
                  : {}),
                ...(typeof event.mcp_resource_uri === "string" && event.mcp_resource_uri.length > 0
                  ? { resourceUri: event.mcp_resource_uri }
                  : {}),
              }
            : undefined,
        );
      }
      break;
    }

    case "PostToolUse":
    case "PostToolUseFailure": {
      const toolUseId = typeof event.tool_use_id === "string" ? event.tool_use_id : null;
      if (!toolUseId) {
        break;
      }
      const failed = event.hook_event_name === "PostToolUseFailure";
      const errorMessage =
        typeof event.error === "string" && event.error.length > 0
          ? event.error.slice(0, 500)
          : undefined;
      closeToolSpan(state, toolUseId, nowMs, failed, errorMessage);
      break;
    }

    case "SubagentStart": {
      const agentId = typeof event.agent_id === "string" ? event.agent_id : null;
      if (!agentId) {
        break;
      }
      const agentType = typeof event.agent_type === "string" ? event.agent_type : "agent";
      openSubagentSpan(state, agentId, agentType, nowMs);
      break;
    }

    case "SubagentStop": {
      const agentId = typeof event.agent_id === "string" ? event.agent_id : null;
      if (agentId) {
        closeSubagentSpan(state, agentId, nowMs);
      }
      break;
    }

    case "Stop":
      closeTurnSpan(state, nowMs, SpanStatusCode.OK, enrich);
      break;

    case "StopFailure":
      closeTurnSpan(state, nowMs, SpanStatusCode.ERROR, enrich);
      break;

    case "SessionEnd": {
      // Close anything still open so no span is silently lost, but mark the
      // unobserved completions as UNSET/inferred instead of pretending OK.
      for (const toolUseId of Object.keys(state.openTools)) {
        closeToolSpan(state, toolUseId, nowMs, false, undefined, true);
      }
      for (const agentId of Object.keys(state.openSubagents)) {
        closeSubagentSpan(state, agentId, nowMs, true);
      }
      closeTurnSpan(state, nowMs, SpanStatusCode.UNSET, enrich);
      break;
    }

    default:
      break;
  }
}
