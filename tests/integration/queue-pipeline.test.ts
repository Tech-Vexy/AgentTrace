import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { toOtlpExportRequest } from "@agenttrace/core";
import { filterSpan } from "@agenttrace/privacy";
import { SentryOtlpExporter } from "@agenttrace/exporter-sentry";
import { QueueingSpanExporter } from "@agenttrace/queue";
import { AgentTraceDaemon } from "@agenttrace/daemon";
import { buildManualGenAiTraceWithSensitiveFields } from "../fixtures/manual-genai-span.js";

const TOKEN = "q".repeat(32);
const AUTH = { authorization: `Bearer ${TOKEN}` };

interface CollectorState {
  requests: number;
  failNext: number;
}

async function startFlakyCollector(state: CollectorState): Promise<{
  url: string;
  close: () => Promise<void>;
}> {
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      state.requests += 1;
      void chunks;
      if (state.failNext > 0) {
        state.failNext -= 1;
        const payload = JSON.stringify({ error: "upstream unavailable" });
        res.writeHead(503, { "content-type": "application/json" });
        res.end(payload);
        return;
      }
      const payload = JSON.stringify({ partialSuccess: {} });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(payload);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("collector failed to bind");
  }
  return {
    url: `http://127.0.0.1:${addr.port}/api/1/integration/otlp/v1/traces`,
    close: () => new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve()))),
  };
}

async function waitFor(cond: () => boolean, timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (cond()) {
      return;
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error("waitFor timed out");
}

describe("daemon + persistent queue + Sentry exporter", () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    while (cleanups.length) {
      await cleanups.pop()!();
    }
  });

  it("accepts telemetry during a Sentry outage and exports after recovery", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "agenttrace-qpipe-"));
    cleanups.push(() => rmSync(tmpDir, { recursive: true, force: true }));

    const state: CollectorState = { requests: 0, failNext: 3 };
    const collector = await startFlakyCollector(state);
    cleanups.push(() => collector.close());

    const sentry = new SentryOtlpExporter({
      endpoint: collector.url,
      publicKey: "queue_test_key",
    });
    const queueing = new QueueingSpanExporter({
      queueDir: path.join(tmpDir, "queue"),
      exporter: sentry,
      idlePollMs: 25,
      baseBackoffMs: 20,
      maxBackoffMs: 200,
    });

    const daemon = new AgentTraceDaemon({ authToken: TOKEN, exporter: queueing });
    const addr = await daemon.start();
    cleanups.push(() => daemon.stop());

    const fixture = buildManualGenAiTraceWithSensitiveFields();
    const safeRoot = filterSpan(fixture.rootSpan).span;
    const safeTool = filterSpan(fixture.toolSpan).span;
    const payload = toOtlpExportRequest([safeRoot, safeTool]);

    // Backend is down: the daemon must still accept and durably queue spans.
    const res = await fetch(`${addr.url}/v1/traces`, {
      method: "POST",
      headers: { "content-type": "application/json", ...AUTH },
      body: JSON.stringify(payload),
    });
    expect(res.status).toBe(200);

    // Wait for the pump to exhaust failures and then succeed.
    await waitFor(() => state.requests >= 4);
    await waitFor(() => queueing.stats().exportedSpans === 2);

    const health = daemon.getHealthSnapshot();
    expect(health.exporterStats).toMatchObject({
      exportedSpans: 2,
      pendingRecords: 0,
      consecutiveFailures: 0,
    });
  });

  it("keeps queued telemetry across a daemon restart", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "agenttrace-qrestart-"));
    cleanups.push(() => rmSync(tmpDir, { recursive: true, force: true }));
    const queueDir = path.join(tmpDir, "queue");

    // Phase 1: collector permanently down; daemon accepts and queues, then stops.
    const downState: CollectorState = { requests: 0, failNext: Number.MAX_SAFE_INTEGER };
    const downCollector = await startFlakyCollector(downState);
    const downSentry = new SentryOtlpExporter({ endpoint: downCollector.url, publicKey: "k" });
    const queueing1 = new QueueingSpanExporter({
      queueDir,
      exporter: downSentry,
      idlePollMs: 20,
      baseBackoffMs: 10,
      maxBackoffMs: 50,
      maxAttempts: 100,
    });
    const daemon1 = new AgentTraceDaemon({ authToken: TOKEN, exporter: queueing1 });
    const addr1 = await daemon1.start();

    const fixture = buildManualGenAiTraceWithSensitiveFields();
    const payload = toOtlpExportRequest([filterSpan(fixture.rootSpan).span]);
    const res = await fetch(`${addr1.url}/v1/traces`, {
      method: "POST",
      headers: { "content-type": "application/json", ...AUTH },
      body: JSON.stringify(payload),
    });
    expect(res.status).toBe(200);

    // Ensure the record is on disk before shutdown.
    await waitFor(() => queueing1.stats().pendingRecords === 1);
    await daemon1.stop(); // disposes queueing1 pump; record persists on disk
    await downCollector.close();

    // Phase 2: "restart" — new daemon + exporter over the same queue dir, backend healthy.
    const upState: CollectorState = { requests: 0, failNext: 0 };
    const upCollector = await startFlakyCollector(upState);
    cleanups.push(() => upCollector.close());
    const upSentry = new SentryOtlpExporter({ endpoint: upCollector.url, publicKey: "k" });
    const queueing2 = new QueueingSpanExporter({
      queueDir,
      exporter: upSentry,
      idlePollMs: 20,
      baseBackoffMs: 10,
      maxBackoffMs: 50,
    });
    cleanups.push(() => queueing2.dispose());

    const daemon2 = new AgentTraceDaemon({ authToken: TOKEN, exporter: queueing2 });
    await daemon2.start();
    cleanups.push(() => daemon2.stop());

    await waitFor(() => upState.requests >= 1);
    await waitFor(() => queueing2.stats().exportedSpans === 1);
    expect(queueing2.stats().pendingRecords).toBe(0);
  });
});
