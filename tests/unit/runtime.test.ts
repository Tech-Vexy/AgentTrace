import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  GEN_AI_ATTRS,
  SpanKind,
  SpanStatusCode,
  dateToUnixNano,
  generateSpanId,
  generateTraceId,
  toOtlpExportRequest,
  type AgentSpan,
  type SpanExporter,
} from "@agenttrace/core";
import { createDaemonRuntime } from "@agenttrace/daemon";

function sampleSpan(): AgentSpan {
  const now = Date.now();
  return {
    traceId: generateTraceId(),
    spanId: generateSpanId(),
    name: "runtime-smoke",
    startTimeUnixNano: dateToUnixNano(now),
    endTimeUnixNano: dateToUnixNano(now + 10),
    kind: SpanKind.INTERNAL,
    status: { code: SpanStatusCode.OK },
    attributes: { [GEN_AI_ATTRS.AGENT_NAME]: "claude-code" },
    provenance: { coverage: "direct", source: "runtime-test" },
  };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("managed daemon runtime", () => {
  const cleanup: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanup.length > 0) {
      await cleanup.pop()?.();
    }
  });

  it("wires receiver, privacy filter, disk queue, and downstream exporter", async () => {
    const stateDir = mkdtempSync(path.join(os.tmpdir(), "agenttrace-runtime-"));
    cleanup.push(() => rmSync(stateDir, { recursive: true, force: true }));

    const exported: AgentSpan[] = [];
    const downstream: SpanExporter = {
      name: "capture",
      async export(spans) {
        exported.push(...spans);
        return { ok: true, acceptedSpanCount: spans.length, retryable: false };
      },
    };

    const runtime = createDaemonRuntime({
      stateDir,
      env: {},
      downstreamExporter: downstream,
      pumpOptions: { idlePollMs: 20 },
    });
    const addr = await runtime.start();
    cleanup.push(() => runtime.stop());

    // Token and discovery files are created with owner-only permissions.
    expect(statSync(runtime.tokenPath).mode & 0o777).toBe(0o600);
    expect(statSync(runtime.discoveryPath).mode & 0o777).toBe(0o600);
    const token = readFileSync(runtime.tokenPath, "utf8").trim();
    const discovery = JSON.parse(readFileSync(runtime.discoveryPath, "utf8")) as {
      host: string;
      port: number;
    };
    expect(discovery.host).toBe("127.0.0.1");
    expect(discovery.port).toBe(addr.port);

    const span = sampleSpan();
    const res = await fetch(`${addr.url}/v1/traces`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify(toOtlpExportRequest([span], { serviceName: "runtime-test" })),
    });
    expect(res.status).toBe(200);

    for (let i = 0; i < 100 && exported.length === 0; i++) {
      await sleep(20);
    }
    expect(exported.map((s) => s.spanId)).toEqual([span.spanId]);
    expect(runtime.getHealthSnapshot().exportedSpans).toBe(1);

    await runtime.stop();
    expect(existsSync(runtime.discoveryPath)).toBe(false);
  });

  it("rejects missing Sentry DSN when no downstream exporter is given", () => {
    const stateDir = mkdtempSync(path.join(os.tmpdir(), "agenttrace-runtime-"));
    cleanup.push(() => rmSync(stateDir, { recursive: true, force: true }));
    expect(() => createDaemonRuntime({ stateDir, env: {} })).toThrow(/Sentry DSN/i);
  });
});
