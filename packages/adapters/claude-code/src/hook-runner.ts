import os from "node:os";
import path from "node:path";
import {
  DEFAULT_ADAPTER_NAME,
  acquireSessionLock,
  deleteSessionState,
  loadSessionState,
  saveSessionState,
  type SessionState,
} from "./session-state.js";
import { applyHookEvent } from "./mapper.js";
import { extractTurnUsage, type EnrichFn } from "./transcript.js";
import {
  heldEnrichmentSpanIds,
  reconcileTurnEnrichment,
} from "./enrichment.js";
import { flushPendingSpans, resolveDaemonEndpoint, type DaemonEndpoint } from "./emit.js";
import { parseHookInput, type ClaudeHookInput } from "./hook-input.js";

export interface HookRunnerDeps {
  /** Directory for per-session state files. */
  stateDir: string;
  /** Daemon endpoint override; resolved from env/discovery when omitted. */
  endpoint?: DaemonEndpoint | null | undefined;
  env?: NodeJS.ProcessEnv | undefined;
  now?: (() => number) | undefined;
  /** Transcript usage extractor override (tests). Defaults to extractTurnUsage. */
  enrich?: EnrichFn | undefined;
  /** Reconciliation window/attempt overrides (tests). */
  enrichmentWindowMs?: number | undefined;
  enrichmentMaxAttempts?: number | undefined;
  /**
   * Adapter identity override, used by harness adapters that translate their
   * own hook payloads into Claude-style events (e.g. Cursor).
   */
  adapter?: { name: string; source: string } | undefined;
}

export interface HookRunResult {
  handled: boolean;
  eventName: string | null;
  pendingSpans: number;
  flushed: boolean;
  stateDeleted: boolean;
}

function defaultStateDir(env: NodeJS.ProcessEnv): string {
  return (
    env.AGENTTRACE_STATE_DIR ?? path.join(env.HOME ?? os.homedir(), ".agenttrace")
  );
}

/**
 * Processes one hook payload end-to-end: parse → load session state → apply
 * event → persist state → flush pending spans to the daemon. Designed to be
 * fast and fail-open: every error path resolves normally so the coding agent
 * is never blocked or broken by telemetry.
 */
export async function runHookPayload(
  raw: string,
  deps: HookRunnerDeps,
): Promise<HookRunResult> {
  const noop: HookRunResult = {
    handled: false,
    eventName: null,
    pendingSpans: 0,
    flushed: false,
    stateDeleted: false,
  };

  const event = parseHookInput(raw);
  if (!event || typeof event.session_id !== "string" || event.session_id.length === 0) {
    return noop;
  }

  const now = deps.now ?? Date.now;
  const stateDir = deps.stateDir || defaultStateDir(deps.env ?? process.env);
  const adapterName = deps.adapter?.name ?? DEFAULT_ADAPTER_NAME;
  // Serialize the read-modify-write cycle across concurrent hook processes.
  // Failing to acquire the lock (timeout or error) fails open: the hook still
  // processes the event instead of blocking the coding agent.
  const releaseLock = await acquireSessionLock(stateDir, event.session_id, adapterName);
  try {
    const state: SessionState = loadSessionState(stateDir, event.session_id, adapterName);
    if (deps.adapter) {
      state.adapterName = deps.adapter.name;
      state.adapterSource = deps.adapter.source;
    }

    const isSessionEnd = event.hook_event_name === "SessionEnd";
    const enrich: EnrichFn =
      deps.enrich ??
      ((transcriptPath, sinceMs, untilMs) =>
        extractTurnUsage(transcriptPath, sinceMs, undefined, untilMs));

    applyHookEvent(state, event, now(), enrich);

    // Retry transcript usage enrichment for previously closed turns. On
    // SessionEnd every pending item is expired so nothing is held back — this
    // is the last hook invocation the session will see.
    reconcileTurnEnrichment(state, now(), enrich, {
      expireAll: isSessionEnd,
      ...(deps.enrichmentWindowMs !== undefined
        ? { windowMs: deps.enrichmentWindowMs }
        : {}),
      ...(deps.enrichmentMaxAttempts !== undefined
        ? { maxAttempts: deps.enrichmentMaxAttempts }
        : {}),
    });

    const endpoint =
      deps.endpoint !== undefined
        ? deps.endpoint
        : resolveDaemonEndpoint(deps.env ?? process.env);

    // Spans still awaiting enrichment stay in the outbox; everything else is
    // delivered now so a healthy daemon never waits on the reconciliation
    // window.
    const heldIds = heldEnrichmentSpanIds(state);
    const deliverable = state.pendingSpans.filter((sp) => !heldIds.has(sp.spanId));

    let flushed = false;
    if (endpoint && deliverable.length > 0) {
      flushed = await flushPendingSpans(endpoint, deliverable);
      if (flushed) {
        state.pendingSpans = state.pendingSpans.filter((sp) => heldIds.has(sp.spanId));
      }
    }

    const allDelivered = state.pendingSpans.length === 0;
    let stateDeleted = false;
    if (isSessionEnd && allDelivered) {
      deleteSessionState(stateDir, state.sessionId, adapterName);
      stateDeleted = true;
    } else {
      saveSessionState(stateDir, state, adapterName);
    }

    return {
      handled: true,
      eventName: event.hook_event_name ?? null,
      pendingSpans: state.pendingSpans.length,
      flushed,
      stateDeleted,
    };
  } finally {
    releaseLock?.();
  }
}

export type { ClaudeHookInput };
export { loadSessionState, saveSessionState, sessionStatePath } from "./session-state.js";
export { applyHookEvent, ADAPTER_NAME, ADAPTER_SOURCE } from "./mapper.js";
export { extractTurnUsage } from "./transcript.js";
export {
  ENRICHMENT_WINDOW_MS,
  MAX_ENRICHMENT_ATTEMPTS,
  applyTranscriptUsage,
  heldEnrichmentSpanIds,
  reconcileTurnEnrichment,
} from "./enrichment.js";
export { resolveDaemonEndpoint, flushPendingSpans } from "./emit.js";
export { parseHookInput } from "./hook-input.js";
