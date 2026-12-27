import { mkdtempSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { sessionStatePath } from "@agenttrace/adapter-claude-code";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  GEN_AI_ATTRS,
  AGENTTRACE_ATTRS,
  SpanStatusCode,
  type AgentSpan,
  type ExportResult,
  type SpanExporter,
} from "@agenttrace/core";
import { AgentTraceDaemon } from "@agenttrace/daemon";
import {
  applyHookEvent,
  emptySessionState,
  extractTurnUsage,
  loadSessionState,
  runHookPayload,
  type ClaudeHookInput,
  type SessionState,
} from "@agenttrace/adapter-claude-code";

const SESSION = "sess-test-001";

function evt(partial: Partial<ClaudeHookInput>): ClaudeHookInput {
  return { session_id: SESSION, hook_event_name: "SessionStart", ...partial };
}

function state(): SessionState {
  return emptySessionState(SESSION);
}

function pending(state: SessionState): AgentSpan[] {
  return state.pendingSpans;
}

describe("claude-code adapter mapper", () => {
  it("builds a turn-rooted trace with tool and subagent children", () => {
    const s = state();
    const t0 = 1_700_000_000_000;

    applyHookEvent(s, evt({ hook_event_name: "UserPromptSubmit", prompt: "SECRET PROMPT" }), t0);
    applyHookEvent(s, evt({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_use_id: "tu1", tool_input: { command: "ls" } }), t0 + 10);
    applyHookEvent(s, evt({ hook_event_name: "PostToolUse", tool_name: "Bash", tool_use_id: "tu1", tool_response: "file.txt" }), t0 + 110);
    applyHookEvent(s, evt({ hook_event_name: "SubagentStart", agent_id: "ag1", agent_type: "Explore" }), t0 + 120);
    applyHookEvent(s, evt({ hook_event_name: "PreToolUse", tool_name: "Read", tool_use_id: "tu2" }), t0 + 130);
    applyHookEvent(s, evt({ hook_event_name: "PostToolUse", tool_name: "Read", tool_use_id: "tu2" }), t0 + 230);
    applyHookEvent(s, evt({ hook_event_name: "SubagentStop", agent_id: "ag1" }), t0 + 240);
    applyHookEvent(s, evt({ hook_event_name: "Stop" }), t0 + 500);

    const spans = pending(s);
    expect(spans).toHaveLength(4);

    const turn = spans.find((sp) => sp.attributes[GEN_AI_ATTRS.OPERATION_NAME] === "invoke_agent" && !sp.name.startsWith("subagent"))!;
    const tool = spans.find((sp) => sp.name === "execute_tool Bash")!;
    const sub = spans.find((sp) => sp.name === "subagent Explore")!;
    const subTool = spans.find((sp) => sp.name === "execute_tool Read")!;

    expect(turn.spanId).toBeTruthy();
    expect(tool.parentSpanId).toBe(turn.spanId);
    expect(sub.parentSpanId).toBe(turn.spanId);
    expect(subTool.parentSpanId).toBe(sub.spanId);
    for (const sp of spans) {
      expect(sp.traceId).toBe(turn.traceId);
      expect(sp.attributes[GEN_AI_ATTRS.CONVERSATION_ID]).toBe(SESSION);
      expect(sp.attributes[AGENTTRACE_ATTRS.ADAPTER]).toBe("claude-code");
    }

    // Timing: tool duration is directly observed.
    expect(BigInt(tool.endTimeUnixNano!) - BigInt(tool.startTimeUnixNano)).toBe(100_000_000n);
    expect(turn.status?.code).toBe(SpanStatusCode.OK);

    // Privacy: no content fields anywhere.
    const serialized = JSON.stringify(spans);
    expect(serialized).not.toContain("SECRET PROMPT");
    expect(serialized).not.toContain("file.txt");
    expect(serialized).not.toContain('"command"');
  });

  it("marks tool failures and unpaired completions honestly", () => {
    const s = state();
    applyHookEvent(s, evt({ hook_event_name: "UserPromptSubmit" }), 1000);
    applyHookEvent(s, evt({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_use_id: "tu1" }), 1010);
    applyHookEvent(s, evt({ hook_event_name: "PostToolUseFailure", tool_use_id: "tu1", error: "exit 1" }), 1110);
    // Unpaired PostToolUse (no PreToolUse seen).
    applyHookEvent(s, evt({ hook_event_name: "PostToolUse", tool_name: "Read", tool_use_id: "tuX" }), 1120);
    applyHookEvent(s, evt({ hook_event_name: "Stop" }), 2000);

    const spans = pending(s);
    const failed = spans.find((sp) => sp.name === "execute_tool Bash")!;
    expect(failed.status?.code).toBe(SpanStatusCode.ERROR);
    expect(failed.attributes["error.type"]).toBe("tool_execution_error");

    const orphan = spans.find((sp) => sp.name === "tool (unpaired)")!;
    expect(orphan.provenance.coverage).toBe("inferred");
    expect(orphan.attributes[GEN_AI_ATTRS.TOOL_NAME]).toBeUndefined();
  });

  it("closes a dangling turn when SessionEnd arrives without Stop", () => {
    const s = state();
    applyHookEvent(s, evt({ hook_event_name: "UserPromptSubmit" }), 1000);
    applyHookEvent(s, evt({ hook_event_name: "SessionEnd", reason: "exit" }), 5000);
    const turn = pending(s).find((sp) => sp.attributes[GEN_AI_ATTRS.OPERATION_NAME] === "invoke_agent")!;
    expect(turn).toBeDefined();
    expect(turn.provenance.coverage).toBe("direct");
  });

  it("marks dangling tools and subagents at SessionEnd as UNSET/inferred", () => {
    const s = state();
    applyHookEvent(s, evt({ hook_event_name: "UserPromptSubmit" }), 1000);
    applyHookEvent(s, evt({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_use_id: "tu1" }), 1010);
    applyHookEvent(s, evt({ hook_event_name: "SubagentStart", agent_id: "ag1", agent_type: "Explore" }), 1020);
    applyHookEvent(s, evt({ hook_event_name: "SessionEnd" }), 5000);
    const tool = pending(s).find((sp) => sp.name === "execute_tool Bash")!;
    const sub = pending(s).find((sp) => sp.name === "subagent Explore")!;
    expect(tool.status?.code).toBe(SpanStatusCode.UNSET);
    expect(tool.provenance.coverage).toBe("inferred");
    expect(sub.status?.code).toBe(SpanStatusCode.UNSET);
    expect(sub.provenance.coverage).toBe("inferred");
  });
});

describe("transcript enrichment", () => {
  const dirs: string[] = [];
  afterEach(() => {
    while (dirs.length) {
      rmSync(dirs.pop()!, { recursive: true, force: true });
    }
  });

  it("sums assistant usage after the turn start and ignores earlier entries", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "at-transcript-"));
    dirs.push(dir);
    const file = path.join(dir, "transcript.jsonl");

    const since = Date.parse("2026-01-01T00:00:10Z");
    const lines = [
      // Before the turn — must be excluded.
      JSON.stringify({ type: "assistant", timestamp: "2026-01-01T00:00:05Z", uuid: "u0", message: { model: "old-model", usage: { input_tokens: 9999, output_tokens: 9999 } } }),
      JSON.stringify({ type: "assistant", timestamp: "2026-01-01T00:00:11Z", uuid: "u1", message: { model: "claude-x", usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 30, cache_creation_input_tokens: 10 } } }),
      // Duplicate uuid — must not double count.
      JSON.stringify({ type: "assistant", timestamp: "2026-01-01T00:00:12Z", uuid: "u1", message: { model: "claude-x", usage: { input_tokens: 100, output_tokens: 20 } } }),
      JSON.stringify({ type: "assistant", timestamp: "2026-01-01T00:00:13Z", uuid: "u2", message: { model: "claude-x", usage: { input_tokens: 50, output_tokens: 5 } } }),
      JSON.stringify({ type: "user", timestamp: "2026-01-01T00:00:14Z", message: { content: "hi" } }),
    ];
    writeFileSync(file, `${lines.join("\n")}\n`);

    const result = extractTurnUsage(file, since);
    expect(result).not.toBeNull();
    expect(result!.messagesFound).toBe(2);
    expect(result!.usage.inputTokens).toBe(150);
    expect(result!.usage.outputTokens).toBe(25);
    expect(result!.usage.cacheReadInputTokens).toBe(30);
    expect(result!.usage.cacheCreationInputTokens).toBe(10);
    expect(result!.model).toBe("claude-x");
    expect(JSON.stringify(result)).not.toContain("content");
  });

  it("returns null for missing files and content-free transcripts", () => {
    expect(extractTurnUsage("/nonexistent/file.jsonl", 0)).toBeNull();
    const dir = mkdtempSync(path.join(os.tmpdir(), "at-transcript-empty-"));
    dirs.push(dir);
    const file = path.join(dir, "t.jsonl");
    writeFileSync(file, `${JSON.stringify({ type: "user", timestamp: "2026-01-01T00:00:00Z" })}\n`);
    expect(extractTurnUsage(file, 0)).toBeNull();
  });

  it("respects an upper timestamp bound and extracts reasoning tokens", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "at-transcript-upper-"));
    dirs.push(dir);
    const file = path.join(dir, "t.jsonl");
    const since = Date.parse("2026-01-01T00:00:10Z");
    const until = Date.parse("2026-01-01T00:00:20Z");
    const lines = [
      JSON.stringify({ type: "assistant", timestamp: "2026-01-01T00:00:11Z", uuid: "u1", message: { model: "claude-x", usage: { input_tokens: 100, output_tokens: 20, reasoning_output_tokens: 7 } } }),
      // Belongs to the next turn and must be excluded by untilMs.
      JSON.stringify({ type: "assistant", timestamp: "2026-01-01T00:00:25Z", uuid: "u2", message: { model: "claude-x", usage: { input_tokens: 500, output_tokens: 50 } } }),
    ];
    writeFileSync(file, `${lines.join("\n")}\n`);
    const result = extractTurnUsage(file, since, { untilMs: until });
    expect(result).not.toBeNull();
    expect(result!.messagesFound).toBe(1);
    expect(result!.usage.inputTokens).toBe(100);
    expect(result!.usage.reasoningOutputTokens).toBe(7);
  });
});

describe("hook runner end-to-end", () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    while (cleanups.length) {
      await cleanups.pop()!();
    }
  });

  it("delivers a full turn to the daemon and cleans up on SessionEnd", async () => {
    const stateDir = mkdtempSync(path.join(os.tmpdir(), "at-hook-state-"));
    cleanups.push(() => rmSync(stateDir, { recursive: true, force: true }));

    const captured: AgentSpan[][] = [];
    const exporter: SpanExporter = {
      name: "capture",
      async export(spans): Promise<ExportResult> {
        captured.push([...spans]);
        return { ok: true, acceptedSpanCount: spans.length, retryable: false };
      },
    };
    const daemon = new AgentTraceDaemon({
      authToken: "h".repeat(32),
      exporter,
    });
    const addr = await daemon.start();
    cleanups.push(() => daemon.stop());

    const endpoint = { url: addr.url, token: "h".repeat(32) };
    let now = 1_700_000_000_000;
    const deps = { stateDir, endpoint, now: () => now };

    const send = (e: ClaudeHookInput) =>
      runHookPayload(JSON.stringify({ session_id: SESSION, ...e }), deps);

    await send({ hook_event_name: "SessionStart", transcript_path: "/tmp/nope.jsonl" });
    now += 5;
    await send({ hook_event_name: "UserPromptSubmit", prompt: "secret" });
    now += 5;
    await send({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_use_id: "t1" });
    now += 100;
    await send({ hook_event_name: "PostToolUse", tool_name: "Bash", tool_use_id: "t1" });
    now += 100;
    await send({ hook_event_name: "Stop" });
    now += 5;
    const end = await send({ hook_event_name: "SessionEnd" });

    expect(end.stateDeleted).toBe(true);

    const all = captured.flat();
    // Turn root + tool span across the two flushes that had spans.
    expect(all.length).toBeGreaterThanOrEqual(2);
    const turn = all.find((sp) => sp.attributes[GEN_AI_ATTRS.OPERATION_NAME] === "invoke_agent")!;
    const tool = all.find((sp) => sp.name === "execute_tool Bash")!;
    expect(tool.parentSpanId).toBe(turn.spanId);
    expect(tool.traceId).toBe(turn.traceId);
    expect(all.every((sp) => sp.attributes[GEN_AI_ATTRS.CONVERSATION_ID] === SESSION)).toBe(true);
    expect(JSON.stringify(all)).not.toContain("secret");

    // State file removed after successful SessionEnd flush.
    expect(existsSync(path.join(stateDir, `${SESSION}.json`))).toBe(false);
  });

  it("keeps spans pending when the daemon is unreachable (fail-open)", async () => {
    const stateDir = mkdtempSync(path.join(os.tmpdir(), "at-hook-down-"));
    cleanups.push(() => rmSync(stateDir, { recursive: true, force: true }));

    let now = 1_700_000_000_000;
    const deps = {
      stateDir,
      endpoint: { url: "http://127.0.0.1:1", token: "x".repeat(32) }, // nothing listening
      now: () => now,
    };

    const result = await runHookPayload(
      JSON.stringify({
        session_id: SESSION,
        hook_event_name: "UserPromptSubmit",
        prompt: "hi",
      }),
      deps,
    );
    expect(result.handled).toBe(true);
    expect(result.flushed).toBe(false);

    // State persisted with pending spans for the next invocation.
    const loaded = loadSessionState(stateDir, SESSION);
    expect(loaded.pendingSpans.length).toBe(0); // prompt alone closes nothing
    expect(loaded.turn).not.toBeNull();
  });

  it("ignores malformed payloads without throwing", async () => {
    const stateDir = mkdtempSync(path.join(os.tmpdir(), "at-hook-bad-"));
    cleanups.push(() => rmSync(stateDir, { recursive: true, force: true }));
    const result = await runHookPayload("not json", { stateDir, endpoint: null });
    expect(result.handled).toBe(false);
    const noSession = await runHookPayload(JSON.stringify({ hook_event_name: "Stop" }), {
      stateDir,
      endpoint: null,
    });
    expect(noSession.handled).toBe(false);
  });

  it("stores session state under sessions/claude-code with a hashed filename", async () => {
    const stateDir = mkdtempSync(path.join(os.tmpdir(), "at-hook-statepath-"));
    cleanups.push(() => rmSync(stateDir, { recursive: true, force: true }));
    const result = await runHookPayload(
      JSON.stringify({ session_id: SESSION, hook_event_name: "UserPromptSubmit" }),
      { stateDir, endpoint: null, now: () => 1_700_000_000_000 },
    );
    expect(result.handled).toBe(true);
    const expected = sessionStatePath(stateDir, SESSION);
    expect(expected).toContain(path.join("sessions", "claude-code"));
    expect(expected).not.toBe(path.join(stateDir, `${SESSION}.json`));
    expect(existsSync(expected)).toBe(true);
  });

  it("serializes concurrent hook payloads for the same session", async () => {
    const stateDir = mkdtempSync(path.join(os.tmpdir(), "at-hook-lock-"));
    cleanups.push(() => rmSync(stateDir, { recursive: true, force: true }));
    const prompt = runHookPayload(
      JSON.stringify({ session_id: SESSION, hook_event_name: "UserPromptSubmit" }),
      { stateDir, endpoint: null, now: () => 1_700_000_000_000 },
    );
    const pre = runHookPayload(
      JSON.stringify({
        session_id: SESSION,
        hook_event_name: "PreToolUse",
        tool_name: "Bash",
        tool_use_id: "tu1",
      }),
      { stateDir, endpoint: null, now: () => 1_700_000_000_010 },
    );
    await Promise.all([prompt, pre]);
    const loaded = loadSessionState(stateDir, SESSION);
    expect(Object.keys(loaded.openTools)).toEqual(["tu1"]);
    expect(loaded.turn).not.toBeNull();
  });
});
