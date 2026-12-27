import { afterEach, describe, expect, it, vi } from "vitest";
import { SpanKind, generateSpanId, generateTraceId, type AgentSpan } from "@agenttrace/core";
import {
  OtlpHttpExporter,
  isRetryableStatus,
  resolveOtlpConfig,
} from "@agenttrace/exporter-otlp";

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

describe("OTLP endpoint resolution", () => {
  it("accepts https endpoints and loopback http endpoints", () => {
    expect(resolveOtlpConfig({ endpoint: "https://collector.example.com/v1/traces" }).endpoint).toBe(
      "https://collector.example.com/v1/traces",
    );
    expect(resolveOtlpConfig({ endpoint: "http://localhost:4318/v1/traces" }).endpoint).toBe(
      "http://localhost:4318/v1/traces",
    );
    expect(() => resolveOtlpConfig({ endpoint: "http://collector.example.com/v1/traces" })).toThrow(
      /https/i,
    );
    expect(() => resolveOtlpConfig({ endpoint: "not a url" })).toThrow(/invalid/i);
  });

  it("classifies retryable statuses", () => {
    expect(isRetryableStatus(408)).toBe(true);
    expect(isRetryableStatus(429)).toBe(true);
    expect(isRetryableStatus(503)).toBe(true);
    expect(isRetryableStatus(400)).toBe(false);
  });
});

describe("OtlpHttpExporter behavior", () => {
  it("posts an OTLP/HTTP JSON payload with configured headers", async () => {
    const fetchMock = vi.fn(
      async () => new Response("{}", { status: 200, headers: { "content-type": "application/json" } }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const exporter = new OtlpHttpExporter({
      endpoint: "http://localhost:4318/v1/traces",
      headers: { authorization: "Bearer token123" },
      serviceName: "test-service",
    });
    const result = await exporter.export([makeSpan()]);

    expect(result.ok).toBe(true);
    expect(result.acceptedSpanCount).toBe(1);

    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("http://localhost:4318/v1/traces");
    const headers = init.headers as Record<string, string>;
    expect(headers["content-type"]).toBe("application/json");
    expect(headers.authorization).toBe("Bearer token123");

    const body = JSON.parse(String(init.body)) as {
      resourceSpans: { scopeSpans: { spans: unknown[] }[]; resource: { attributes: { key: string; value: { stringValue?: string } }[] } }[];
    };
    const resourceAttrs = body.resourceSpans[0]!.resource.attributes;
    expect(resourceAttrs).toContainEqual({
      key: "service.name",
      value: { stringValue: "test-service" },
    });
    expect(body.resourceSpans[0]!.scopeSpans[0]!.spans).toHaveLength(1);
  });

  it("returns ok with zero accepted spans for empty batches without fetching", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const exporter = new OtlpHttpExporter({ endpoint: "https://collector.example.com/v1/traces" });
    const result = await exporter.export([]);
    expect(result.ok).toBe(true);
    expect(result.acceptedSpanCount).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("surfaces partialSuccess rejections as a non-retryable partial rejection", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ partialSuccess: { rejectedSpans: "1" } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })),
    );
    const exporter = new OtlpHttpExporter({ endpoint: "https://collector.example.com/v1/traces" });
    const result = await exporter.export([makeSpan(), makeSpan()]);
    expect(result.ok).toBe(false);
    expect(result.retryable).toBe(false);
    expect(result.acceptedSpanCount).toBe(1);
    expect(result.rejectedSpanCount).toBe(1);
    expect(result.partialRejection).toBe(true);
  });

  it("classifies HTTP failures and network errors for retry", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("server error", { status: 503 })),
    );
    const exporter = new OtlpHttpExporter({ endpoint: "https://collector.example.com/v1/traces" });
    const retryable = await exporter.export([makeSpan()]);
    expect(retryable.ok).toBe(false);
    expect(retryable.retryable).toBe(true);
    expect(retryable.statusCode).toBe(503);

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("boom");
      }),
    );
    const network = await exporter.export([makeSpan()]);
    expect(network.ok).toBe(false);
    expect(network.retryable).toBe(true);
    expect(network.error).toMatch(/request error/i);
  });
});
