import { createServer, type Server } from "node:http";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  GEN_AI_ATTRS,
  SENTRY_ATTRS,
  decodeAnyValue,
  normalizeTokenUsage,
  toOtlpExportRequest,
  type OtlpExportTraceServiceRequest,
} from "@agenttrace/core";
import { filterSpan, sanitizeErrorMessage, validatePrivacy } from "@agenttrace/privacy";
import { parseSentryDsn, SentryOtlpExporter } from "@agenttrace/exporter-sentry";
import { AgentTraceDaemon, loadOrCreateAuthToken } from "@agenttrace/daemon";
import { buildManualGenAiTraceWithSensitiveFields } from "../fixtures/manual-genai-span.js";

interface CapturedRequest {
  url: string;
  headers: Record<string, string | string[] | undefined>;
  body: OtlpExportTraceServiceRequest;
}

async function startMockOtlpCollector(
  respond: (req: CapturedRequest) => { status: number; body: unknown } = () => ({
    status: 200,
    body: { partialSuccess: {} },
  }),
): Promise<{
  url: string;
  captured: CapturedRequest[];
  close: () => Promise<void>;
}> {
  const captured: CapturedRequest[] = [];
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      const entry: CapturedRequest = {
        url: req.url ?? "/",
        headers: req.headers,
        body: JSON.parse(raw) as OtlpExportTraceServiceRequest,
      };
      captured.push(entry);
      const reply = respond(entry);
      const payload = JSON.stringify(reply.body);
      res.writeHead(reply.status, {
        "content-type": "application/json",
        "content-length": Buffer.byteLength(payload),
      });
      res.end(payload);
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Mock collector failed to bind");
  }

  return {
    url: `http://127.0.0.1:${addr.port}/api/42/integration/otlp/v1/traces`,
    captured,
    close: () => new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve()))),
  };
}

function kvToMap(
  attrs: Array<{ key: string; value: Record<string, unknown> }> | undefined,
): Record<string, unknown> {
  const map: Record<string, unknown> = {};
  for (const kv of attrs ?? []) {
    map[kv.key] = decodeAnyValue(kv.value);
  }
  return map;
}

describe("T-6 foundation: canonical schema, privacy, daemon, Sentry OTLP exporter", () => {
  const cleanupFns: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanupFns.length > 0) {
      const fn = cleanupFns.pop();
      if (fn) {
        await fn();
      }
    }
  });

  it("normalizes token usage without double-counting subsets or fabricating zeros", () => {
    const full = normalizeTokenUsage({
      inputTokens: 1000,
      outputTokens: 250,
      cacheReadInputTokens: 400,
      cacheCreationInputTokens: 100,
      reasoningOutputTokens: 80,
    });
    expect(full.warnings).toEqual([]);
    expect(full.attributes[GEN_AI_ATTRS.USAGE_TOTAL_TOKENS]).toBe(1250);
    expect(full.attributes[GEN_AI_ATTRS.USAGE_CACHE_READ_INPUT_TOKENS]).toBe(400);
    expect(full.attributes[GEN_AI_ATTRS.USAGE_REASONING_OUTPUT_TOKENS]).toBe(80);

    const partial = normalizeTokenUsage({ inputTokens: 500 });
    expect(partial.attributes[GEN_AI_ATTRS.USAGE_INPUT_TOKENS]).toBe(500);
    expect(partial.attributes[GEN_AI_ATTRS.USAGE_OUTPUT_TOKENS]).toBeUndefined();
    expect(partial.attributes[GEN_AI_ATTRS.USAGE_TOTAL_TOKENS]).toBeUndefined();

    const inconsistent = normalizeTokenUsage({
      inputTokens: 100,
      outputTokens: 50,
      cacheReadInputTokens: 200,
    });
    expect(inconsistent.warnings.length).toBeGreaterThan(0);
  });

  it("strips prohibited fields and sanitizes secrets/paths before validation", () => {
    const { rootSpan, toolSpan } = buildManualGenAiTraceWithSensitiveFields();

    const rootFiltered = filterSpan(rootSpan);
    expect(validatePrivacy(rootFiltered.span).valid).toBe(true);
    expect(rootFiltered.span.attributes["gen_ai.input.messages"]).toBeUndefined();
    expect(rootFiltered.span.attributes["gen_ai.output.messages"]).toBeUndefined();
    expect(rootFiltered.span.attributes["prompt"]).toBeUndefined();
    expect(rootFiltered.span.attributes["last_assistant_message"]).toBeUndefined();
    expect(rootFiltered.span.attributes["transcript"]).toBeUndefined();
    expect(rootFiltered.span.attributes["custom.unapproved.tag"]).toBeUndefined();
    expect(rootFiltered.span.attributes[GEN_AI_ATTRS.CONVERSATION_ID]).toBe("conv_manual_t6_001");
    expect(rootFiltered.span.attributes[GEN_AI_ATTRS.USAGE_TOTAL_TOKENS]).toBe(1550);
    expect(rootFiltered.report.deniedKeys).toContain("gen_ai.input.messages");
    expect(rootFiltered.report.unapprovedKeys).toContain("custom.unapproved.tag");

    const toolFiltered = filterSpan(toolSpan);
    expect(validatePrivacy(toolFiltered.span).valid).toBe(true);
    expect(toolFiltered.span.attributes["gen_ai.tool.call.arguments"]).toBeUndefined();
    expect(toolFiltered.span.attributes["gen_ai.tool.call.result"]).toBeUndefined();
    expect(toolFiltered.span.status?.message).not.toContain("sk-ant-secret");
    expect(toolFiltered.span.status?.message).not.toContain("/home/alice");
    expect(toolFiltered.span.status?.message).toContain("<home>");
    expect(toolFiltered.span.attributes["error.message"]).not.toContain("abc123def456");

    expect(sanitizeErrorMessage("API error token=mysecretvalue123")).toContain("[REDACTED]");
  });

  it("derives Sentry OTLP traces endpoint and public key from DSN", () => {
    const parsed = parseSentryDsn("https://pub123456@o42.ingest.us.sentry.io/987654");
    expect(parsed.endpoint).toBe(
      "https://o42.ingest.us.sentry.io/api/987654/integration/otlp/v1/traces",
    );
    expect(parsed.publicKey).toBe("pub123456");
    expect(parsed.projectId).toBe("987654");

    expect(() => parseSentryDsn("http://pub@ingest.sentry.io/1")).toThrow(/https/i);
  });

  it("runs the full T-6 pipeline: auth -> validate -> privacy filter -> mock Sentry OTLP collector", async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "agenttrace-t6-"));
    cleanupFns.push(() => rmSync(tmpDir, { recursive: true, force: true }));

    const tokenPath = path.join(tmpDir, "daemon.token");
    const discoveryPath = path.join(tmpDir, "daemon.json");
    const authToken = loadOrCreateAuthToken(tokenPath);
    const tokenMode = statSync(tokenPath).mode & 0o777;
    expect(tokenMode).toBe(0o600);

    const collector = await startMockOtlpCollector();
    cleanupFns.push(() => collector.close());

    const exporter = new SentryOtlpExporter({
      endpoint: collector.url,
      publicKey: "test_public_key_xyz",
    });

    const daemon = new AgentTraceDaemon({
      host: "127.0.0.1",
      port: 0,
      authToken,
      exporter,
      discoveryPath,
      tokenPath,
    });
    const addr = await daemon.start();
    cleanupFns.push(() => daemon.stop());

    const discovery = JSON.parse(readFileSync(discoveryPath, "utf8")) as {
      host: string;
      port: number;
    };
    expect(discovery.host).toBe("127.0.0.1");
    expect(discovery.port).toBe(addr.port);

    // 1. Unauthenticated requests must be rejected
    const unauthRes = await fetch(`${addr.url}/v1/traces`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ resourceSpans: [] }),
    });
    expect(unauthRes.status).toBe(401);

    const unauthHealth = await fetch(`${addr.url}/health`);
    expect(unauthHealth.status).toBe(401);

    // 2. Non-loopback host binding must be rejected
    expect(
      () => new AgentTraceDaemon({ host: "0.0.0.0", authToken, exporter }),
    ).toThrow(/127\.0\.0\.1/);

    // 3. Invalid payload returns 400
    const badRes = await fetch(`${addr.url}/v1/traces`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${authToken}`,
      },
      body: JSON.stringify({ notOtlp: true }),
    });
    expect(badRes.status).toBe(400);

    // 4. Send manual GenAI trace with sensitive payloads attached
    const fixture = buildManualGenAiTraceWithSensitiveFields();
    const otlpPayload = toOtlpExportRequest([fixture.rootSpan, fixture.toolSpan], {
      inferSentryOp: false, // verify exporter infers sentry.op
    });

    const ingestRes = await fetch(`${addr.url}/v1/traces`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${authToken}`,
      },
      body: JSON.stringify(otlpPayload),
    });
    expect(ingestRes.status).toBe(200);

    // 5. Verify mock Sentry collector received valid OTLP with x-sentry-auth & zero leaked data
    expect(collector.captured).toHaveLength(1);
    const sent = collector.captured[0]!;
    expect(sent.headers["x-sentry-auth"]).toBe("sentry sentry_key=test_public_key_xyz");

    const serializedSent = JSON.stringify(sent.body);
    expect(serializedSent).not.toContain("SUPER SECRET PROMPT");
    expect(serializedSent).not.toContain("SECRET RESPONSE");
    expect(serializedSent).not.toContain("do not export this prompt");
    expect(serializedSent).not.toContain("id_rsa");
    expect(serializedSent).not.toContain("PRIVATE KEY");
    expect(serializedSent).not.toContain("sk-ant-secret");
    expect(serializedSent).not.toContain("abc123def456");
    expect(serializedSent).not.toContain("/home/alice");
    expect(serializedSent).not.toContain("custom.unapproved.tag");

    const exportedSpans = sent.body.resourceSpans[0]?.scopeSpans?.[0]?.spans ?? [];
    expect(exportedSpans).toHaveLength(2);

    const root = exportedSpans.find((s) => s.spanId === fixture.rootSpan.spanId)!;
    const tool = exportedSpans.find((s) => s.spanId === fixture.toolSpan.spanId)!;
    expect(root.traceId).toBe(fixture.traceId);
    expect(tool.traceId).toBe(fixture.traceId);
    expect(tool.parentSpanId).toBe(root.spanId);

    const rootAttrs = kvToMap(root.attributes as Array<{ key: string; value: Record<string, unknown> }>);
    expect(rootAttrs[GEN_AI_ATTRS.CONVERSATION_ID]).toBe(fixture.conversationId);
    expect(rootAttrs[GEN_AI_ATTRS.USAGE_INPUT_TOKENS]).toBe(1200);
    expect(rootAttrs[GEN_AI_ATTRS.USAGE_OUTPUT_TOKENS]).toBe(350);
    expect(rootAttrs[GEN_AI_ATTRS.USAGE_TOTAL_TOKENS]).toBe(1550);
    expect(rootAttrs[GEN_AI_ATTRS.USAGE_CACHE_READ_INPUT_TOKENS]).toBe(400);
    expect(rootAttrs[SENTRY_ATTRS.OP]).toBe("gen_ai.invoke_agent");
    expect(rootAttrs["agenttrace.coverage"]).toBe("direct");

    const toolAttrs = kvToMap(tool.attributes as Array<{ key: string; value: Record<string, unknown> }>);
    expect(toolAttrs[GEN_AI_ATTRS.TOOL_NAME]).toBe("Bash");
    expect(toolAttrs[SENTRY_ATTRS.OP]).toBe("gen_ai.execute_tool");

    // 6. Verify authenticated health report
    const healthRes = await fetch(`${addr.url}/health`, {
      headers: { authorization: `Bearer ${authToken}` },
    });
    expect(healthRes.status).toBe(200);
    const health = (await healthRes.json()) as {
      exportedSpans: number;
      redactedAttributeCount: number;
      coverage: { direct: number };
      lastExportOutcome: { ok: boolean; statusCode: number };
    };
    expect(health.exportedSpans).toBe(2);
    expect(health.redactedAttributeCount).toBeGreaterThanOrEqual(10);
    expect(health.coverage.direct).toBe(2);
    expect(health.lastExportOutcome.ok).toBe(true);
    expect(health.lastExportOutcome.statusCode).toBe(200);
  });

  it("classifies transient Sentry outages as retryable and redacts publicKey in errors", async () => {
    const collector = await startMockOtlpCollector(() => ({
      status: 503,
      body: { error: "upstream unavailable for key secret_pub_999" },
    }));
    cleanupFns.push(() => collector.close());

    const exporter = new SentryOtlpExporter({
      endpoint: collector.url,
      publicKey: "secret_pub_999",
    });

    const fixture = buildManualGenAiTraceWithSensitiveFields();
    const result = await exporter.export([filterSpan(fixture.rootSpan).span]);
    expect(result.ok).toBe(false);
    expect(result.retryable).toBe(true);
    expect(result.statusCode).toBe(503);
    expect(result.error).not.toContain("secret_pub_999");
    expect(result.error).toContain("[REDACTED_KEY]");
  });
});
