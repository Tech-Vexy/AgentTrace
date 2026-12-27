import type { AgentSpan, ExportResult, SpanExporter } from "@agenttrace/core";
import { computeBackoffMs } from "./backoff.js";
import { DiskQueue, type DiskQueueOptions, type DiskQueueStats } from "./disk-queue.js";

export const DEFAULT_EXPORT_BATCH_SIZE = 50;
export const DEFAULT_IDLE_POLL_MS = 250;
export const DEFAULT_BASE_BACKOFF_MS = 500;
export const DEFAULT_MAX_BACKOFF_MS = 30_000;
export const DEFAULT_MAX_ATTEMPTS = 10;

export interface QueueingExporterOptions {
  /**
   * Either an existing `DiskQueue` or options used to create one at
   * `<queueDir>/queue`.
   */
  queue?: DiskQueue | undefined;
  queueDir?: string | undefined;
  queueOptions?: DiskQueueOptions | undefined;
  /** Downstream exporter (e.g. SentryOtlpExporter). */
  exporter: SpanExporter;
  /** Maximum spans per export attempt. */
  batchSize?: number | undefined;
  /** Delay between drain attempts when the queue is empty. */
  idlePollMs?: number | undefined;
  /** First retry delay; doubles per consecutive failure up to maxBackoffMs. */
  baseBackoffMs?: number | undefined;
  maxBackoffMs?: number | undefined;
  /** Attempts before a record is dead-lettered. */
  maxAttempts?: number | undefined;
  /** Start the background drain loop immediately. Default true. */
  autostart?: boolean | undefined;
}

export interface QueueingExporterStats extends DiskQueueStats {
  exportedSpans: number;
  failedExportAttempts: number;
  deadLetteredByExporter: number;
  consecutiveFailures: number;
  lastError: string | null;
  running: boolean;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * A `SpanExporter` decorator that persists spans to a `DiskQueue` before
 * attempting export (plan §8). `export()` returns as soon as spans are
 * durably queued, so upstream receivers stay fast and telemetry survives
 * backend outages. A background pump drains the queue with exponential
 * backoff and jitter, dead-letters permanently failing records, and resumes
 * pending work after restart.
 */
export class QueueingSpanExporter implements SpanExporter {
  readonly name: string;
  private readonly queue: DiskQueue;
  private readonly ownsQueue: boolean;
  private readonly exporter: SpanExporter;
  private readonly batchSize: number;
  private readonly idlePollMs: number;
  private readonly baseBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly maxAttempts: number;

  private pumpPromise: Promise<void> | null = null;
  private stopped = false;
  private wake: (() => void) | null = null;
  private exportedSpans = 0;
  private failedExportAttempts = 0;
  private deadLetteredByExporter = 0;
  private consecutiveFailures = 0;
  private lastError: string | null = null;

  constructor(options: QueueingExporterOptions) {
    if (options.queue) {
      this.queue = options.queue;
      this.ownsQueue = false;
    } else {
      const queueDir = options.queueDir ?? options.queueOptions?.dir;
      if (!queueDir) {
        throw new Error("QueueingSpanExporter requires `queue`, `queueDir`, or `queueOptions.dir`");
      }
      this.queue = new DiskQueue({ ...(options.queueOptions ?? {}), dir: queueDir });
      this.ownsQueue = true;
    }
    this.exporter = options.exporter;
    this.batchSize = options.batchSize ?? DEFAULT_EXPORT_BATCH_SIZE;
    this.idlePollMs = options.idlePollMs ?? DEFAULT_IDLE_POLL_MS;
    this.baseBackoffMs = options.baseBackoffMs ?? DEFAULT_BASE_BACKOFF_MS;
    this.maxBackoffMs = options.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS;
    this.maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
    this.name = `queueing(${this.exporter.name})`;

    if (options.autostart ?? true) {
      this.start();
    }
  }

  /** Enqueue spans durably; the background pump exports them. */
  async export(spans: readonly AgentSpan[]): Promise<ExportResult> {
    if (this.stopped) {
      return {
        ok: false,
        acceptedSpanCount: 0,
        retryable: true,
        error: "Queueing exporter is stopped",
      };
    }
    try {
      const result = this.queue.enqueue(spans);
      const problems: string[] = [];
      if (result.rejected > 0) {
        problems.push(`${result.rejected} span(s) rejected by queue validation`);
      }
      if (result.dropped > 0) {
        problems.push(`${result.dropped} pending record(s) dropped to enforce queue bounds`);
      }
      if (result.enqueued > 0) {
        // Wake the pump immediately instead of waiting for the idle poll.
        this.wake?.();
      }
      return {
        ok: true,
        acceptedSpanCount: result.enqueued,
        duplicateSpanCount: result.duplicates,
        retryable: false,
        ...(problems.length > 0 ? { error: problems.join("; ") } : {}),
      };
    } catch (error) {
      return {
        ok: false,
        acceptedSpanCount: 0,
        retryable: true,
        error: `Queue enqueue failed: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }

  stats(): QueueingExporterStats {
    return {
      ...this.queue.stats(),
      exportedSpans: this.exportedSpans,
      failedExportAttempts: this.failedExportAttempts,
      deadLetteredByExporter: this.deadLetteredByExporter,
      consecutiveFailures: this.consecutiveFailures,
      lastError: this.lastError,
      running: this.pumpPromise !== null && !this.stopped,
    };
  }

  /** Idempotently starts the drain loop. */
  start(): void {
    if (this.pumpPromise !== null || this.stopped) {
      return;
    }
    this.stopped = false;
    this.pumpPromise = this.pumpLoop()
      .catch((error: unknown) => {
        this.lastError = `pump loop failed: ${error instanceof Error ? error.message : String(error)}`;
      })
      .finally(() => {
        this.pumpPromise = null;
      });
  }

  /**
   * Stops the drain loop and releases the queue if owned. Pending records
   * remain on disk and are recovered by the next `DiskQueue` on the same
   * directory.
   */
  async dispose(): Promise<void> {
    this.stopped = true;
    this.wake?.();
    if (this.pumpPromise) {
      await this.pumpPromise;
    }
    if (this.ownsQueue) {
      this.queue.close();
    }
  }

  private async interruptibleSleep(ms: number): Promise<void> {
    if (ms <= 0) {
      return;
    }
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        this.wake = null;
        resolve();
      }, ms);
      this.wake = () => {
        clearTimeout(timer);
        this.wake = null;
        resolve();
      };
    });
  }

  private async pumpLoop(): Promise<void> {
    while (!this.stopped) {
      const batch = this.queue.dequeueBatch(this.batchSize);
      if (batch.length === 0) {
        await this.interruptibleSleep(this.idlePollMs);
        continue;
      }

      let result: ExportResult;
      try {
        result = await this.exporter.export(batch.map((r) => r.span));
      } catch (error) {
        // A throwing exporter is a retryable transport failure, not a reason
        // to kill the pump loop.
        result = {
          ok: false,
          acceptedSpanCount: 0,
          retryable: true,
          error: `Exporter threw: ${error instanceof Error ? error.message : String(error)}`,
        };
      }

      if (result.ok) {
        this.queue.ack(batch.map((r) => r.id));
        this.exportedSpans += result.acceptedSpanCount;
        this.consecutiveFailures = 0;
        this.lastError = result.error ?? null;
        continue;
      }

      this.failedExportAttempts += 1;
      this.consecutiveFailures += 1;
      this.lastError = result.error ?? `export failed (retryable=${result.retryable})`;

      if (!result.retryable) {
        // Partial rejection: the backend accepted some spans and permanently
        // rejected others. Isolate the rejected records one by one so one bad
        // span cannot dead-letter the whole accepted batch.
        if ((result.partialRejection || result.acceptedSpanCount > 0) && batch.length > 1) {
          await this.exportIndividually(batch);
          continue;
        }
        // Permanent rejection: nothing retrying will fix it.
        this.deadLetteredByExporter += this.queue.deadLetter(
          batch.map((r) => r.id),
          result.error ?? "non-retryable export failure",
        );
        continue;
      }

      const retryIds: string[] = [];
      const exhaustedIds: string[] = [];
      for (const record of batch) {
        // attempts is 0-based on disk; this failure is attempt attempts+1.
        if (record.attempts + 1 >= this.maxAttempts) {
          exhaustedIds.push(record.id);
        } else {
          retryIds.push(record.id);
        }
      }
      if (retryIds.length > 0) {
        this.queue.requeue(retryIds);
      }
      if (exhaustedIds.length > 0) {
        this.deadLetteredByExporter += this.queue.deadLetter(
          exhaustedIds,
          `exhausted ${this.maxAttempts} export attempts: ${this.lastError}`,
        );
      }

      const backoff = computeBackoffMs(
        this.consecutiveFailures,
        this.baseBackoffMs,
        this.maxBackoffMs,
      );
      await this.interruptibleSleep(backoff);
    }
  }

  private async exportIndividually(
    batch: readonly { id: string; span: AgentSpan }[],
  ): Promise<void> {
    if (batch.length > 1) {
      // Split the batch and process each half independently.
      const mid = Math.ceil(batch.length / 2);
      await this.exportIndividually(batch.slice(0, mid));
      await this.exportIndividually(batch.slice(mid));
      return;
    }
    const id = batch[0]!.id;
    const span = batch[0]!.span;
    let result: ExportResult;
    try {
      result = await this.exporter.export([span]);
    } catch (error) {
      result = {
        ok: false,
        acceptedSpanCount: 0,
        retryable: true,
        error: `Exporter threw: ${error instanceof Error ? error.message : String(error)}`,
      };
    }

    if (result.ok || (result.partialRejection && result.acceptedSpanCount > 0)) {
      this.queue.ack([id]);
      this.exportedSpans += Math.max(1, result.acceptedSpanCount);
      if (result.error) {
        this.lastError = result.error;
      }
      return;
    }
    if (result.retryable) {
      this.queue.requeue([id]);
      return;
    }
    this.deadLetteredByExporter += this.queue.deadLetter(
      [id],
      result.error ?? "non-retryable export failure",
    );
  }
}
