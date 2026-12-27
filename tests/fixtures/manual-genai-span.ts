import {
  AGENTTRACE_ATTRS,
  ERROR_ATTRS,
  GEN_AI_ATTRS,
  SpanKind,
  SpanStatusCode,
  dateToUnixNano,
  generateSpanId,
  generateTraceId,
  normalizeTokenUsage,
  type AgentSpan,
} from "@agenttrace/core";

export interface ManualTraceFixture {
  traceId: string;
  conversationId: string;
  rootSpan: AgentSpan;
  toolSpan: AgentSpan;
}

/**
 * Generates a realistic GenAI turn trace containing BOTH allowed metadata
 * and intentionally injected sensitive fields so tests can verify the
 * privacy boundary strips prohibited data before export.
 */
export function buildManualGenAiTraceWithSensitiveFields(): ManualTraceFixture {
  const traceId = generateTraceId();
  const rootSpanId = generateSpanId();
  const toolSpanId = generateSpanId();
  const conversationId = "conv_manual_t6_001";

  const baseMs = Date.UTC(2026, 11, 19, 12, 0, 0);
  const usage = normalizeTokenUsage({
    inputTokens: 1200,
    outputTokens: 350,
    cacheReadInputTokens: 400, // subset of inputTokens
    cacheCreationInputTokens: 100, // subset of inputTokens
    reasoningOutputTokens: 120, // subset of outputTokens
  });

  const rootSpan: AgentSpan = {
    traceId,
    spanId: rootSpanId,
    name: "invoke_agent claude-code",
    startTimeUnixNano: dateToUnixNano(baseMs),
    endTimeUnixNano: dateToUnixNano(baseMs + 2500),
    kind: SpanKind.INTERNAL,
    status: { code: SpanStatusCode.OK },
    attributes: {
      [GEN_AI_ATTRS.PROVIDER_NAME]: "anthropic",
      [GEN_AI_ATTRS.AGENT_NAME]: "claude-code",
      [GEN_AI_ATTRS.OPERATION_NAME]: "invoke_agent",
      [GEN_AI_ATTRS.OPERATION_TYPE]: "agent",
      [GEN_AI_ATTRS.CONVERSATION_ID]: conversationId,
      [GEN_AI_ATTRS.REQUEST_MODEL]: "claude-sonnet-4-5",
      [GEN_AI_ATTRS.RESPONSE_MODEL]: "claude-sonnet-4-5",
      ...usage.attributes,
      [AGENTTRACE_ATTRS.ADAPTER]: "manual-t6",
      // Sensitive / prohibited fields that MUST be removed by privacy filter:
      "gen_ai.input.messages": [{ role: "user", content: "SUPER SECRET PROMPT" }],
      "gen_ai.output.messages": [{ role: "assistant", content: "SECRET RESPONSE" }],
      prompt: "do not export this prompt",
      last_assistant_message: "do not export assistant message",
      transcript: "raw transcript line",
      "custom.unapproved.tag": "should-be-dropped-by-allowlist",
    },
    provenance: {
      coverage: "direct",
      source: "manual-t6",
    },
  };

  const toolSpan: AgentSpan = {
    traceId,
    spanId: toolSpanId,
    parentSpanId: rootSpanId,
    name: "execute_tool Bash",
    startTimeUnixNano: dateToUnixNano(baseMs + 200),
    endTimeUnixNano: dateToUnixNano(baseMs + 900),
    kind: SpanKind.CLIENT,
    status: {
      code: SpanStatusCode.ERROR,
      message: "Failed reading /home/alice/.env with Bearer sk-ant-secret1234567890abcdef",
    },
    attributes: {
      [GEN_AI_ATTRS.PROVIDER_NAME]: "anthropic",
      [GEN_AI_ATTRS.AGENT_NAME]: "claude-code",
      [GEN_AI_ATTRS.OPERATION_NAME]: "execute_tool",
      [GEN_AI_ATTRS.OPERATION_TYPE]: "tool",
      [GEN_AI_ATTRS.CONVERSATION_ID]: conversationId,
      [GEN_AI_ATTRS.TOOL_NAME]: "Bash",
      [ERROR_ATTRS.TYPE]: "tool_execution_error",
      [ERROR_ATTRS.MESSAGE]:
        "Permission denied at /home/alice/project/secret.txt using sentry_key=abc123def456",
      [AGENTTRACE_ATTRS.ADAPTER]: "manual-t6",
      // Sensitive tool payload fields that MUST be removed:
      "gen_ai.tool.call.arguments": { command: "cat ~/.ssh/id_rsa" },
      "gen_ai.tool.call.result": "-----BEGIN PRIVATE KEY-----",
      tool_input: "secret input",
      tool_output: "secret output",
    },
    provenance: {
      coverage: "direct",
      source: "manual-t6",
    },
  };

  return { traceId, conversationId, rootSpan, toolSpan };
}
