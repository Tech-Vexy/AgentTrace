import { describe, expect, it } from "vitest";
import {
  AGENTTRACE_ATTRS,
  GEN_AI_ATTRS,
  SpanStatusCode,
  type AgentSpan,
  type ExportResult,
  type SpanExporter,
} from "@agenttrace/core";
import { AgentTraceDaemon } from "@agenttrace/daemon";
import {
  codexNotifyToSpan,
  parseCodexNotify,
  runCodexNotify,
} from "@agenttrace/adapter-codex";

const PAYLOAD = {
  type: "agent-turn-complete",
  "thread-id": "thread-abc",
  "turn-id": "turn-1",
  cwd: "/work",
  client: "codex_exec",
  "input-messages": ["SECRET PROMPT"],
  "last-assistant-message": "SECRET REPLY",
};

describe("codex notify payload", () => {
  it("parses and builds an inferred zero-duration turn span without content", () => {
    const payload = parseCodexNotify(JSON.stringify(PAYLOAD))!;
    const span = codexNotifyToSpan(payload, { atMs: 5_000 })!;

    expect(span.name).toBe("invoke_agent codex");
    expect(span.startTimeUnixNano).toBe(span.endTimeUnixNano);
    expect(span.status?.code).toBe(SpanStatusCode.OK);
    expect(span.provenance.coverage).toBe("inferred");
    expect(span.provenance.source).toBe("codex-notify");
    expect(span.attributes[GEN_AI_ATTRS.AGENT_NAME]).toBe("codex");
    expect(span.attributes[GEN_AI_ATTRS.CONVERSATION_ID]).toBe("thread-abc");
    expect(span.attributes[AGENTTRACE_ATTRS.ADAPTER]).toBe("codex");

    const serialized = JSON.stringify(span);
    expect(serialized).not.toContain("SECRET PROMPT");
    expect(serialized).not.toContain("SECRET REPLY");
  });

  it("ignores malformed payloads, unknown events, and missing thread ids", () => {
    expect(parseCodexNotify("nope")).toBeNull();
    expect(codexNotifyToSpan({ type: "other", "thread-id": "t" })).toBeNull();
    expect(codexNotifyToSpan({ type: "agent-turn-complete" })).toBeNull();
  });
});

describe("codex notify runner", () => {
  it("delivers the turn span to the daemon", async () => {
    const captured: AgentSpan[][] = [];
    const exporter: SpanExporter = {
      name: "capture",
      async export(spans): Promise<ExportResult> {
        captured.push([...spans]);
        return { ok: true, acceptedSpanCount: spans.length, retryable: false };
      },
    };
    const daemon = new AgentTraceDaemon({ authToken: "x".repeat(32), exporter });
    const addr = await daemon.start();
    try {
      const result = await runCodexNotify(JSON.stringify(PAYLOAD), {
        endpoint: { url: addr.url, token: "x".repeat(32) },
        now: () => 9_000,
      });
      expect(result).toEqual({ handled: true, spanBuilt: true, flushed: true });
      const all = captured.flat();
      expect(all).toHaveLength(1);
      expect(all[0]!.attributes[GEN_AI_ATTRS.CONVERSATION_ID]).toBe("thread-abc");
    } finally {
      await daemon.stop();
    }
  });

  it("fails open when no endpoint is available", async () => {
    const result = await runCodexNotify(JSON.stringify(PAYLOAD), { endpoint: null, now: () => 1 });
    expect(result).toEqual({ handled: true, spanBuilt: true, flushed: false });
  });
});
