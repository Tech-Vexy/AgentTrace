/**
 * Claude Code lifecycle hook payloads (stdin JSON). Fields are optional
 * because hook_event_name determines which are actually populated, and Claude
 * Code versions differ. Content-bearing fields (`prompt`, `tool_input`,
 * `tool_response`) are accepted for forward compatibility but MUST NEVER be
 * persisted or exported — only identifiers, names, and timings are used.
 */
export interface ClaudeHookInput {
  session_id?: string | undefined;
  transcript_path?: string | undefined;
  cwd?: string | undefined;
  hook_event_name?: string | undefined;
  prompt_id?: string | undefined;
  tool_name?: string | undefined;
  tool_use_id?: string | undefined;
  tool_input?: unknown;
  tool_response?: unknown;
  agent_id?: string | undefined;
  agent_type?: string | undefined;
  /** Set when the tool call is an MCP request (Cursor before/afterMCPExecution). */
  mcp_method_name?: string | undefined;
  mcp_server_name?: string | undefined;
  mcp_resource_uri?: string | undefined;
  prompt?: string | undefined;
  stop_hook_active?: boolean | undefined;
  error?: unknown;
  reason?: string | undefined;
  timestamp?: string | undefined;
  source?: string | undefined;
}

export function parseHookInput(raw: string): ClaudeHookInput | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    return parsed as ClaudeHookInput;
  } catch {
    return null;
  }
}
