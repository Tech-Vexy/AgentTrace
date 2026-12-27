import { describe, expect, it } from "vitest";
import {
  SpanKind,
  SpanStatusCode,
  fromOtlpExportRequest,
  inferGenAiProvider,
  inferSentryOp,
  normalizeTokenUsage,
  toOtlpExportRequest,
  type AgentSpan,
} from "@agenttrace/core";

const TRACE = "a".repeat(32);
const SPAN = "b".repeat(16);

function makeSpan(overrides: Partial<AgentSpan> = {}): AgentSpan {
  return {
    traceId: TRACE,
    spanId: SPAN,
    name: "chat",
    startTimeUnixNano: "1700000000000000000",
    endTimeUnixNano: "1700000001000000000",
    kind: SpanKind.CLIENT,
    status: { code: SpanStatusCode.OK },
    attributes: { "gen_ai.request.model": "claude-sonnet-4" },
    provenance: { coverage: "direct", source: "unit-test" },
    ...overrides,
  };
}

function otlpWithSpan(overrides: Record<string, unknown> = {}) {
  return {
    resourceSpans: [
      {
        resource: { attributes: [{ key: "service.name", value: { stringValue: "unit" } }] },
        scopeSpans: [
          {
            spans: [
              {
                traceId: TRACE,
                spanId: SPAN,
                name: "chat",
                startTimeUnixNano: "1700000000000000000",
                endTimeUnixNano: "1700000001000000000",
                kind: 3,
                ...overrides,
              },
            ],
          },
        ],
      },
    ],
  };
}

describe("OTLP conversion", () => {
  it("round-trips spans, attributes, and provenance", () => {
    const span = makeSpan({
      attributes: {
        "gen_ai.request.model": "gpt-5",
        "gen_ai.usage.input_tokens": 10,
        "gen_ai.operation.name": "invoke_agent",
      },
    });
    const payload = toOtlpExportRequest([span]);
    const parsed = fromOtlpExportRequest(payload);
    expect(parsed.errors).toEqual([]);
    expect(parsed.spans).toHaveLength(1);
    const out = parsed.spans[0]!;
    expect(out.traceId).toBe(TRACE);
    expect(out.spanId).toBe(SPAN);
    expect(out.kind).toBe(SpanKind.CLIENT);
    expect(out.status?.code).toBe(SpanStatusCode.OK);
    expect(out.attributes["gen_ai.request.model"]).toBe("gpt-5");
    expect(out.attributes["gen_ai.usage.input_tokens"]).toBe(10);
    expect(out.attributes["gen_ai.provider.name"]).toBe("openai");
    expect(out.attributes["sentry.op"]).toBe("gen_ai.invoke_agent");
    expect(out.provenance).toEqual({ coverage: "direct", source: "unit-test" });
  });

  it("accepts proto-JSON enum names for kind and status code", () => {
    const parsed = fromOtlpExportRequest(
      otlpWithSpan({ kind: "SPAN_KIND_SERVER", status: { code: "STATUS_CODE_ERROR" } }),
    );
    expect(parsed.errors).toEqual([]);
    expect(parsed.spans[0]!.kind).toBe(SpanKind.SERVER);
    expect(parsed.spans[0]!.status?.code).toBe(SpanStatusCode.ERROR);
  });

  it("reports invalid kind and status codes instead of silently coercing", () => {
    const badKind = fromOtlpExportRequest(otlpWithSpan({ kind: 99 }));
    expect(badKind.spans).toHaveLength(0);
    expect(badKind.errors.join(" ")).toMatch(/invalid kind/i);

    const badStatus = fromOtlpExportRequest(otlpWithSpan({ status: { code: 9 } }));
    expect(badStatus.spans).toHaveLength(0);
    expect(badStatus.errors.join(" ")).toMatch(/invalid status\.code/i);
  });

  it("rejects inverted timestamps and malformed scopeSpans/spans", () => {
    const inverted = fromOtlpExportRequest(
      otlpWithSpan({
        startTimeUnixNano: "1700000002000000000",
        endTimeUnixNano: "1700000001000000000",
      }),
    );
    expect(inverted.spans).toHaveLength(0);
    expect(inverted.errors.join(" ")).toMatch(/endTimeUnixNano before startTimeUnixNano/i);

    const badScopes = fromOtlpExportRequest({
      resourceSpans: [{ scopeSpans: "nope" }],
    });
    expect(badScopes.errors.join(" ")).toMatch(/scopeSpans must be an array/i);

    const badSpans = fromOtlpExportRequest({
      resourceSpans: [{ scopeSpans: [{ spans: {} }] }],
    });
    expect(badSpans.errors.join(" ")).toMatch(/spans must be an array/i);
  });
});

describe("GenAI inference and token normalization", () => {
  it("infers Sentry ops and providers", () => {
    expect(inferSentryOp("invoke_agent")).toBe("gen_ai.invoke_agent");
    expect(inferSentryOp("generate_content")).toBe("gen_ai.generate_content");
    expect(inferSentryOp("bad op")).toBeUndefined();
    expect(inferGenAiProvider("claude-sonnet")).toBe("anthropic");
    expect(inferGenAiProvider("gpt-5")).toBe("openai");
    expect(inferGenAiProvider("gemini-2.5")).toBe("google");
    expect(inferGenAiProvider("unknown-model")).toBeUndefined();
  });

  it("normalizes token usage without double counting or fabricating zeros", () => {
    const result = normalizeTokenUsage({
      inputTokens: 100,
      outputTokens: 20,
      cacheReadInputTokens: 30,
      reasoningOutputTokens: 5,
    });
    expect(result.attributes).toMatchObject({
      "gen_ai.usage.input_tokens": 100,
      "gen_ai.usage.output_tokens": 20,
      "gen_ai.usage.total_tokens": 120,
      "gen_ai.usage.cache_read.input_tokens": 30,
      "gen_ai.usage.reasoning.output_tokens": 5,
    });
    expect(normalizeTokenUsage({ inputTokens: -1 }).attributes).toEqual({});
    expect(normalizeTokenUsage({}).attributes).toEqual({});
  });
});
