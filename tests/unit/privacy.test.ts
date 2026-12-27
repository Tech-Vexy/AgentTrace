import { describe, expect, it } from "vitest";
import { SpanKind, type AgentSpan } from "@agenttrace/core";
import {
  containsSecret,
  filterSpan,
  normalizeHomePaths,
  redactSecrets,
  sanitizeErrorMessage,
  validatePrivacy,
} from "@agenttrace/privacy";

const TRACE_ID = "a".repeat(32);
const SPAN_ID = "b".repeat(16);

function makeSpan(overrides: Partial<AgentSpan> = {}): AgentSpan {
  return {
    traceId: TRACE_ID,
    spanId: SPAN_ID,
    name: "chat",
    startTimeUnixNano: "1700000000000000000",
    kind: SpanKind.INTERNAL,
    attributes: {},
    provenance: { coverage: "direct", source: "unit-test" },
    ...overrides,
  };
}

describe("privacy sanitization", () => {
  it("redacts secrets idempotently and never flags its own replacements", () => {
    const samples = [
      "failed ?token=secret123",
      'config {"api_key": "abc123"}',
      "Bearer sk-ant-secret1234567890abcdef",
      "x sentry_key=abc123def456",
      "Authorization: Basic dXNlcjpwYXNz",
      "glpat-1234567890abcdefghijkl",
      "xoxb-1234567890-abcdefghij",
      "-----BEGIN RSA PRIVATE KEY-----\nMIIEow\n-----END RSA PRIVATE KEY-----",
    ];

    for (const sample of samples) {
      const sanitized = sanitizeErrorMessage(sample);
      expect(containsSecret(sanitized), `expected no secret in ${JSON.stringify(sanitized)}`).toBe(
        false,
      );
      expect(sanitizeErrorMessage(sanitized)).toBe(sanitized);
      expect(redactSecrets(sanitized)).toBe(sanitized);
    }
  });

  it("removes the actual credential values, including Basic and Digest payloads", () => {
    const samples: Array<[string, string[]]> = [
      ["Authorization: Basic dXNlcjpwYXNz", ["dXNlcjpwYXNz"]],
      ['Authorization: Digest username="Mufasa", response="deadbeef"', ["deadbeef", "Mufasa"]],
      ["failed ?token=secret123", ["secret123"]],
      ['config {"api_key": "abc123"}', ["abc123"]],
    ];
    for (const [sample, secrets] of samples) {
      const sanitized = sanitizeErrorMessage(sample);
      for (const secret of secrets) {
        expect(sanitized).not.toContain(secret);
      }
      expect(sanitizeErrorMessage(sanitized)).toBe(sanitized);
    }
  });

  it("normalizes home directory paths in span names and provenance", () => {
    expect(normalizeHomePaths("open /home/alice/notes.txt")).toBe("open <home>/notes.txt");

    const result = filterSpan(
      makeSpan({
        name: "read /Users/bob/secrets.env",
        provenance: { coverage: "direct", source: "/home/alice/bin/agent" },
      }),
    );
    expect(result.span.name).toBe("read <home>/secrets.env");
    expect(result.span.provenance.source).toBe("<home>/bin/agent");
    expect(result.report.provenanceSourceSanitized).toBe(true);
    expect(validatePrivacy(result.span).valid).toBe(true);
  });

  it("strips secrets carried through provenance source", () => {
    const result = filterSpan(
      makeSpan({
        provenance: {
          coverage: "direct",
          source: "leak Bearer abcdefghijklmnop123456",
        },
      }),
    );
    expect(result.span.provenance.source).not.toContain("abcdefghijklmnop");
    expect(validatePrivacy(result.span).valid).toBe(true);
    expect(validatePrivacy(makeSpan({ provenance: { coverage: "direct", source: "Bearer abcdefghijklmnop123456" } })).valid).toBe(false);
  });

  it("does not pollute Object.prototype through attribute keys", () => {
    // Build the attribute record with JSON.parse so "__proto__" is an own key.
    const attributes = JSON.parse(
      '{"__proto__": "unapproved-value", "prompt": "secret"}',
    ) as Record<string, unknown>;
    const result = filterSpan(makeSpan({ attributes }));
    expect(Object.getPrototypeOf(result.span.attributes)).toBe(Object.prototype);
    // "__proto__" is a built-in accessor on Object.prototype, so assert the
    // filtered record did not retain it as an own key instead.
    expect(Object.hasOwn(result.span.attributes, "__proto__")).toBe(false);
    expect(result.span.attributes["prompt"]).toBeUndefined();
    expect(result.report.unapprovedKeys).toContain("__proto__");
  });
});
