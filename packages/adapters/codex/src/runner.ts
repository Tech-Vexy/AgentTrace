import { parseCodexNotify, codexNotifyToSpan, type CodexNotifyPayload } from "./notify.js";
import { flushSpans, resolveDaemonEndpoint, type DaemonEndpoint } from "./emit.js";

export interface CodexNotifyDeps {
  endpoint?: DaemonEndpoint | null | undefined;
  env?: NodeJS.ProcessEnv | undefined;
  now?: (() => number) | undefined;
}

export interface CodexNotifyResult {
  handled: boolean;
  spanBuilt: boolean;
  flushed: boolean;
}

/**
 * Processes one Codex `notify` payload: parse → build one turn span → send it
 * to the local daemon. Fail-open: all errors resolve normally so the agent is
 * never blocked.
 */
export async function runCodexNotify(
  raw: string,
  deps: CodexNotifyDeps = {},
): Promise<CodexNotifyResult> {
  const noop: CodexNotifyResult = { handled: false, spanBuilt: false, flushed: false };
  const payload: CodexNotifyPayload | null = parseCodexNotify(raw);
  if (!payload) {
    return noop;
  }
  const now = deps.now ?? Date.now;
  const span = codexNotifyToSpan(payload, { atMs: now() });
  if (!span) {
    return { ...noop, handled: true };
  }

  const endpoint =
    deps.endpoint !== undefined
      ? deps.endpoint
      : resolveDaemonEndpoint(deps.env ?? process.env);
  let flushed = false;
  if (endpoint) {
    flushed = await flushSpans(endpoint, [span]);
  }
  return { handled: true, spanBuilt: true, flushed };
}
