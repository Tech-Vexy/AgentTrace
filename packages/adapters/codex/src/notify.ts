import {
  AGENTTRACE_ATTRS,
  GEN_AI_ATTRS,
  SpanKind,
  SpanStatusCode,
  dateToUnixNano,
  generateSpanId,
  generateTraceId,
  type AgentSpan,
} from "@agenttrace/core";

/**
 * OpenAI Codex CLI `notify` payload. Codex runs the configured `notify`
 * command after each finished turn and appends this JSON as the final argv
 * argument. Keys are kebab-case. Content fields (`input-messages`,
 * `last-assistant-message`) are parsed but NEVER persisted or exported.
 */
export interface CodexNotifyPayload {
  type?: string | undefined;
  "thread-id"?: string | undefined;
  "turn-id"?: string | undefined;
  cwd?: string | undefined;
  client?: string | undefined;
  "input-messages"?: unknown;
  "last-assistant-message"?: unknown;
}

export const CODEX_ADAPTER_NAME = "codex";
export const CODEX_ADAPTER_SOURCE = "codex-notify";

export function parseCodexNotify(raw: string): CodexNotifyPayload | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    return parsed as CodexNotifyPayload;
  } catch {
    return null;
  }
}

export interface CodexNotifySpanOptions {
  /** Completion time (ms). Codex reports no start time. */
  atMs?: number | undefined;
  traceId?: string | undefined;
  spanId?: string | undefined;
}

/**
 * Builds the turn span from a Codex notification. Only the completion moment
 * is observed, so the span has zero duration and `inferred` coverage rather
 * than a fabricated start time.
 */
export function codexNotifyToSpan(
  payload: CodexNotifyPayload,
  options: CodexNotifySpanOptions = {},
): AgentSpan | null {
  const threadId = payload["thread-id"];
  if (typeof threadId !== "string" || threadId.length === 0) {
    return null;
  }
  // Codex currently emits only `agent-turn-complete`.
  if (payload.type !== undefined && payload.type !== "agent-turn-complete") {
    return null;
  }
  const atMs = options.atMs ?? Date.now();
  const spanId = options.spanId ?? generateSpanId();

  return {
    traceId: options.traceId ?? generateTraceId(),
    spanId,
    name: "invoke_agent codex",
    startTimeUnixNano: dateToUnixNano(atMs),
    endTimeUnixNano: dateToUnixNano(atMs),
    kind: SpanKind.INTERNAL,
    status: { code: SpanStatusCode.OK },
    attributes: {
      [GEN_AI_ATTRS.AGENT_NAME]: CODEX_ADAPTER_NAME,
      [GEN_AI_ATTRS.CONVERSATION_ID]: threadId,
      [GEN_AI_ATTRS.OPERATION_NAME]: "invoke_agent",
      [GEN_AI_ATTRS.OPERATION_TYPE]: "agent",
      [AGENTTRACE_ATTRS.ADAPTER]: CODEX_ADAPTER_NAME,
    },
    // Only the completion event is observed; timing is inferred.
    provenance: { coverage: "inferred", source: CODEX_ADAPTER_SOURCE, confidence: 0.5 },
  };
}
