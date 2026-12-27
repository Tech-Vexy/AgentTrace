import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  AGENTTRACE_ATTRS,
  GEN_AI_ATTRS,
} from "@agenttrace/core";
import {
  loadSessionState,
  runHookPayload,
  type EnrichFn,
} from "@agenttrace/adapter-claude-code";

const SESSION = "sess-enrich-001";
const dirs: string[] = [];

afterEach(() => {
  while (dirs.length) {
    rmSync(dirs.pop()!, { recursive: true, force: true });
  }
});

function tmpStateDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "at-enrich-"));
  dirs.push(dir);
  return dir;
}

function send(stateDir: string, event: Record<string, unknown>, deps: object) {
  return runHookPayload(
    JSON.stringify({ session_id: SESSION, ...event }),
    { stateDir, endpoint: null, ...deps },
  );
}

describe("bounded transcript enrichment reconciliation", () => {
  it("holds a turn span until transcript usage becomes available", async () => {
    const stateDir = tmpStateDir();
    let now = 1_700_000_000_000;
    let calls = 0;
    const enrich: EnrichFn = () => {
      calls += 1;
      // The close-time attempt and the same-invocation reconcile retry both
      // find nothing; the next hook invocation succeeds.
      return calls <= 2
        ? null
        : {
            usage: { inputTokens: 120, outputTokens: 30 },
            model: "claude-test",
            messagesFound: 2,
          };
    };
    const deps = {
      now: () => now,
      enrich,
      enrichmentWindowMs: 60_000,
    };

    await send(stateDir, { hook_event_name: "SessionStart", transcript_path: "/tmp/t.jsonl" }, deps);
    now += 10;
    await send(stateDir, { hook_event_name: "UserPromptSubmit" }, deps);
    now += 100;
    await send(stateDir, { hook_event_name: "Stop" }, deps);

    // Turn span is closed but held for reconciliation.
    let state = loadSessionState(stateDir, SESSION);
    expect(state.pendingEnrichment).toHaveLength(1);
    const held = state.pendingSpans.find(
      (sp) => sp.attributes[GEN_AI_ATTRS.OPERATION_NAME] === "invoke_agent",
    )!;
    expect(held.attributes[AGENTTRACE_ATTRS.ENRICHMENT_STATUS]).toBe(
      "pending_reconciliation",
    );
    expect(held.attributes[GEN_AI_ATTRS.USAGE_INPUT_TOKENS]).toBeUndefined();

    // A later hook invocation retries and enriches the still-pending span.
    now += 500;
    await send(stateDir, { hook_event_name: "SessionStart" }, deps);

    state = loadSessionState(stateDir, SESSION);
    expect(state.pendingEnrichment).toHaveLength(0);
    const span = state.pendingSpans.find((s) => s.spanId === held.spanId)!;
    expect(span.attributes[GEN_AI_ATTRS.USAGE_INPUT_TOKENS]).toBe(120);
    expect(span.attributes[GEN_AI_ATTRS.USAGE_OUTPUT_TOKENS]).toBe(30);
    expect(span.attributes[GEN_AI_ATTRS.USAGE_TOTAL_TOKENS]).toBe(150);
    expect(span.attributes[GEN_AI_ATTRS.RESPONSE_MODEL]).toBe("claude-test");
    expect(span.attributes[AGENTTRACE_ATTRS.ENRICHMENT_STATUS]).toBe(
      "usage_from_transcript:2_messages",
    );
    expect(span.provenance.coverage).toBe("enriched");
  });

  it("expires held spans after the reconciliation window", async () => {
    const stateDir = tmpStateDir();
    let now = 1_700_000_000_000;
    const enrich: EnrichFn = () => null;
    const deps = {
      now: () => now,
      enrich,
      enrichmentWindowMs: 1_000,
      enrichmentMaxAttempts: 50,
    };

    await send(stateDir, { hook_event_name: "SessionStart", transcript_path: "/tmp/t.jsonl" }, deps);
    now += 10;
    await send(stateDir, { hook_event_name: "UserPromptSubmit" }, deps);
    now += 100;
    await send(stateDir, { hook_event_name: "Stop" }, deps);

    // Still inside the window: kept for another attempt.
    now += 500;
    await send(stateDir, { hook_event_name: "SessionStart" }, deps);
    let state = loadSessionState(stateDir, SESSION);
    expect(state.pendingEnrichment).toHaveLength(1);

    // Past the window: expired and marked unavailable.
    now += 2_000;
    await send(stateDir, { hook_event_name: "SessionStart" }, deps);
    state = loadSessionState(stateDir, SESSION);
    expect(state.pendingEnrichment).toHaveLength(0);
    const span = state.pendingSpans.find(
      (sp) => sp.attributes[GEN_AI_ATTRS.OPERATION_NAME] === "invoke_agent",
    )!;
    expect(span.attributes[AGENTTRACE_ATTRS.ENRICHMENT_STATUS]).toBe("unavailable");
  });

  it("gives every held span one last attempt at SessionEnd", async () => {
    const stateDir = tmpStateDir();
    let now = 1_700_000_000_000;
    let calls = 0;
    const enrich: EnrichFn = () => {
      calls += 1;
      return calls <= 2
        ? null
        : { usage: { inputTokens: 5, outputTokens: 7 }, messagesFound: 1 };
    };
    const deps = { now: () => now, enrich, enrichmentWindowMs: 60_000 };

    await send(stateDir, { hook_event_name: "SessionStart", transcript_path: "/tmp/t.jsonl" }, deps);
    now += 10;
    await send(stateDir, { hook_event_name: "UserPromptSubmit" }, deps);
    now += 100;
    await send(stateDir, { hook_event_name: "Stop" }, deps);
    now += 50;
    // One retry fails.
    await send(stateDir, { hook_event_name: "SessionStart" }, deps);

    // SessionEnd forces a final attempt, which now succeeds. The endpoint is
    // null so spans stay pending and the state file is retained.
    const end = await send(stateDir, { hook_event_name: "SessionEnd" }, deps);
    expect(end.stateDeleted).toBe(false);

    const persisted = loadSessionState(stateDir, SESSION);
    expect(persisted.pendingEnrichment).toHaveLength(0);
    const span = persisted.pendingSpans.find(
      (sp) => sp.attributes[GEN_AI_ATTRS.OPERATION_NAME] === "invoke_agent",
    )!;
    expect(span.attributes[AGENTTRACE_ATTRS.ENRICHMENT_STATUS]).toBe(
      "usage_from_transcript:1_messages",
    );
    expect(span.attributes[GEN_AI_ATTRS.USAGE_INPUT_TOKENS]).toBe(5);
  });
});
