import {
  createEmptyCoverageSummary,
  recordCoverage,
  type CoverageSummary,
  type ExportResult,
} from "@agenttrace/core";
import { DEFAULT_PRIVACY_POLICY } from "@agenttrace/privacy";

export interface HealthSnapshot {
  status: "ok";
  uptimeMs: number;
  privacyPolicyVersion: string;
  receivedSpans: number;
  rejectedInvalidSpans: number;
  rejectedPrivacySpans: number;
  redactedAttributeCount: number;
  sanitizedFieldCount: number;
  exportedSpans: number;
  failedExportSpans: number;
  lastExportOutcome: {
    ok: boolean;
    statusCode?: number | undefined;
    retryable: boolean;
    error?: string | undefined;
    at: string;
  } | null;
  coverage: CoverageSummary;
  /** Present when the configured exporter exposes a `stats()` method. */
  exporterStats?: unknown;
}

export class HealthTracker {
  private readonly startedAtMs = Date.now();
  private readonly privacyPolicyVersion: string;
  private receivedSpans = 0;
  private rejectedInvalidSpans = 0;
  private rejectedPrivacySpans = 0;
  private redactedAttributeCount = 0;
  private sanitizedFieldCount = 0;
  private exportedSpans = 0;
  private failedExportSpans = 0;
  private lastExportOutcome: HealthSnapshot["lastExportOutcome"] = null;
  private readonly coverage = createEmptyCoverageSummary();

  constructor(options: { privacyPolicyVersion?: string } = {}) {
    this.privacyPolicyVersion =
      options.privacyPolicyVersion ?? DEFAULT_PRIVACY_POLICY.version;
  }

  recordReceived(count: number): void {
    this.receivedSpans += count;
  }

  recordInvalid(count: number): void {
    this.rejectedInvalidSpans += count;
  }

  recordPrivacyRejection(count: number): void {
    this.rejectedPrivacySpans += count;
  }

  recordPrivacyTransformations(redactedCount: number, sanitizedCount: number): void {
    this.redactedAttributeCount += redactedCount;
    this.sanitizedFieldCount += sanitizedCount;
  }

  recordCoverageLevel(level: keyof CoverageSummary): void {
    recordCoverage(this.coverage, level);
  }

  recordExportResult(result: ExportResult, attemptedCount: number): void {
    this.exportedSpans += result.acceptedSpanCount;
    // Duplicates are accepted (already queued/exported), not failures.
    const acceptedCount = result.acceptedSpanCount + (result.duplicateSpanCount ?? 0);
    const failedCount = Math.max(0, attemptedCount - acceptedCount);
    this.failedExportSpans += failedCount;
    this.lastExportOutcome = {
      ok: result.ok,
      retryable: result.retryable,
      at: new Date().toISOString(),
      ...(result.statusCode !== undefined ? { statusCode: result.statusCode } : {}),
      ...(result.error !== undefined ? { error: result.error } : {}),
    };
  }

  snapshot(): HealthSnapshot {
    return {
      status: "ok",
      uptimeMs: Date.now() - this.startedAtMs,
      privacyPolicyVersion: this.privacyPolicyVersion,
      receivedSpans: this.receivedSpans,
      rejectedInvalidSpans: this.rejectedInvalidSpans,
      rejectedPrivacySpans: this.rejectedPrivacySpans,
      redactedAttributeCount: this.redactedAttributeCount,
      sanitizedFieldCount: this.sanitizedFieldCount,
      exportedSpans: this.exportedSpans,
      failedExportSpans: this.failedExportSpans,
      lastExportOutcome: this.lastExportOutcome,
      coverage: { ...this.coverage },
    };
  }
}
