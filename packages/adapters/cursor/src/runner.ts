import {
  runHookPayload,
  type HookRunResult,
  type HookRunnerDeps,
} from "@agenttrace/adapter-claude-code";
import { parseCursorHookInput, translateCursorHook } from "./payload.js";

export const CURSOR_ADAPTER_NAME = "cursor";
export const CURSOR_ADAPTER_SOURCE = "cursor-hooks";

/**
 * Processes one Cursor hook payload: parse → translate to the shared lifecycle
 * event → run the same stateful pipeline as the Claude adapter (turn/tool/
 * subagent spans, transcript enrichment, fail-open flush) with the adapter
 * labelled as Cursor.
 */
export async function runCursorHookPayload(
  raw: string,
  deps: HookRunnerDeps,
): Promise<HookRunResult> {
  const input = parseCursorHookInput(raw);
  if (!input) {
    return { handled: false, eventName: null, pendingSpans: 0, flushed: false, stateDeleted: false };
  }
  const translated = translateCursorHook(input);
  if (!translated) {
    return { handled: false, eventName: null, pendingSpans: 0, flushed: false, stateDeleted: false };
  }
  return runHookPayload(JSON.stringify(translated), {
    ...deps,
    adapter: { name: CURSOR_ADAPTER_NAME, source: CURSOR_ADAPTER_SOURCE },
  });
}
