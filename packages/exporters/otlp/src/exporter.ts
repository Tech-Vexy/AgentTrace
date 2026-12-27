import {
  toOtlpExportRequest,
  type AgentSpan,
  type ExportResult,
  type SpanExporter,
} from "@agenttrace/core";
import {
  resolveOtlpConfig,
  type OtlpExporterConfigInput,
  type ResolvedOtlpExporterConfig,
} from "./config.js";

export function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 429 || (status >= 500 && status <= 599);
}

/**
 * Exports canonical AgentTrace spans to any OTLP/HTTP traces endpoint
 * (Jaeger, Tempo, a local mock collector, etc.). Unlike the Sentry exporter,
 * no vendor-specific auth header is added; use `headers` for collectors that
 * require authentication.
 */
export class OtlpHttpExporter implements SpanExporter {
  readonly name = "otlp-http";
  private readonly config: ResolvedOtlpExporterConfig;

  constructor(config: OtlpExporterConfigInput) {
    this.config = resolveOtlpConfig(config);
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
    });

    try {
      const response = await fetch(this.config.endpoint, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...this.config.headers,
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(this.config.timeoutMs),
      });

      if (!response.ok) {
        const errorText = await response.text().catch(() => "");
        return {
          ok: false,
          acceptedSpanCount: 0,
          statusCode: response.status,
          retryable: isRetryableStatus(response.status),
          error: errorText
            ? `OTLP export failed with HTTP ${response.status}: ${errorText.slice(0, 200)}`
            : `OTLP export failed with HTTP ${response.status}`,
        };
      }

      // OTLP/HTTP collectors may report partial success in a JSON body.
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
          ? { error: `Collector rejected ${rejectedSpanCount} of ${spans.length} spans` }
          : {}),
      };
    } catch (error) {
      const rawMessage = error instanceof Error ? error.message : String(error);
      return {
        ok: false,
        acceptedSpanCount: 0,
        retryable: true,
        error: `OTLP request error: ${rawMessage}`,
      };
    }
  }
}
