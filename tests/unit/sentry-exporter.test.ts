import { afterEach, describe, expect, it, vi } from "vitest";
import { SpanKind, generateSpanId, generateTraceId, type AgentSpan } from "@agenttrace/core";
import {
  SentryOtlpExporter,
  isRetryableStatus,
  parseSentryDsn,
  redactKey,
} from "@agenttrace/exporter-sentry";

function makeSpan(): AgentSpan {
  return {
    traceId: generateTraceId(),
    spanId: generateSpanId(),
    name: "chat",
    startTimeUnixNano: "1700000000000000000",
    endTimeUnixNano: "1700000001000000000",
    kind: SpanKind.CLIENT,
    attributes: {},
    provenance: { coverage: "direct", source: "unit-test" },
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("Sentry DSN parsing", () => {
  it("accepts https DSNs, including subpath prefixes, and loopback http", () => {
    expect(parseSentryDsn("https://key@o1.ingest.sentry.io/42")).toMatchObject({
      endpoint: "https://o1.ingest.sentry.io/api/42/integration/otlp/v1/traces",
      publicKey: "key",
      projectId: "42",
    });
    expect(parseSentryDsn("https://key@host/subpath/123").endpoint).toBe(
      "https://host/subpath/api/123/integration/otlp/v1/traces",
    );
    expect(() => parseSentryDsn("http://key@localhost:9000/1")).not.toThrow();
  });

  it("rejects insecure non-loopback DSNs and missing keys or project ids", () => {
    expect(() => parseSentryDsn("http://key@example.com/1")).toThrow(/https/i);
    expect(() => parseSentryDsn("https://example.com/1")).toThrow(/public key/i);
    expect(() => parseSentryDsn("https://key@example.com/")).toThrow(/project/i);
  });
});

describe("Sentry exporter behavior", () => {
  it("redacts the public key and classifies retryable statuses", () => {
    expect(redactKey("error for key123", "key123")).toBe("error for [REDACTED_KEY]");
    expect(isRetryableStatus(408)).toBe(true);
    expect(isRetryableStatus(429)).toBe(true);
    expect(isRetryableStatus(503)).toBe(true);
    expect(isRetryableStatus(400)).toBe(false);
  });

  it("surfaces partialSuccess rejections as a non-retryable partial rejection", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ partialSuccess: { rejectedSpans: "1" } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })),
    );
    const exporter = new SentryOtlpExporter({ dsn: "https://key@o1.ingest.sentry.io/42" });
    const result = await exporter.export([makeSpan(), makeSpan()]);
    expect(result.ok).toBe(false);
    expect(result.retryable).toBe(false);
    expect(result.acceptedSpanCount).toBe(1);
    expect(result.rejectedSpanCount).toBe(1);
    expect(result.partialRejection).toBe(true);
    expect(result.error).toMatch(/rejected 1 of 2/i);
  });

  it("classifies HTTP failures and network errors for retry", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("server error", { status: 503 })),
    );
    const exporter = new SentryOtlpExporter({ dsn: "https://key@o1.ingest.sentry.io/42" });
    const retryable = await exporter.export([makeSpan()]);
    expect(retryable.ok).toBe(false);
    expect(retryable.retryable).toBe(true);
    expect(retryable.statusCode).toBe(503);

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("boom with key");
      }),
    );
    const network = await exporter.export([makeSpan()]);
    expect(network.ok).toBe(false);
    expect(network.retryable).toBe(true);
    expect(network.error).not.toContain("key");
  });
});
