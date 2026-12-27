import type { ClaudeHookInput } from "@agenttrace/adapter-claude-code";

/**
 * Cursor agent hook payloads (delivered on stdin as JSON). Content-bearing
 * fields (`prompt`, `tool_input`, `result_json`) are accepted for forward
 * compatibility but are NEVER persisted or exported.
 */
export interface CursorHookInput {
  session_id?: string | undefined;
  conversation_id?: string | undefined;
  generation_id?: string | undefined;
  hook_event_name?: string | undefined;
  tool_name?: string | undefined;
  tool_use_id?: string | undefined;
  tool_input?: unknown;
  mcp_server_name?: string | undefined;
  result_json?: unknown;
  duration?: number | undefined;
  transcript_path?: string | undefined;
  cwd?: string | undefined;
  workspace_roots?: string[] | undefined;
  prompt?: string | undefined;
  error?: unknown;
  model?: string | undefined;
}

export function parseCursorHookInput(raw: string): CursorHookInput | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    return parsed as CursorHookInput;
  } catch {
    return null;
  }
}

/**
 * Cursor event name → equivalent lifecycle event understood by the shared
 * Claude-style mapper. `beforeMCPExecution`/`afterMCPExecution` are handled by
 * mapping them to tool start/end (see `CURSOR_MCP_HOOK_EVENTS`).
 */
const EVENT_MAP: Record<string, string> = {
  sessionStart: "SessionStart",
  sessionEnd: "SessionEnd",
  beforeSubmitPrompt: "UserPromptSubmit",
  preToolUse: "PreToolUse",
  postToolUse: "PostToolUse",
  postToolUseFailure: "PostToolUseFailure",
  subagentStart: "SubagentStart",
  subagentStop: "SubagentStop",
  beforeMCPExecution: "PreToolUse",
  afterMCPExecution: "PostToolUse",
  stop: "Stop",
};

function str(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/** Stable synthetic id so a before/after MCP pair matches without tool_use_id. */
function mcpToolUseId(input: CursorHookInput): string | undefined {
  const server = str(input.mcp_server_name);
  const tool = str(input.tool_name);
  if (!server && !tool) {
    return undefined;
  }
  return `mcp:${server ?? "mcp"}:${tool ?? "tool"}`;
}

/**
 * Translates one Cursor hook payload into the shared lifecycle event. Returns
 * null for events the adapter does not track or payloads without a session id.
 */
export function translateCursorHook(input: CursorHookInput): ClaudeHookInput | null {
  const eventName = str(input.hook_event_name);
  if (!eventName) {
    return null;
  }
  const mapped = EVENT_MAP[eventName];
  if (!mapped) {
    return null;
  }
  const sessionId = str(input.session_id) ?? str(input.conversation_id);
  if (!sessionId) {
    return null;
  }

  const out: ClaudeHookInput = {
    session_id: sessionId,
    hook_event_name: mapped,
  };
  const transcriptPath = str(input.transcript_path);
  if (transcriptPath) {
    out.transcript_path = transcriptPath;
  }
  const cwd = str(input.cwd) ?? str(input.workspace_roots?.[0]);
  if (cwd) {
    out.cwd = cwd;
  }
  if (str(input.prompt)) {
    // Forwarded only; the mapper never exports prompt content.
    out.prompt = input.prompt;
  }

  if (eventName === "subagentStart" || eventName === "subagentStop") {
    const toolName = str(input.tool_name);
    const agentId =
      str(input.tool_use_id) ??
      str(input.generation_id) ??
      (toolName ? `subagent:${toolName}` : undefined);
    if (agentId) {
      out.agent_id = agentId;
    }
    const agentType = toolName;
    if (agentType) {
      out.agent_type = agentType;
    }
    return out;
  }

  const toolName = str(input.tool_name);
  if (toolName) {
    out.tool_name = toolName;
  }
  const isMcp = eventName === "beforeMCPExecution" || eventName === "afterMCPExecution";
  const explicitToolId = str(input.tool_use_id);
  const toolUseId = explicitToolId ?? (isMcp ? mcpToolUseId(input) : undefined);
  if (toolUseId) {
    out.tool_use_id = toolUseId;
  }
  if (input.tool_input !== undefined) {
    out.tool_input = input.tool_input;
  }
  if (input.error !== undefined) {
    out.error = input.error;
  }
  if (isMcp || str(input.mcp_server_name)) {
    out.mcp_method_name = "tools/call";
    const serverName = str(input.mcp_server_name);
    if (serverName) {
      out.mcp_server_name = serverName;
    }
  }
  return out;
}
