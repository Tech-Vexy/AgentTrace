import { describe, expect, it } from "vitest";
import { AgentTraceDaemon, type SpanExporter } from "@agenttrace/daemon";
import {
  DEFAULT_PRIVACY_POLICY,
  type PrivacyPolicy,
} from "@agenttrace/privacy";

const TOKEN = "t".repeat(32);
const AUTH = { authorization: `Bearer ${TOKEN}` };

function metricExporter(): SpanExporter {
  return {
    name: "noop",
    async export(spans) {
      return { ok: true, acceptedSpanCount: spans.length, retryable: false };
    },
  };
}

function otlpSpanBody() {
  return {
    resourceSpans: [
      {
        scanSpans: [],
        scopeSpans: [
          {
            spans: [
              {
                traceId: "a".repeat(32),
                spanId: "b".repeat(16),
                name: "chat",
                startTimeUnixNano: "1",
                kind: 1,
                status: null,
              },
            ],
          },
        ],
      },
    ],
  };
}

describe("daemon receiver hardening", () => {
  it("responds 413 to oversize bodies instead of resetting the connection", async () => {
    const daemon = new AgentTraceDaemon({
      authToken: TOKEN,
      exporter: metricExporter(),
      maxBodyBytes: 64,
    });
    const addr = await daemon.start();
    try {
      const res = await fetch(`${addr.url}/v1/traces`, {
        method: "POST",
        headers: { "content-type": "application/json", ...AUTH },
        body: "a".repeat(4096),
      });
      expect(res.status).toBe(413);
      expect(await res.json()).toMatchObject({ error: expect.stringMatching(/exceeds limit/i) });
    } finally {
      await daemon.stop();
    }
  });

  it("returns 500 rather than hanging when an exporter throws", async () => {
    const daemon = new AgentTraceDaemon({
      authToken: TOKEN,
      exporter: {
        name: "throwing",
        async export() {
          throw new Error("boom");
        },
      },
    });
    const addr = await daemon.start();
    try {
      const res = await fetch(`${addr.url}/v1/traces`, {
        method: "POST",
        headers: { "content-type": "application/json", ...AUTH },
        body: JSON.stringify(otlpSpanBody()),
      });
      expect(res.status).toBe(503);
      const body = (await res.json()) as { error: string; retryable: boolean };
      expect(body.error).toContain("boom");
      expect(body.retryable).toBe(true);
      expect(daemon.getHealthSnapshot().lastExportOutcome?.ok).toBe(false);
    } finally {
      await daemon.stop();
    }
  });

  it("surfaces exporter stats over HTTP /health", async () => {
    const stats = { pendingRecords: 3, exportedSpans: 7 };
    const daemon = new AgentTraceDaemon({
      authToken: TOKEN,
      exporter: {
        name: "with-stats",
        async export(spans) {
          return { ok: true, acceptedSpanCount: spans.length, retryable: false };
        },
        stats: () => stats,
      },
    });
    const addr = await daemon.start();
    try {
      const res = await fetch(`${addr.url}/health`, { headers: AUTH });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { exporterStats?: unknown };
      expect(body.exporterStats).toEqual(stats);
    } finally {
      await daemon.stop();
    }
  });

  it("rejects spans with null status gracefully instead of throwing", async () => {
    const daemon = new AgentTraceDaemon({
      authToken: TOKEN,
      exporter: metricExporter(),
    });
    const addr = await daemon.start();
    try {
      const res = await fetch(`${addr.url}/v1/traces`, {
        method: "POST",
        headers: { "content-type": "application/json", ...AUTH },
        body: JSON.stringify(otlpSpanBody()),
      });
      expect(res.status).toBe(200);
      // `status: null` is treated as absent rather than crashing the parser.
      expect(daemon.getHealthSnapshot().receivedSpans).toBe(1);
    } finally {
      await daemon.stop();
    }
  });

  it("reports the configured privacy policy version in /health", async () => {
    const customPolicy: PrivacyPolicy = {
      ...DEFAULT_PRIVACY_POLICY,
      version: "9.9.9-test",
    };
    const daemon = new AgentTraceDaemon({
      authToken: TOKEN,
      exporter: metricExporter(),
      privacyPolicy: customPolicy,
    });
    const addr = await daemon.start();
    try {
      const res = await fetch(`${addr.url}/health`, { headers: AUTH });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { privacyPolicyVersion: string };
      expect(body.privacyPolicyVersion).toBe("9.9.9-test");
    } finally {
      await daemon.stop();
    }
  });
});
