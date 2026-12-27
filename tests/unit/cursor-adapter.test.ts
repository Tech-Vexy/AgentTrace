import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  AGENTTRACE_ATTRS,
  GEN_AI_ATTRS,
  MCP_ATTRS,
  SpanStatusCode,
  type AgentSpan,
  type ExportResult,
  type SpanExporter,
} from "@agenttrace/core";
import { AgentTraceDaemon } from "@agenttrace/daemon";
import {
  CURSOR_HOOK_EVENTS,
  isAgentTraceCursorCommand,
  listCursorHookEvents,
  registerCursorHooks,
  translateCursorHook,
  unregisterCursorHooks,
} from "@agenttrace/adapter-cursor";
import { runCursorHookPayload } from "@agenttrace/adapter-cursor";

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) {
    rmSync(dirs.pop()!, { recursive: true, force: true });
  }
});

function tmpDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "at-cursor-"));
  dirs.push(dir);
  return dir;
}

describe("cursor payload translation", () => {
  it("maps Cursor events and fields to the shared lifecycle event", () => {
    const prompt = translateCursorHook({
      hook_event_name: "beforeSubmitPrompt",
      conversation_id: "conv-1",
      prompt: "SECRET",
      transcript_path: "/tmp/t.jsonl",
      workspace_roots: ["/work"],
    });
    expect(prompt).toMatchObject({
      session_id: "conv-1",
      hook_event_name: "UserPromptSubmit",
      transcript_path: "/tmp/t.jsonl",
      cwd: "/work",
    });

    const pre = translateCursorHook({
      hook_event_name: "preToolUse",
      session_id: "s1",
      tool_name: "Grep",
      tool_use_id: "tu1",
      tool_input: { pattern: "x" },
    });
    expect(pre).toMatchObject({ hook_event_name: "PreToolUse", tool_name: "Grep", tool_use_id: "tu1" });
  });

  it("maps MCP execution hooks with a stable synthetic tool id", () => {
    const before = translateCursorHook({
      hook_event_name: "beforeMCPExecution",
      session_id: "s1",
      tool_name: "get_weather",
      mcp_server_name: "weather",
    });
    const after = translateCursorHook({
      hook_event_name: "afterMCPExecution",
      session_id: "s1",
      tool_name: "get_weather",
      mcp_server_name: "weather",
      result_json: { secret: "LEAK" },
    });
    expect(before).toMatchObject({
      hook_event_name: "PreToolUse",
      mcp_method_name: "tools/call",
      mcp_server_name: "weather",
    });
    expect(after!.tool_use_id).toBe(before!.tool_use_id);
    expect(JSON.stringify(after)).not.toContain("LEAK");
  });

  it("does not reuse an MCP-style fallback id for subagent events", () => {
    const bare = translateCursorHook({
      hook_event_name: "subagentStart",
      session_id: "s1",
    });
    expect(bare!.agent_id).not.toBe("mcp:mcp:tool");
    expect(bare!.agent_id).toBeUndefined();

    const named = translateCursorHook({
      hook_event_name: "subagentStart",
      session_id: "s1",
      tool_name: "Explore",
    });
    expect(named!.agent_id).toBe("subagent:Explore");
    expect(named!.agent_type).toBe("Explore");
  });

  it("returns null for unknown events or payloads without a session", () => {
    expect(translateCursorHook({ hook_event_name: "afterFileEdit", session_id: "s1" })).toBeNull();
    expect(translateCursorHook({ hook_event_name: "stop" })).toBeNull();
  });
});

describe("cursor hook registration", () => {
  it("registers, is idempotent, preserves foreign hooks, and unregisters", () => {
    const hooksPath = path.join(tmpDir(), "hooks.json");
    writeFileSync(
      hooksPath,
      JSON.stringify({
        version: 1,
        hooks: { afterFileEdit: [{ command: "./format.sh" }] },
      }),
    );

    const first = registerCursorHooks({ hooksPath, command: "agenttrace-cursor-hook" });
    expect(first.events.sort()).toEqual([...CURSOR_HOOK_EVENTS].sort());

    const data = JSON.parse(readFileSync(hooksPath, "utf8"));
    expect(data.version).toBe(1);
    expect(data.hooks.afterFileEdit).toEqual([{ command: "./format.sh" }]);
    expect(data.hooks.stop[0].command).toBe("agenttrace-cursor-hook");

    const before = readFileSync(hooksPath, "utf8");
    expect(registerCursorHooks({ hooksPath, command: "agenttrace-cursor-hook" }).events).toEqual([]);
    expect(readFileSync(hooksPath, "utf8")).toBe(before);

    expect(listCursorHookEvents(hooksPath)).toContain("stop");
    const removed = unregisterCursorHooks({ hooksPath });
    expect(removed.events).toContain("stop");
    expect(listCursorHookEvents(hooksPath)).toEqual([]);
    expect(JSON.parse(readFileSync(hooksPath, "utf8")).hooks.afterFileEdit).toEqual([
      { command: "./format.sh" },
    ]);
  });

  it("stays idempotent when a foreign hook shares an event with AgentTrace", () => {
    const hooksPath = path.join(tmpDir(), "hooks.json");
    writeFileSync(
      hooksPath,
      JSON.stringify({
        version: 1,
        hooks: { stop: [{ command: "./foreign.sh" }] },
      }),
    );
    const first = registerCursorHooks({ hooksPath, command: "agenttrace-cursor-hook" });
    expect(first.events).toContain("stop");
    const data = JSON.parse(readFileSync(hooksPath, "utf8"));
    expect(data.hooks.stop).toEqual([
      { command: "./foreign.sh" },
      { command: "agenttrace-cursor-hook" },
    ]);
    const before = readFileSync(hooksPath, "utf8");
    const second = registerCursorHooks({ hooksPath, command: "agenttrace-cursor-hook" });
    expect(second.events).toEqual([]);
    expect(readFileSync(hooksPath, "utf8")).toBe(before);
  });

  it("recognizes both the bin name and a repo build path", () => {
    expect(isAgentTraceCursorCommand("agenttrace-cursor-hook")).toBe(true);
    expect(isAgentTraceCursorCommand('"node" "/x/packages/adapters/cursor/dist/hook.js"')).toBe(true);
    expect(isAgentTraceCursorCommand("echo hi")).toBe(false);
  });
});

describe("cursor hook runner end-to-end", () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    while (cleanups.length) {
      await cleanups.pop()!();
    }
  });

  function makeDaemon(captured: AgentSpan[][]) {
    const exporter: SpanExporter = {
      name: "capture",
      async export(spans): Promise<ExportResult> {
        captured.push([...spans]);
        return { ok: true, acceptedSpanCount: spans.length, retryable: false };
      },
    };
    return new AgentTraceDaemon({ authToken: "c".repeat(32), exporter });
  }

  it("delivers a Cursor turn with the cursor adapter label", async () => {
    const stateDir = tmpDir();
    const captured: AgentSpan[][] = [];
    const daemon = makeDaemon(captured);
    const addr = await daemon.start();
    cleanups.push(() => daemon.stop());

    let now = 1_700_000_000_000;
    const deps = { stateDir, endpoint: { url: addr.url, token: "c".repeat(32) }, now: () => now };
    const send = (payload: Record<string, unknown>) =>
      runCursorHookPayload(JSON.stringify({ session_id: "cur-1", ...payload }), deps);

    await send({ hook_event_name: "sessionStart" });
    now += 5;
    await send({ hook_event_name: "beforeSubmitPrompt", prompt: "SECRET PROMPT" });
    now += 5;
    await send({ hook_event_name: "preToolUse", tool_name: "Bash", tool_use_id: "t1" });
    now += 100;
    await send({ hook_event_name: "postToolUse", tool_name: "Bash", tool_use_id: "t1" });
    now += 100;
    await send({ hook_event_name: "stop" });
    now += 5;
    const end = await send({ hook_event_name: "sessionEnd" });
    expect(end.stateDeleted).toBe(true);

    const all = captured.flat();
    const turn = all.find(
      (sp) => sp.attributes[GEN_AI_ATTRS.OPERATION_NAME] === "invoke_agent",
    )!;
    const tool = all.find((sp) => sp.name === "execute_tool Bash")!;
    expect(tool.parentSpanId).toBe(turn.spanId);
    expect(all.every((sp) => sp.attributes[AGENTTRACE_ATTRS.ADAPTER] === "cursor")).toBe(true);
    expect(all.every((sp) => sp.provenance.source === "cursor-hooks")).toBe(true);
    expect(all.every((sp) => sp.attributes[GEN_AI_ATTRS.CONVERSATION_ID] === "cur-1")).toBe(true);
    expect(turn.name).toBe("invoke_agent cursor");
    expect(JSON.stringify(all)).not.toContain("SECRET PROMPT");
  });

  it("isolates Cursor session state under sessions/cursor", async () => {
    const stateDir = tmpDir();
    const result = await runCursorHookPayload(
      JSON.stringify({ session_id: "cur-iso", hook_event_name: "beforeSubmitPrompt" }),
      { stateDir, endpoint: null, now: () => 1_700_000_000_000 },
    );
    expect(result.handled).toBe(true);
    expect(existsSync(path.join(stateDir, "sessions", "cursor"))).toBe(true);
    expect(existsSync(path.join(stateDir, "sessions", "claude-code"))).toBe(false);
  });

  it("records an MCP tool call with MCP attributes", async () => {
    const stateDir = tmpDir();
    const captured: AgentSpan[][] = [];
    const daemon = makeDaemon(captured);
    const addr = await daemon.start();
    cleanups.push(() => daemon.stop());

    let now = 1_700_000_000_000;
    const deps = { stateDir, endpoint: { url: addr.url, token: "c".repeat(32) }, now: () => now };
    const send = (payload: Record<string, unknown>) =>
      runCursorHookPayload(JSON.stringify({ session_id: "cur-2", ...payload }), deps);

    await send({ hook_event_name: "beforeSubmitPrompt" });
    now += 10;
    await send({
      hook_event_name: "beforeMCPExecution",
      tool_name: "get_weather",
      mcp_server_name: "weather",
    });
    now += 50;
    await send({
      hook_event_name: "afterMCPExecution",
      tool_name: "get_weather",
      mcp_server_name: "weather",
      result_json: { weather: "sunny" },
    });
    now += 10;
    await send({ hook_event_name: "stop" });

    const mcp = captured.flat().find((sp) => sp.name === "tools/call get_weather");
    expect(mcp).toBeDefined();
    expect(mcp!.attributes[MCP_ATTRS.METHOD_NAME]).toBe("tools/call");
    expect(mcp!.attributes[MCP_ATTRS.SERVER_NAME]).toBe("weather");
    expect(mcp!.attributes[GEN_AI_ATTRS.TOOL_NAME]).toBe("get_weather");
    expect(mcp!.status?.code).toBe(SpanStatusCode.OK);
  });
});
