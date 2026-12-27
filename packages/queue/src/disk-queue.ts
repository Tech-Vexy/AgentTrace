import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import { AgentSpanSchema, writeFileAtomic, type AgentSpan } from "@agenttrace/core";

export const DEFAULT_MAX_PENDING_RECORDS = 10_000;
export const DEFAULT_MAX_QUEUE_BYTES = 64 * 1024 * 1024; // 64 MiB
export const DEFAULT_MAX_DEDUP_ENTRIES = 20_000;
export const DEFAULT_MAX_RECORD_BYTES = 256 * 1024; // 256 KiB per span
const STATE_FLUSH_DELAY_MS = 50;

export interface DiskQueueOptions {
  /** Queue root directory. Created with 0700 if missing. */
  dir: string;
  /** Maximum number of pending span records. Oldest are dropped beyond this. */
  maxPendingRecords?: number | undefined;
  /** Maximum total bytes of pending records. Oldest are dropped beyond this. */
  maxQueueBytes?: number | undefined;
  /** Bound on the deduplication key cache. */
  maxDedupEntries?: number | undefined;
  /** Spans whose serialized record exceeds this are rejected. */
  maxRecordBytes?: number | undefined;
}

export interface EnqueueResult {
  enqueued: number;
  /** Spans skipped because an identical traceId+spanId is already known. */
  duplicates: number;
  /** Spans rejected for schema violations or excessive size. */
  rejected: number;
  /** Pending records evicted to enforce queue bounds. */
  dropped: number;
}

export interface QueuedRecord {
  id: string;
  seq: number;
  attempts: number;
  enqueuedAt: string;
  span: AgentSpan;
}

export interface DiskQueueStats {
  pendingRecords: number;
  pendingBytes: number;
  deadLetteredRecords: number;
  droppedRecords: number;
  dedupEntries: number;
}

interface PendingEntry {
  id: string;
  seq: number;
  attempts: number;
  enqueuedAt: string;
  span: AgentSpan;
  file: string;
  sizeBytes: number;
}

interface QueueStateFile {
  nextSeq: number;
  dedup: string[];
  droppedCount: number;
}

interface RecordFile {
  v: 1;
  id: string;
  seq: number;
  attempts: number;
  enqueuedAt: string;
  span: unknown;
}

function dedupKey(span: AgentSpan): string {
  return `${span.traceId}:${span.spanId}`;
}

function padSeq(seq: number): string {
  return String(seq).padStart(12, "0");
}

function isRecordFile(value: unknown): value is RecordFile {
  if (!value || typeof value !== "object") {
    return false;
  }
  const rec = value as RecordFile;
  return (
    rec.v === 1 &&
    typeof rec.id === "string" &&
    rec.id.length > 0 &&
    Number.isInteger(rec.seq) &&
    rec.seq > 0 &&
    Number.isInteger(rec.attempts) &&
    rec.attempts >= 0 &&
    typeof rec.enqueuedAt === "string"
  );
}

/**
 * Persistent on-disk queue for canonical AgentSpans (plan §8).
 *
 * - Each pending span is one JSON record file under `<dir>/pending/`,
 *   written atomically (tmp file + rename) so a crash cannot leave a
 *   half-written record.
 * - Permanently invalid or exhausted records are moved to `<dir>/dead/`.
 * - Delivery is at-least-once: records stay on disk until `ack()` removes
 *   them, so a crash between dequeue and ack re-exports the batch.
 * - Bounded by record count and total bytes; the oldest pending records are
 *   dropped first and counted in `droppedRecords`.
 */
export class DiskQueue {
  private readonly dir: string;
  private readonly pendingDir: string;
  private readonly deadDir: string;
  private readonly statePath: string;
  private readonly maxPendingRecords: number;
  private readonly maxQueueBytes: number;
  private readonly maxDedupEntries: number;
  private readonly maxRecordBytes: number;

  private readonly entries = new Map<string, PendingEntry>();
  private readonly dedupSet = new Set<string>();
  private nextSeq = 1;
  private droppedCount = 0;
  private totalBytes = 0;
  private closed = false;
  private stateDirty = false;
  private stateTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(options: DiskQueueOptions) {
    this.dir = options.dir;
    this.pendingDir = path.join(this.dir, "pending");
    this.deadDir = path.join(this.dir, "dead");
    this.statePath = path.join(this.dir, "state.json");
    this.maxPendingRecords = options.maxPendingRecords ?? DEFAULT_MAX_PENDING_RECORDS;
    this.maxQueueBytes = options.maxQueueBytes ?? DEFAULT_MAX_QUEUE_BYTES;
    this.maxDedupEntries = options.maxDedupEntries ?? DEFAULT_MAX_DEDUP_ENTRIES;
    this.maxRecordBytes = options.maxRecordBytes ?? DEFAULT_MAX_RECORD_BYTES;

    mkdirSync(this.pendingDir, { recursive: true, mode: 0o700 });
    mkdirSync(this.deadDir, { recursive: true, mode: 0o700 });

    this.loadState();
    this.recoverPending();
    if (this.stateDirty) {
      this.flushState();
    }
  }

  private loadState(): void {
    if (!existsSync(this.statePath)) {
      return;
    }
    try {
      const raw = JSON.parse(readFileSync(this.statePath, "utf8")) as Partial<QueueStateFile>;
      if (typeof raw.nextSeq === "number" && raw.nextSeq > 0) {
        this.nextSeq = raw.nextSeq;
      }
      if (typeof raw.droppedCount === "number" && raw.droppedCount >= 0) {
        this.droppedCount = raw.droppedCount;
      }
      if (Array.isArray(raw.dedup)) {
        for (const key of raw.dedup) {
          if (typeof key === "string" && key.length > 0) {
            this.rememberDedup(key);
          }
        }
      }
    } catch {
      // A corrupt state file must not prevent recovery; pending records on
      // disk are still authoritative and dedup is rebuilt from them below.
    }
  }

  private recoverPending(): void {
    let files: string[];
    try {
      files = readdirSync(this.pendingDir).filter((f) => f.endsWith(".json"));
    } catch {
      return;
    }

    for (const file of files) {
      const filePath = path.join(this.pendingDir, file);
      let record: RecordFile | null = null;
      try {
        const parsed: unknown = JSON.parse(readFileSync(filePath, "utf8"));
        if (isRecordFile(parsed)) {
          record = parsed;
        }
      } catch {
        record = null;
      }

      if (!record) {
        this.deadLetterFile(filePath, file);
        continue;
      }

      const spanResult = AgentSpanSchema.safeParse(record.span);
      if (!spanResult.success) {
        this.deadLetterFile(filePath, file);
        continue;
      }

      const span = spanResult.data;
      const sizeBytes = statSync(filePath).size;
      this.entries.set(record.id, {
        id: record.id,
        seq: record.seq,
        attempts: record.attempts,
        enqueuedAt: record.enqueuedAt,
        span,
        file: filePath,
        sizeBytes,
      });
      this.totalBytes += sizeBytes;
      this.rememberDedup(dedupKey(span));
      if (record.seq >= this.nextSeq) {
        this.nextSeq = record.seq + 1;
      }
    }

    this.enforceBounds();
  }

  private deadLetterFile(filePath: string, fileName: string): void {
    try {
      renameSync(filePath, path.join(this.deadDir, fileName));
    } catch {
      rmSync(filePath, { force: true });
    }
  }

  private rememberDedup(key: string): void {
    if (this.dedupSet.has(key)) {
      // Refresh insertion order so it is not evicted before newer keys.
      this.dedupSet.delete(key);
      this.dedupSet.add(key);
      return;
    }
    this.dedupSet.add(key);
    while (this.dedupSet.size > this.maxDedupEntries) {
      const oldest = this.dedupSet.values().next().value;
      if (oldest === undefined) {
        break;
      }
      this.dedupSet.delete(oldest);
    }
  }

  private persistState(): void {
    const state: QueueStateFile = {
      nextSeq: this.nextSeq,
      dedup: [...this.dedupSet],
      droppedCount: this.droppedCount,
    };
    writeFileAtomic(this.statePath, `${JSON.stringify(state)}\n`);
    this.stateDirty = false;
  }

  private markStateDirty(): void {
    this.stateDirty = true;
    if (this.stateTimer === null && !this.closed) {
      this.stateTimer = setTimeout(() => {
        this.stateTimer = null;
        if (this.stateDirty && !this.closed) {
          this.persistState();
        }
      }, STATE_FLUSH_DELAY_MS);
      this.stateTimer.unref?.();
    }
  }

  private flushState(): void {
    if (this.stateTimer !== null) {
      clearTimeout(this.stateTimer);
      this.stateTimer = null;
    }
    if (this.stateDirty) {
      this.persistState();
    }
  }

  private writeRecord(entry: PendingEntry): void {
    const record: RecordFile = {
      v: 1,
      id: entry.id,
      seq: entry.seq,
      attempts: entry.attempts,
      enqueuedAt: entry.enqueuedAt,
      span: entry.span,
    };
    writeFileAtomic(entry.file, `${JSON.stringify(record)}\n`);
  }

  private recordPath(id: string, seq: number): string {
    return path.join(this.pendingDir, `${padSeq(seq)}-${id}.json`);
  }

  /**
   * Adds spans to the queue. Idempotent per `traceId`+`spanId`: duplicates
   * already known (pending, recently acked, or dead-lettered within the dedup
   * window) are skipped. Never throws for individual bad spans; they are
   * counted as `rejected`.
   */
  enqueue(spans: readonly AgentSpan[]): EnqueueResult {
    this.assertOpen();
    const result: EnqueueResult = { enqueued: 0, duplicates: 0, rejected: 0, dropped: 0 };

    for (const raw of spans) {
      const parsed = AgentSpanSchema.safeParse(raw);
      if (!parsed.success) {
        result.rejected += 1;
        continue;
      }
      const span = parsed.data;
      const key = dedupKey(span);
      const id = key.replace(":", "-");

      if (this.dedupSet.has(key)) {
        result.duplicates += 1;
        continue;
      }

      const enqueuedAt = new Date().toISOString();
      const serialized = JSON.stringify({
        v: 1 as const,
        id,
        seq: this.nextSeq,
        attempts: 0,
        enqueuedAt,
        span,
      });
      if (Buffer.byteLength(serialized, "utf8") > this.maxRecordBytes) {
        result.rejected += 1;
        continue;
      }

      const seq = this.nextSeq;
      this.nextSeq += 1;
      const file = this.recordPath(id, seq);
      const sizeBytes = Buffer.byteLength(serialized, "utf8") + 1;

      writeFileAtomic(file, `${serialized}\n`);

      this.entries.set(id, {
        id,
        seq,
        attempts: 0,
        enqueuedAt,
        span,
        file,
        sizeBytes,
      });
      this.totalBytes += sizeBytes;
      this.rememberDedup(key);
      result.enqueued += 1;
    }

    result.dropped = this.enforceBounds();
    this.markStateDirty();
    // Persist immediately when bounds were hit or on the very first write;
    // otherwise coalesce high-rate state writes in the background.
    if (result.dropped > 0 || !existsSync(this.statePath)) {
      this.flushState();
    }
    return result;
  }

  /**
   * Returns up to `limit` pending records in enqueue order. Records remain on
   * disk until `ack`, `requeue`, or `deadLetter` — dequeue is a read, not a
   * destructive claim.
   */
  dequeueBatch(limit: number): QueuedRecord[] {
    this.assertOpen();
    const ordered = [...this.entries.values()].sort((a, b) => a.seq - b.seq);
    return ordered.slice(0, Math.max(0, limit)).map((entry) => ({
      id: entry.id,
      seq: entry.seq,
      attempts: entry.attempts,
      enqueuedAt: entry.enqueuedAt,
      span: entry.span,
    }));
  }

  /** Removes records after successful export. */
  ack(ids: readonly string[]): void {
    this.assertOpen();
    let changed = false;
    for (const id of ids) {
      const entry = this.entries.get(id);
      if (!entry) {
        continue;
      }
      rmSync(entry.file, { force: true });
      this.entries.delete(id);
      this.totalBytes -= entry.sizeBytes;
      changed = true;
    }
    if (changed) {
      this.markStateDirty();
    }
  }

  /**
   * Returns records to the pending set with `attempts` incremented. The record
   * file is rewritten atomically so attempts survive restarts.
   */
  requeue(ids: readonly string[]): void {
    this.assertOpen();
    let changed = false;
    for (const id of ids) {
      const entry = this.entries.get(id);
      if (!entry) {
        continue;
      }
      entry.attempts += 1;
      this.writeRecord(entry);
      changed = true;
    }
    if (changed) {
      this.markStateDirty();
    }
  }

  /** Moves records to the dead-letter directory with a reason sidecar note. */
  deadLetter(ids: readonly string[], reason?: string): number {
    this.assertOpen();
    let moved = 0;
    for (const id of ids) {
      const entry = this.entries.get(id);
      if (!entry) {
        continue;
      }
      const fileName = path.basename(entry.file);
      const deadPath = path.join(this.deadDir, fileName);
      try {
        if (reason) {
          writeFileAtomic(`${deadPath}.reason`, `${reason}\n`);
        }
        renameSync(entry.file, deadPath);
      } catch {
        rmSync(entry.file, { force: true });
      }
      this.entries.delete(id);
      this.totalBytes -= entry.sizeBytes;
      moved += 1;
    }
    if (moved > 0) {
      this.markStateDirty();
    }
    return moved;
  }

  /** Attempts of a pending record, or undefined if unknown. */
  attemptsOf(id: string): number | undefined {
    return this.entries.get(id)?.attempts;
  }

  private enforceBounds(): number {
    let dropped = 0;
    const ordered = [...this.entries.values()].sort((a, b) => a.seq - b.seq);
    for (const entry of ordered) {
      if (
        this.entries.size <= this.maxPendingRecords &&
        this.totalBytes <= this.maxQueueBytes
      ) {
        break;
      }
      rmSync(entry.file, { force: true });
      this.entries.delete(entry.id);
      this.totalBytes -= entry.sizeBytes;
      this.droppedCount += 1;
      dropped += 1;
    }
    if (dropped > 0) {
      this.markStateDirty();
    }
    return dropped;
  }

  stats(): DiskQueueStats {
    let deadLetteredRecords = 0;
    try {
      deadLetteredRecords = readdirSync(this.deadDir).filter(
        (f) => f.endsWith(".json") && !f.endsWith(".reason"),
      ).length;
    } catch {
      // dead dir missing is equivalent to zero dead letters
    }
    return {
      pendingRecords: this.entries.size,
      pendingBytes: this.totalBytes,
      deadLetteredRecords,
      droppedRecords: this.droppedCount,
      dedupEntries: this.dedupSet.size,
    };
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new Error("DiskQueue is closed");
    }
  }

  close(): void {
    if (this.closed) {
      return;
    }
    this.flushState();
    if (this.stateTimer !== null) {
      clearTimeout(this.stateTimer);
      this.stateTimer = null;
    }
    this.closed = true;
  }
}
