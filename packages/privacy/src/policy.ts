import {
  AGENTTRACE_ATTRS,
  ERROR_ATTRS,
  GEN_AI_ATTRS,
  JSONRPC_ATTRS,
  MCP_ATTRS,
  SENTRY_ATTRS,
} from "@agenttrace/core";

export type FieldClassification = "allowed" | "sanitized" | "denied" | "unapproved";

export interface PrivacyPolicy {
  readonly version: string;
  readonly allowedAttributes: ReadonlySet<string>;
  readonly sanitizedAttributes: ReadonlySet<string>;
  readonly deniedAttributes: ReadonlySet<string>;
  readonly deniedPrefixes: readonly string[];
  readonly maxErrorMessageLength: number;
  readonly maxAttributeStringLength: number;
  readonly maxSpanNameLength: number;
}

/**
 * Default privacy-first policy (Section 5.1):
 * - Prompts, assistant messages, tool arguments, tool outputs, file contents: excluded.
 * - Model identity, agent identity, tool name, timing, token usage, session ID: allowed.
 * - Error category: allowed. Error message: sanitized before export.
 * - Unknown attributes: dropped by default (strict allowlist).
 */
export const DEFAULT_PRIVACY_POLICY: PrivacyPolicy = {
  version: "1.0.0",
  allowedAttributes: new Set<string>([
    GEN_AI_ATTRS.PROVIDER_NAME,
    GEN_AI_ATTRS.AGENT_NAME,
    GEN_AI_ATTRS.OPERATION_NAME,
    GEN_AI_ATTRS.OPERATION_TYPE,
    GEN_AI_ATTRS.CONVERSATION_ID,
    GEN_AI_ATTRS.REQUEST_MODEL,
    GEN_AI_ATTRS.RESPONSE_MODEL,
    GEN_AI_ATTRS.USAGE_INPUT_TOKENS,
    GEN_AI_ATTRS.USAGE_OUTPUT_TOKENS,
    GEN_AI_ATTRS.USAGE_TOTAL_TOKENS,
    GEN_AI_ATTRS.USAGE_CACHE_READ_INPUT_TOKENS,
    GEN_AI_ATTRS.USAGE_CACHE_CREATION_INPUT_TOKENS,
    GEN_AI_ATTRS.USAGE_REASONING_OUTPUT_TOKENS,
    GEN_AI_ATTRS.TOOL_NAME,
    GEN_AI_ATTRS.PROMPT_NAME,
    MCP_ATTRS.METHOD_NAME,
    MCP_ATTRS.PROTOCOL_VERSION,
    MCP_ATTRS.SESSION_ID,
    MCP_ATTRS.SERVER_NAME,
    JSONRPC_ATTRS.REQUEST_ID,
    SENTRY_ATTRS.OP,
    ERROR_ATTRS.TYPE,
    AGENTTRACE_ATTRS.COVERAGE,
    AGENTTRACE_ATTRS.SOURCE,
    AGENTTRACE_ATTRS.ADAPTER,
    AGENTTRACE_ATTRS.ENRICHMENT_STATUS,
    AGENTTRACE_ATTRS.NORMALIZATION_VERSION,
  ]),
  // MCP resource URIs can name local files; they are scrubbed like error
  // messages (secrets removed, home paths normalized, length bounded).
  sanitizedAttributes: new Set<string>([ERROR_ATTRS.MESSAGE, MCP_ATTRS.RESOURCE_URI]),
  deniedAttributes: new Set<string>([
    "gen_ai.input.messages",
    "gen_ai.output.messages",
    "gen_ai.system_instructions",
    "gen_ai.prompt",
    "gen_ai.completion",
    "gen_ai.tool.call.arguments",
    "gen_ai.tool.call.result",
    "prompt",
    "user_prompt",
    "assistant_message",
    "last_assistant_message",
    "tool_input",
    "tool_output",
    "tool_response",
    "tool_arguments",
    "tool_result",
    "transcript",
    "transcript_path",
    "file_content",
    "file_contents",
    "content",
    "body",
    "input",
    "output",
    "messages",
  ]),
  deniedPrefixes: [
    "gen_ai.prompt.",
    "gen_ai.completion.",
    "gen_ai.input.",
    "gen_ai.output.",
    "gen_ai.tool.call.arguments",
    "gen_ai.tool.call.result",
    "prompt.",
    "assistant.",
    "tool.input",
    "tool.output",
    "tool.arguments",
    "tool.result",
    "transcript.",
    "file.content",
  ],
  maxErrorMessageLength: 240,
  maxAttributeStringLength: 256,
  maxSpanNameLength: 120,
};

export function classifyAttribute(
  key: string,
  policy: PrivacyPolicy = DEFAULT_PRIVACY_POLICY,
): FieldClassification {
  const lower = key.toLowerCase();

  if (
    policy.deniedAttributes.has(lower) ||
    policy.deniedPrefixes.some((prefix) => lower.startsWith(prefix))
  ) {
    return "denied";
  }

  if (policy.sanitizedAttributes.has(key)) {
    return "sanitized";
  }

  if (policy.allowedAttributes.has(key)) {
    return "allowed";
  }

  return "unapproved";
}
