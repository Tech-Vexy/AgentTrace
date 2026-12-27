import { createHash } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, statSync, unlinkSync, writeSync } from "node:fs";
import path from "node:path";
import { AGENTTRACE_ATTRS, writeFileAtomic, type AgentSpan } from "@agenttrace/core";

export const DEFAULT_ADAPTER_NAME = "claude-code";

export interface TurnState {
  traceId: string;
  spanId: string;
  /** Internal correlation key only; never exported. */
  promptKey: string;
  startMs: number;
  /** Whether transcript enrichment has already been applied to this turn. */
  enriched: boolean;
  /** Set when the turn root was synthesized rather than observed. */
  inferred: boolean;
}

export interface OpenToolSpan {
  spanId: string;
  parentSpanId: string;
  toolName: string;
  startMs: number;
  /** Set when the tool call is an MCP (Model Context Protocol) request. */
  mcp?: {
    method: string;
    serverName?: string | undefined;
    resourceUri?: string | undefined;
  };
}

export interface OpenSubagent {
  spanId: string;
  agentType: string;
  startMs: number;
}

/**
 * A closed turn span whose transcript usage enrichment is being retried
 * within a bounded window. The span stays in `pendingSpans` (held back from
 * flushing) until enrichment succeeds or the window/attempt budget expires.
 */
export interface PendingEnrichment {
  /** spanId of the closed turn root span inside `pendingSpans`. */
  spanId: string;
  transcriptPath: string;
  /** Turn start; transcript entries at/after this are summed. */
  startMs: number;
  /** When the turn closed; the reconciliation window runs from here. */
  closedAtMs: number;
  /** Upper bound for transcript entries: next turn's start, when known. */
  untilMs?: number | undefined;
  attempts: number;
}

export interface SessionState {
  sessionId: string;
  /** Adapter label for spans; defaults to `claude-code` when unset. */
  adapterName?: string;
  /** Provenance source label; defaults to the Claude hook source when unset. */
  adapterSource?: string;
  cwd?: string;
  transcriptPath?: string;
  createdAt: string;
  turn: TurnState | null;
  /** Trace id of the most recent turn; used for late/orphan spans. */
  lastTraceId?: string;
  openTools: Record<string, OpenToolSpan>;
  openSubagents: Record<string, OpenSubagent>;
  /** Closed spans not yet acknowledged by the daemon. Bounded. */
  pendingSpans: AgentSpan[];
  /** Turn spans awaiting bounded transcript-usage reconciliation. Bounded. */
  pendingEnrichment: PendingEnrichment[];
  /** Spans dropped because pendingSpans hit its cap. */
  droppedSpans: number;
}

export const MAX_PENDING_SPANS = 500;
export const MAX_PENDING_ENRICHMENT = 50;

function safeAdapterName(adapterName: string): string {
  const safe = adapterName.replace(/[^A-Za-z0-9_-]/g, "_");
  return safe.length > 0 ? safe : DEFAULT_ADAPTER_NAME;
}

function sessionFileStem(sessionId: string): string {
  const safe = sessionId.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 64) || "session";
  const hash = createHash("sha256").update(sessionId).digest("hex").slice(0, 16);
  return `${safe}-${hash}`;
}

export function sessionDirectory(stateDir: string, adapterName = DEFAULT_ADAPTER_NAME): string {
  return path.join(stateDir, "sessions", safeAdapterName(adapterName));
}

export function sessionStatePath(
  stateDir: string,
  sessionId: string,
  adapterName = DEFAULT_ADAPTER_NAME,
): string {
  return path.join(sessionDirectory(stateDir, adapterName), `${sessionFileStem(sessionId)}.json`);
}

export function sessionStateLockPath(
  stateDir: string,
  sessionId: string,
  adapterName = DEFAULT_ADAPTER_NAME,
): string {
  return path.join(sessionDirectory(stateDir, adapterName), `${sessionFileStem(sessionId)}.lock`);
}

export function emptySessionState(sessionId: string): SessionState {
  return {
    sessionId,
    createdAt: new Date().toISOString(),
    turn: null,
    openTools: {},
    openSubagents: {},
    pendingSpans: [],
    pendingEnrichment: [],
    droppedSpans: 0,
  };
}

export function loadSessionState(
  stateDir: string,
  sessionId: string,
  adapterName = DEFAULT_ADAPTER_NAME,
): SessionState {
  const file = sessionStatePath(stateDir, sessionId, adapterName);
  if (!existsSync(file)) {
    return emptySessionState(sessionId);
  }
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<SessionState>;
    return {
      ...emptySessionState(sessionId),
      ...parsed,
      openTools: parsed.openTools ?? {},
      openSubagents: parsed.openSubagents ?? {},
      pendingSpans: Array.isArray(parsed.pendingSpans) ? parsed.pendingSpans : [],
      pendingEnrichment: Array.isArray(parsed.pendingEnrichment)
        ? parsed.pendingEnrichment
        : [],
    };
  } catch {
    // A corrupt state file must not break the agent; start fresh.
    return emptySessionState(sessionId);
  }
}

export function saveSessionState(
  stateDir: string,
  state: SessionState,
  adapterName = state.adapterName ?? DEFAULT_ADAPTER_NAME,
): void {
  const file = sessionStatePath(stateDir, state.sessionId, adapterName);
  writeFileAtomic(file, `${JSON.stringify(state)}\n`, 0o600);
}

export function deleteSessionState(
  stateDir: string,
  sessionId: string,
  adapterName = DEFAULT_ADAPTER_NAME,
): void {
  rmSync(sessionStatePath(stateDir, sessionId, adapterName), { force: true });
}

export interface SessionLockOptions {
  /** Total time to wait for the lock before failing open. */
  timeoutMs?: number | undefined;
  /** A lock older than this is considered abandoned and removed. */
  staleMs?: number | undefined;
  /** Delay between acquisition attempts. */
  retryMs?: number | undefined;
}

/**
 * Acquires a lightweight per-session lockfile using atomic `O_EXCL` creation.
 * Returns a release function, or null when the lock could not be acquired
 * (timeout or error) — callers must fail open and continue without a lock.
 */
export async function acquireSessionLock(
  stateDir: string,
  sessionId: string,
  adapterName = DEFAULT_ADAPTER_NAME,
  options: SessionLockOptions = {},
): Promise<(() => void) | null> {
  const timeoutMs = options.timeoutMs ?? 2_000;
  const staleMs = options.staleMs ?? 10_000;
  const retryMs = options.retryMs ?? 25;
  const lockPath = sessionStateLockPath(stateDir, sessionId, adapterName);

  try {
    mkdirSync(path.dirname(lockPath), { recursive: true, mode: 0o700 });
  } catch {
    return null;
  }

  const deadline = Date.now() + timeoutMs;
  for (;;) {
    let fd: number | null = null;
    try {
      fd = openSync(lockPath, "wx", 0o600);
      try {
        writeSync(fd, String(process.pid));
      } finally {
        closeSync(fd);
      }
      let released = false;
      return () => {
        if (released) {
          return;
        }
        released = true;
        try {
          unlinkSync(lockPath);
        } catch {
          // The lock may already be gone.
        }
      };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") {
        return null;
      }
      try {
        const ageMs = Date.now() - statSync(lockPath).mtimeMs;
        if (ageMs > staleMs) {
          unlinkSync(lockPath);
          continue;
        }
      } catch {
        // Lock vanished between open and stat; retry immediately.
        continue;
      }
      if (Date.now() >= deadline) {
        return null;
      }
      await new Promise<void>((resolve) => setTimeout(resolve, retryMs));
    }
  }
}

/** Appends a closed span, bounding the outbox by dropping oldest entries. */
export function pushPendingSpan(state: SessionState, span: AgentSpan): void {
  state.pendingSpans.push(span);
  while (state.pendingSpans.length > MAX_PENDING_SPANS) {
    state.pendingSpans.shift();
    state.droppedSpans += 1;
  }
}

/**
 * Queues a closed turn span for bounded transcript-usage reconciliation.
 * Oldest entries are dropped first; a dropped entry simply means the span
 * keeps its "pending_reconciliation" status and flushes unenriched.
 */
export function queuePendingEnrichment(
  state: SessionState,
  item: PendingEnrichment,
): void {
  state.pendingEnrichment.push(item);
  while (state.pendingEnrichment.length > MAX_PENDING_ENRICHMENT) {
    const evicted = state.pendingEnrichment.shift();
    // The span is no longer held for reconciliation; mark it honestly.
    const span = state.pendingSpans.find((s) => s.spanId === evicted?.spanId);
    if (span) {
      span.attributes[AGENTTRACE_ATTRS.ENRICHMENT_STATUS] = "unavailable";
    }
  }
}
