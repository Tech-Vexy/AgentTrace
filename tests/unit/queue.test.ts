import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  generateSpanId,
  generateTraceId,
  type AgentSpan,
  type ExportResult,
  type SpanExporter,
} from "@agenttrace/core";
import {
  computeBackoffMs,
  DiskQueue,
  QueueingSpanExporter,
} from "@agenttrace/queue";

function makeSpan(overrides: Partial<AgentSpan> = {}): AgentSpan {
  return {
    traceId: generateTraceId(),
    spanId: generateSpanId(),
    name: "chat test",
    startTimeUnixNano: "1700000000000000000",
    kind: 1,
    attributes: {},
    provenance: { coverage: "direct", source: "unit-test" },
    ...overrides,
  };
}

function tmpDir(): string {
  return mkdtempSync(path.join(os.tmpdir(), "agenttrace-queue-"));
}

async function waitFor(cond: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (cond()) {
      return;
    }
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error("waitFor timed out");
}

describe("DiskQueue", () => {
  const dirs: string[] = [];
  afterEach(() => {
    while (dirs.length) {
      rmSync(dirs.pop()!, { recursive: true, force: true });
    }
  });

  function queueDir(): string {
    const dir = tmpDir();
    dirs.push(dir);
    return dir;
  }

  it("enqueues, dequeues in order, and acks records", () => {
    const queue = new DiskQueue({ dir: queueDir() });
    const a = makeSpan();
    const b = makeSpan();

    const res = queue.enqueue([a, b]);
    expect(res).toMatchObject({ enqueued: 2, duplicates: 0, rejected: 0, dropped: 0 });
    expect(queue.stats().pendingRecords).toBe(2);

    const batch = queue.dequeueBatch(10);
    expect(batch.map((r) => r.span.spanId)).toEqual([a.spanId, b.spanId]);

    queue.ack(batch.map((r) => r.id));
    expect(queue.stats().pendingRecords).toBe(0);
    expect(queue.dequeueBatch(10)).toHaveLength(0);
  });

  it("deduplicates by traceId+spanId, including after ack", () => {
    const queue = new DiskQueue({ dir: queueDir() });
    const span = makeSpan();

    expect(queue.enqueue([span]).enqueued).toBe(1);
    expect(queue.enqueue([span])).toMatchObject({ enqueued: 0, duplicates: 1 });

    const batch = queue.dequeueBatch(10);
    queue.ack(batch.map((r) => r.id));
    // Still deduplicated after ack: at-least-once delivery must not resurrect.
    expect(queue.enqueue([span])).toMatchObject({ enqueued: 0, duplicates: 1 });
  });

  it("rejects spans that fail schema validation", () => {
    const queue = new DiskQueue({ dir: queueDir() });
    const bad = { ...makeSpan(), traceId: "not-hex" } as unknown as AgentSpan;
    const res = queue.enqueue([bad]);
    expect(res.rejected).toBe(1);
    expect(queue.stats().pendingRecords).toBe(0);
  });

  it("recovers pending records and attempt counts after reopening", () => {
    const dir = queueDir();
    const span = makeSpan();

    const first = new DiskQueue({ dir });
    first.enqueue([span]);
    const id = first.dequeueBatch(1)[0]!.id;
    first.requeue([id]);
    first.close();

    const second = new DiskQueue({ dir });
    const batch = second.dequeueBatch(10);
    expect(batch).toHaveLength(1);
    expect(batch[0]!.span.spanId).toBe(span.spanId);
    expect(batch[0]!.attempts).toBe(1);
    second.close();
  });

  it("dead-letters corrupt record files on recovery", () => {
    const dir = queueDir();
    const pendingDir = path.join(dir, "pending");
    // Pre-seed a corrupt file before the queue scans the directory.
    const seed = new DiskQueue({ dir });
    seed.close();
    writeFileSync(path.join(pendingDir, "000000000001-deadbeef-0000000000000000.json"), "{oops");

    const queue = new DiskQueue({ dir });
    expect(queue.stats().pendingRecords).toBe(0);
    expect(queue.stats().deadLetteredRecords).toBe(1);
    expect(readdirSync(path.join(dir, "dead")).some((f) => f.includes("deadbeef"))).toBe(true);
  });

  it("enforces maxPendingRecords by dropping the oldest records", () => {
    const queue = new DiskQueue({ dir: queueDir(), maxPendingRecords: 2 });
    const spans = [makeSpan(), makeSpan(), makeSpan()];
    const res = queue.enqueue(spans);

    expect(res.enqueued).toBe(3);
    expect(res.dropped).toBe(1);
    expect(queue.stats().pendingRecords).toBe(2);
    expect(queue.stats().droppedRecords).toBe(1);

    const remaining = queue.dequeueBatch(10).map((r) => r.span.spanId);
    expect(remaining).not.toContain(spans[0]!.spanId);
    expect(remaining).toContain(spans[1]!.spanId);
    expect(remaining).toContain(spans[2]!.spanId);
  });

  it("moves records to the dead-letter directory", () => {
    const queue = new DiskQueue({ dir: queueDir() });
    queue.enqueue([makeSpan()]);
    const id = queue.dequeueBatch(1)[0]!.id;

    expect(queue.deadLetter([id], "test reason")).toBe(1);
    expect(queue.stats().pendingRecords).toBe(0);
    expect(queue.stats().deadLetteredRecords).toBe(1);
    expect(queue.dequeueBatch(10)).toHaveLength(0);
  });
});

describe("computeBackoffMs", () => {
  it("grows exponentially and stays within bounds", () => {
    for (let i = 0; i < 50; i++) {
      const d1 = computeBackoffMs(1, 100, 10_000);
      expect(d1).toBeGreaterThanOrEqual(50);
      expect(d1).toBeLessThanOrEqual(100);

      const d3 = computeBackoffMs(3, 100, 10_000);
      expect(d3).toBeGreaterThanOrEqual(200);
      expect(d3).toBeLessThanOrEqual(400);

      const capped = computeBackoffMs(20, 100, 1_000);
      expect(capped).toBeLessThanOrEqual(1_000);
    }
  });
});

describe("QueueingSpanExporter", () => {
  const dirs: string[] = [];
  const exporters: QueueingSpanExporter[] = [];
  afterEach(async () => {
    while (exporters.length) {
      await exporters.pop()!.dispose();
    }
    while (dirs.length) {
      rmSync(dirs.pop()!, { recursive: true, force: true });
    }
  });

  function track(exp: QueueingSpanExporter): QueueingSpanExporter {
    exporters.push(exp);
    return exp;
  }

  function scriptedExporter(
    script: Array<Partial<ExportResult> | "throw">,
  ): { exporter: SpanExporter; calls: () => number } {
    let calls = 0;
    return {
      calls: () => calls,
      exporter: {
        name: "scripted",
        async export(spans): Promise<ExportResult> {
          calls += 1;
          const step = script[Math.min(calls - 1, script.length - 1)];
          if (step === "throw") {
            throw new Error("exporter exploded");
          }
          return {
            ok: true,
            acceptedSpanCount: spans.length,
            retryable: false,
            ...step,
          };
        },
      },
    };
  }

  it("queues spans durably and exports them when the backend recovers", async () => {
    const dir = tmpDir();
    dirs.push(dir);
    const { exporter: inner, calls } = scriptedExporter([
      { ok: false, acceptedSpanCount: 0, retryable: true, error: "503" },
      { ok: false, acceptedSpanCount: 0, retryable: true, error: "503" },
      { ok: true, acceptedSpanCount: 2, retryable: false },
    ]);

    const qe = track(
      new QueueingSpanExporter({
        queueDir: dir,
        exporter: inner,
        idlePollMs: 20,
        baseBackoffMs: 10,
        maxBackoffMs: 50,
      }),
    );

    const spans = [makeSpan(), makeSpan()];
    const res = await qe.export(spans);
    expect(res.ok).toBe(true);
    expect(res.acceptedSpanCount).toBe(2);

    await waitFor(() => calls() >= 3);
    await waitFor(() => qe.stats().exportedSpans === 2);
    expect(qe.stats().pendingRecords).toBe(0);
    expect(qe.stats().consecutiveFailures).toBe(0);
  });

  it("dead-letters records after exhausting retry attempts", async () => {
    const dir = tmpDir();
    dirs.push(dir);
    const { exporter: inner } = scriptedExporter([
      { ok: false, acceptedSpanCount: 0, retryable: true, error: "always down" },
    ]);

    const qe = track(
      new QueueingSpanExporter({
        queueDir: dir,
        exporter: inner,
        idlePollMs: 10,
        baseBackoffMs: 5,
        maxBackoffMs: 20,
        maxAttempts: 3,
      }),
    );

    await qe.export([makeSpan()]);
    await waitFor(() => qe.stats().deadLetteredByExporter === 1);
    expect(qe.stats().deadLetteredRecords).toBe(1);
    expect(qe.stats().pendingRecords).toBe(0);
  });

  it("dead-letters immediately on non-retryable export failures", async () => {
    const dir = tmpDir();
    dirs.push(dir);
    const { exporter: inner, calls } = scriptedExporter([
      { ok: false, acceptedSpanCount: 0, retryable: false, error: "400 bad span" },
    ]);

    const qe = track(
      new QueueingSpanExporter({
        queueDir: dir,
        exporter: inner,
        idlePollMs: 10,
        baseBackoffMs: 5,
        maxBackoffMs: 20,
      }),
    );

    await qe.export([makeSpan()]);
    await waitFor(() => qe.stats().deadLetteredByExporter === 1);
    expect(calls()).toBe(1);
  });

  it("survives exporter exceptions as retryable failures", async () => {
    const dir = tmpDir();
    dirs.push(dir);
    const { exporter: inner, calls } = scriptedExporter([
      "throw",
      { ok: true, acceptedSpanCount: 1, retryable: false },
    ]);

    const qe = track(
      new QueueingSpanExporter({
        queueDir: dir,
        exporter: inner,
        idlePollMs: 10,
        baseBackoffMs: 5,
        maxBackoffMs: 20,
      }),
    );

    await qe.export([makeSpan()]);
    await waitFor(() => qe.stats().exportedSpans === 1);
    expect(calls()).toBe(2);
  });

  it("recovers queued spans after dispose + reconstruct on the same dir", async () => {
    const dir = tmpDir();
    dirs.push(dir);

    const first = scriptedExporter([
      { ok: false, acceptedSpanCount: 0, retryable: true, error: "down" },
    ]);
    const qe1 = new QueueingSpanExporter({
      queueDir: dir,
      exporter: first.exporter,
      idlePollMs: 10,
      baseBackoffMs: 5,
      maxBackoffMs: 20,
      autostart: false,
    });
    exporters.push(qe1);

    const span = makeSpan();
    await qe1.export([span]);
    await qe1.dispose();
    exporters.pop(); // already disposed

    // Simulate restart: backend now healthy, new exporter over same queue dir.
    const second = scriptedExporter([{ ok: true, acceptedSpanCount: 1, retryable: false }]);
    const qe2 = track(
      new QueueingSpanExporter({
        queueDir: dir,
        exporter: second.exporter,
        idlePollMs: 10,
        baseBackoffMs: 5,
        maxBackoffMs: 20,
      }),
    );

    await waitFor(() => qe2.stats().exportedSpans === 1);
    expect(qe2.stats().pendingRecords).toBe(0);
  });
});

describe("queue durability and accounting fixes", () => {
  const dirs: string[] = [];
  const exporters: QueueingSpanExporter[] = [];
  afterEach(async () => {
    while (exporters.length) {
      await exporters.pop()!.dispose();
    }
    while (dirs.length) {
      rmSync(dirs.pop()!, { recursive: true, force: true });
    }
  });

  it("persists dropped counts across restart", () => {
    const dir = tmpDir();
    dirs.push(dir);
    const first = new DiskQueue({ dir, maxPendingRecords: 1 });
    const res = first.enqueue([makeSpan(), makeSpan(), makeSpan()]);
    expect(res.dropped).toBe(2);
    first.close();

    const second = new DiskQueue({ dir, maxPendingRecords: 1 });
    expect(second.stats().droppedRecords).toBe(2);
    expect(second.stats().pendingRecords).toBe(1);
    second.close();
  });

  it("reports duplicates separately so they are not counted as failures", async () => {
    const dir = tmpDir();
    dirs.push(dir);
    const qe = new QueueingSpanExporter({
      queueDir: dir,
      exporter: {
        name: "noop",
        async export(spans) {
          return { ok: true, acceptedSpanCount: spans.length, retryable: false };
        },
      },
      autostart: false,
    });
    exporters.push(qe);

    const span = makeSpan();
    const first = await qe.export([span]);
    expect(first).toMatchObject({ ok: true, acceptedSpanCount: 1, duplicateSpanCount: 0 });

    const second = await qe.export([span]);
    expect(second).toMatchObject({ ok: true, acceptedSpanCount: 0, duplicateSpanCount: 1 });

    const { HealthTracker } = await import("@agenttrace/daemon");
    const health = new HealthTracker();
    health.recordExportResult(second, 1);
    expect(health.snapshot().failedExportSpans).toBe(0);
    expect(health.snapshot().exportedSpans).toBe(0);
  });

  it("does not dead-letter the whole batch on partial rejection", async () => {
    const dir = tmpDir();
    dirs.push(dir);
    const exporter: SpanExporter = {
      name: "partial",
      async export(spans) {
        return {
          ok: false,
          acceptedSpanCount: Math.max(1, spans.length - 1),
          rejectedSpanCount: 1,
          retryable: false,
          partialRejection: true,
          error: `rejected 1 of ${spans.length}`,
        };
      },
    };
    const qe = new QueueingSpanExporter({
      queueDir: dir,
      exporter,
      idlePollMs: 10,
      baseBackoffMs: 5,
      maxBackoffMs: 20,
    });
    exporters.push(qe);

    await qe.export([makeSpan(), makeSpan()]);
    await waitFor(() => qe.stats().pendingRecords === 0);
    expect(qe.stats().deadLetteredByExporter).toBe(0);
    expect(qe.stats().deadLetteredRecords).toBe(0);
  });

  it("wakes the pump on export instead of waiting for idlePollMs", async () => {
    const dir = tmpDir();
    dirs.push(dir);
    const qe = new QueueingSpanExporter({
      queueDir: dir,
      exporter: {
        name: "healthy",
        async export(spans) {
          return { ok: true, acceptedSpanCount: spans.length, retryable: false };
        },
      },
      idlePollMs: 10_000,
    });
    exporters.push(qe);

    await new Promise((r) => setTimeout(r, 20));
    await qe.export([makeSpan()]);
    await waitFor(() => qe.stats().exportedSpans === 1, 1_500);
    expect(qe.stats().exportedSpans).toBe(1);
  });
});
