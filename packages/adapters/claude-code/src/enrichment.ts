import {
  AGENTTRACE_ATTRS,
  GEN_AI_ATTRS,
  normalizeTokenUsage,
  type AgentSpan,
} from "@agenttrace/core";
import type { EnrichFn, TranscriptUsage } from "./transcript.js";
import type { SessionState } from "./session-state.js";

/**
 * Bounded reconciliation window for transcript usage enrichment. Claude Code
 * can close a turn before the assistant transcript entries are fully flushed,
 * so a turn span that fails the first extraction attempt is held back from
 * flushing and retried on subsequent hook invocations until usage is found,
 * the window expires, or the attempt budget is exhausted.
 */
export const ENRICHMENT_WINDOW_MS = 120_000;
export const MAX_ENRICHMENT_ATTEMPTS = 30;
/** Extra time after a turn closes when no next-turn start bounds enrichment. */
export const ENRICHMENT_GRACE_MS = 5_000;

/**
 * Applies extracted transcript usage to an already-built turn span: token
 * attributes, model, enrichment status, and an honest coverage upgrade to
 * "enriched" (the usage was derived from the transcript, not the hook event).
 */
export function applyTranscriptUsage(span: AgentSpan, extracted: TranscriptUsage): void {
  const normalized = normalizeTokenUsage(extracted.usage);
  Object.assign(span.attributes, normalized.attributes);
  if (extracted.model) {
    span.attributes[GEN_AI_ATTRS.RESPONSE_MODEL] = extracted.model;
    span.attributes[GEN_AI_ATTRS.REQUEST_MODEL] =
      span.attributes[GEN_AI_ATTRS.REQUEST_MODEL] ?? extracted.model;
  }
  span.attributes[AGENTTRACE_ATTRS.ENRICHMENT_STATUS] =
    `usage_from_transcript:${extracted.messagesFound}_messages`;
  span.provenance = { ...span.provenance, coverage: "enriched" };
}

/** spanIds of pending spans currently held back for enrichment. */
export function heldEnrichmentSpanIds(state: SessionState): Set<string> {
  return new Set(state.pendingEnrichment.map((item) => item.spanId));
}

export interface ReconcileOptions {
  /** Force-expire every pending item (used on SessionEnd). */
  expireAll?: boolean | undefined;
  windowMs?: number | undefined;
  maxAttempts?: number | undefined;
}

export interface ReconcileResult {
  enriched: number;
  expired: number;
}

/**
 * Retries transcript enrichment for closed turn spans still sitting in the
 * outbox. Successful or expired items are removed from `pendingEnrichment`,
 * which releases the span for flushing. Items whose span already left the
 * outbox (flushed by an earlier partial failure path) are dropped silently.
 */
export function reconcileTurnEnrichment(
  state: SessionState,
  nowMs: number,
  enrich: EnrichFn,
  options: ReconcileOptions = {},
): ReconcileResult {
  const windowMs = options.windowMs ?? ENRICHMENT_WINDOW_MS;
  const maxAttempts = options.maxAttempts ?? MAX_ENRICHMENT_ATTEMPTS;
  const result: ReconcileResult = { enriched: 0, expired: 0 };
  const keep: SessionState["pendingEnrichment"] = [];

  for (const item of state.pendingEnrichment) {
    const span = state.pendingSpans.find((s) => s.spanId === item.spanId);
    if (!span) {
      continue;
    }
    const windowPassed = nowMs - item.closedAtMs > windowMs;
    const outOfAttempts = item.attempts >= maxAttempts;
    // Out-of-budget items are expired without another transcript read, unless
    // this is the final SessionEnd pass, which always gets one last try.
    if (outOfAttempts && options.expireAll !== true) {
      span.attributes[AGENTTRACE_ATTRS.ENRICHMENT_STATUS] = "unavailable";
      result.expired += 1;
      continue;
    }
    item.attempts += 1;
    const untilMs = item.untilMs ?? item.closedAtMs + ENRICHMENT_GRACE_MS;
    const extracted = enrich(item.transcriptPath, item.startMs, untilMs);
    if (extracted) {
      applyTranscriptUsage(span, extracted);
      result.enriched += 1;
      continue;
    }
    if (options.expireAll === true || windowPassed || item.attempts >= maxAttempts) {
      span.attributes[AGENTTRACE_ATTRS.ENRICHMENT_STATUS] = "unavailable";
      result.expired += 1;
      continue;
    }
    keep.push(item);
  }

  state.pendingEnrichment = keep;
  return result;
}
