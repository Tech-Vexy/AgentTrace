import { randomBytes } from "node:crypto";
import { z } from "zod";

export const SpanKind = {
  UNSPECIFIED: 0,
  INTERNAL: 1,
  SERVER: 2,
  CLIENT: 3,
  PRODUCER: 4,
  CONSUMER: 5,
} as const;

export const SpanStatusCode = {
  UNSET: 0,
  OK: 1,
  ERROR: 2,
} as const;

export type CoverageLevel = "direct" | "enriched" | "inferred";

export const TRACE_ID_REGEX = /^[0-9a-f]{32}$/i;
export const SPAN_ID_REGEX = /^[0-9a-f]{16}$/i;
export const UNIX_NANO_REGEX = /^\d+$/;

const nonZeroHex = (len: number) =>
  z
    .string()
    .regex(new RegExp(`^[0-9a-f]{${len}}$`, "i"), `Must be a ${len}-char hex string`)
    .refine((val) => !/^0+$/.test(val), "Identifier must not be all zeros")
    .transform((val) => val.toLowerCase());

export const CoverageLevelSchema = z.enum(["direct", "enriched", "inferred"]);

export const SpanProvenanceSchema = z.object({
  coverage: CoverageLevelSchema,
  source: z.string().min(1),
  confidence: z.number().min(0).max(1).optional(),
});

export const SpanStatusSchema = z.object({
  code: z.number().int().min(0).max(2),
  message: z.string().optional(),
});

export const AgentSpanSchema = z.object({
  traceId: nonZeroHex(32),
  spanId: nonZeroHex(16),
  parentSpanId: nonZeroHex(16).optional(),
  name: z.string().min(1),
  startTimeUnixNano: z.string().regex(UNIX_NANO_REGEX, "Must be a nanosecond decimal string"),
  endTimeUnixNano: z.string().regex(UNIX_NANO_REGEX, "Must be a nanosecond decimal string").optional(),
  kind: z.number().int().min(0).max(5),
  status: SpanStatusSchema.optional(),
  attributes: z.record(z.unknown()),
  provenance: SpanProvenanceSchema,
});

export interface SpanProvenance {
  coverage: CoverageLevel;
  source: string;
  confidence?: number | undefined;
}

export interface SpanStatus {
  code: number;
  message?: string | undefined;
}

/**
 * Canonical OpenTelemetry-compatible GenAI span representation.
 */
export interface AgentSpan {
  traceId: string;
  spanId: string;
  parentSpanId?: string | undefined;
  name: string;
  startTimeUnixNano: string;
  endTimeUnixNano?: string | undefined;
  kind: number;
  status?: SpanStatus | undefined;
  attributes: Record<string, unknown>;
  provenance: SpanProvenance;
}

export interface ExportResult {
  ok: boolean;
  acceptedSpanCount: number;
  statusCode?: number | undefined;
  retryable: boolean;
  error?: string | undefined;
  rejectedSpanCount?: number | undefined;
  /** Spans that were already known and therefore not enqueued again. */
  duplicateSpanCount?: number | undefined;
  /** Some spans were accepted while others were permanently rejected. */
  partialRejection?: boolean | undefined;
}

/**
 * Backend-independent exporter interface.
 * Sentry is the initial implementation, not a permanent architectural dependency.
 */
export interface SpanExporter {
  readonly name: string;
  export(spans: readonly AgentSpan[]): Promise<ExportResult>;
  /**
   * Optional graceful shutdown hook. Implementations that buffer work
   * (e.g. `@agenttrace/queue`) should flush or persist pending state here.
   */
  dispose?(): Promise<void>;
  /**
   * Optional introspection hook exposing exporter/queue health metrics.
   * Surfaced through the daemon `/health` snapshot when present.
   */
  stats?(): unknown;
}

export function generateTraceId(): string {
  return randomBytes(16).toString("hex");
}

export function generateSpanId(): string {
  return randomBytes(8).toString("hex");
}

export function dateToUnixNano(date: Date | number): string {
  const ms = typeof date === "number" ? date : date.getTime();
  return (BigInt(Math.trunc(ms)) * 1_000_000n).toString();
}
