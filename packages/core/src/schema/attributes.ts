export const NORMALIZATION_VERSION = "0.1.0";

/**
 * OpenTelemetry GenAI semantic convention attributes used by AgentTrace.
 * Note: `gen_ai.operation.name` and `gen_ai.operation.type` represent distinct dimensions.
 */
export const GEN_AI_ATTRS = {
  PROVIDER_NAME: "gen_ai.provider.name",
  AGENT_NAME: "gen_ai.agent.name",
  OPERATION_NAME: "gen_ai.operation.name",
  OPERATION_TYPE: "gen_ai.operation.type",
  CONVERSATION_ID: "gen_ai.conversation.id",
  REQUEST_MODEL: "gen_ai.request.model",
  RESPONSE_MODEL: "gen_ai.response.model",
  USAGE_INPUT_TOKENS: "gen_ai.usage.input_tokens",
  USAGE_OUTPUT_TOKENS: "gen_ai.usage.output_tokens",
  USAGE_TOTAL_TOKENS: "gen_ai.usage.total_tokens",
  USAGE_CACHE_READ_INPUT_TOKENS: "gen_ai.usage.cache_read.input_tokens",
  USAGE_CACHE_CREATION_INPUT_TOKENS: "gen_ai.usage.cache_creation.input_tokens",
  USAGE_REASONING_OUTPUT_TOKENS: "gen_ai.usage.reasoning.output_tokens",
  TOOL_NAME: "gen_ai.tool.name",
  PROMPT_NAME: "gen_ai.prompt.name",
} as const;

/**
 * Model Context Protocol attributes (OpenTelemetry GenAI MCP conventions).
 * `mcp.server.name` is an AgentTrace addition: the conventions describe the
 * transport, not the logical server the client configured.
 */
export const MCP_ATTRS = {
  METHOD_NAME: "mcp.method.name",
  PROTOCOL_VERSION: "mcp.protocol.version",
  RESOURCE_URI: "mcp.resource.uri",
  SESSION_ID: "mcp.session.id",
  SERVER_NAME: "mcp.server.name",
} as const;

export const JSONRPC_ATTRS = {
  REQUEST_ID: "jsonrpc.request.id",
} as const;

export const SENTRY_ATTRS = {
  OP: "sentry.op",
} as const;

export const ERROR_ATTRS = {
  TYPE: "error.type",
  MESSAGE: "error.message",
} as const;

/**
 * Infers `gen_ai.provider.name` from a model identifier when the adapter did
 * not report a provider. Sentry's AI agent views use the provider to group
 * and price model calls, so a conservative, deterministic guess is better
 * than leaving it absent. Returns undefined for unknown model families.
 */
export function inferGenAiProvider(model: unknown): string | undefined {
  if (typeof model !== "string") {
    return undefined;
  }
  const normalized = model.trim().toLowerCase();
  if (normalized.length === 0) {
    return undefined;
  }
  if (normalized.startsWith("claude")) {
    return "anthropic";
  }
  if (/^(gpt|chatgpt|codex)/.test(normalized) || /^o[1-9](?:$|[-.])/.test(normalized)) {
    return "openai";
  }
  if (normalized.startsWith("gemini")) {
    return "google";
  }
  if (/^(mistral|mixtral|codestral)/.test(normalized)) {
    return "mistral";
  }
  if (normalized.startsWith("deepseek")) {
    return "deepseek";
  }
  if (normalized.startsWith("llama")) {
    return "meta";
  }
  return undefined;
}

export const AGENTTRACE_ATTRS = {
  COVERAGE: "agenttrace.coverage",
  SOURCE: "agenttrace.source",
  ADAPTER: "agenttrace.adapter",
  ENRICHMENT_STATUS: "agenttrace.enrichment_status",
  NORMALIZATION_VERSION: "agenttrace.normalization_version",
} as const;

export interface TokenUsageInput {
  inputTokens?: number | undefined;
  outputTokens?: number | undefined;
  cacheReadInputTokens?: number | undefined;
  cacheCreationInputTokens?: number | undefined;
  reasoningOutputTokens?: number | undefined;
}

export interface NormalizedTokenUsage {
  attributes: Record<string, number>;
  warnings: string[];
}

function isValidTokenCount(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && Number.isFinite(value);
}

/**
 * Normalizes token usage according to AgentTrace accounting rules:
 * - Cached input tokens are a subset of input tokens (never added twice).
 * - Reasoning output tokens are a subset of output tokens (never added twice).
 * - Unavailable counts are omitted rather than fabricated as zero.
 * - `gen_ai.usage.total_tokens` is emitted only when both input and output counts are valid.
 */
export function normalizeTokenUsage(usage: TokenUsageInput): NormalizedTokenUsage {
  const attributes: Record<string, number> = {};
  const warnings: string[] = [];

  if (isValidTokenCount(usage.inputTokens)) {
    attributes[GEN_AI_ATTRS.USAGE_INPUT_TOKENS] = usage.inputTokens;
  } else if (usage.inputTokens !== undefined) {
    warnings.push("Ignored invalid inputTokens count");
  }

  if (isValidTokenCount(usage.outputTokens)) {
    attributes[GEN_AI_ATTRS.USAGE_OUTPUT_TOKENS] = usage.outputTokens;
  } else if (usage.outputTokens !== undefined) {
    warnings.push("Ignored invalid outputTokens count");
  }

  if (isValidTokenCount(usage.cacheReadInputTokens)) {
    attributes[GEN_AI_ATTRS.USAGE_CACHE_READ_INPUT_TOKENS] = usage.cacheReadInputTokens;
    if (
      isValidTokenCount(usage.inputTokens) &&
      usage.cacheReadInputTokens > usage.inputTokens
    ) {
      warnings.push(
        `cacheReadInputTokens (${usage.cacheReadInputTokens}) exceeds inputTokens (${usage.inputTokens})`,
      );
    }
  } else if (usage.cacheReadInputTokens !== undefined) {
    warnings.push("Ignored invalid cacheReadInputTokens count");
  }

  if (isValidTokenCount(usage.cacheCreationInputTokens)) {
    attributes[GEN_AI_ATTRS.USAGE_CACHE_CREATION_INPUT_TOKENS] = usage.cacheCreationInputTokens;
    if (
      isValidTokenCount(usage.inputTokens) &&
      usage.cacheCreationInputTokens > usage.inputTokens
    ) {
      warnings.push(
        `cacheCreationInputTokens (${usage.cacheCreationInputTokens}) exceeds inputTokens (${usage.inputTokens})`,
      );
    }
  } else if (usage.cacheCreationInputTokens !== undefined) {
    warnings.push("Ignored invalid cacheCreationInputTokens count");
  }

  if (isValidTokenCount(usage.reasoningOutputTokens)) {
    attributes[GEN_AI_ATTRS.USAGE_REASONING_OUTPUT_TOKENS] = usage.reasoningOutputTokens;
    if (
      isValidTokenCount(usage.outputTokens) &&
      usage.reasoningOutputTokens > usage.outputTokens
    ) {
      warnings.push(
        `reasoningOutputTokens (${usage.reasoningOutputTokens}) exceeds outputTokens (${usage.outputTokens})`,
      );
    }
  } else if (usage.reasoningOutputTokens !== undefined) {
    warnings.push("Ignored invalid reasoningOutputTokens count");
  }

  if (isValidTokenCount(usage.inputTokens) && isValidTokenCount(usage.outputTokens)) {
    attributes[GEN_AI_ATTRS.USAGE_TOTAL_TOKENS] = usage.inputTokens + usage.outputTokens;
  }

  return { attributes, warnings };
}
