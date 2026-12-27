import {
  toOtlpExportRequest,
  type AgentSpan,
  type ExportResult,
  type SpanExporter,
} from "@agenttrace/core";
import {
  resolveSentryConfig,
  type ResolvedSentryExporterConfig,
  type SentryExporterConfigInput,
} from "./config.js";

export function redactKey(text: string, publicKey: string): string {
  if (!publicKey) {
    return text;
  }
  return text.replaceAll(publicKey, "[REDACTED_KEY]");
}

export function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 429 || (status >= 500 && status <= 599);
}

/**
 * Exports canonical AgentTrace spans to Sentry's OTLP/HTTP traces endpoint.
 */
export class SentryOtlpExporter implements SpanExporter {
  readonly name = "sentry-otlp";
  private readonly config: ResolvedSentryExporterConfig;

  constructor(config: SentryExporterConfigInput) {
    this.config = resolveSentryConfig(config);
  }

  get endpoint(): string {
    return this.config.endpoint;
  }

  async export(spans: readonly AgentSpan[]): Promise<ExportResult> {
    if (spans.length === 0) {
      return {
        ok: true,
        acceptedSpanCount: 0,
        retryable: false,
      };
    }

    const payload = toOtlpExportRequest(spans, {
      serviceName: this.config.serviceName,
      serviceVersion: this.config.serviceVersion,
      inferSentryOp: true,
    });

    try {
      const response = await fetch(this.config.endpoint, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-sentry-auth": `sentry sentry_key=${this.config.publicKey}`,
          ...this.config.extraHeaders,
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(this.config.timeoutMs),
      });

      if (!response.ok) {
        const errorText = await response.text().catch(() => "");
        const summary = redactKey(errorText.slice(0, 200), this.config.publicKey);
        return {
          ok: false,
          acceptedSpanCount: 0,
          statusCode: response.status,
          retryable: isRetryableStatus(response.status),
          error: summary
            ? `Sentry OTLP export failed with HTTP ${response.status}: ${summary}`
            : `Sentry OTLP export failed with HTTP ${response.status}`,
        };
      }

      let rejectedSpanCount = 0;
      const responseText = await response.text().catch(() => "");
      if (responseText.trim().length > 0) {
        try {
          const body = JSON.parse(responseText) as {
            partialSuccess?: { rejectedSpans?: number | string };
          };
          const rawRejected = body.partialSuccess?.rejectedSpans;
          if (rawRejected !== undefined) {
            const parsed = Number(rawRejected);
            if (Number.isInteger(parsed) && parsed > 0) {
              rejectedSpanCount = parsed;
            }
          }
        } catch {
          // Non-JSON 2xx acknowledgement is accepted.
        }
      }

      const acceptedSpanCount = Math.max(0, spans.length - rejectedSpanCount);
      return {
        ok: rejectedSpanCount === 0,
        acceptedSpanCount,
        rejectedSpanCount,
        ...(rejectedSpanCount > 0 ? { partialRejection: true } : {}),
        statusCode: response.status,
        retryable: false,
        ...(rejectedSpanCount > 0
          ? { error: `Sentry rejected ${rejectedSpanCount} of ${spans.length} spans` }
          : {}),
      };
    } catch (error) {
      const rawMessage = error instanceof Error ? error.message : String(error);
      return {
        ok: false,
        acceptedSpanCount: 0,
        retryable: true,
        error: redactKey(`Sentry OTLP request error: ${rawMessage}`, this.config.publicKey),
      };
    }
  }
}
