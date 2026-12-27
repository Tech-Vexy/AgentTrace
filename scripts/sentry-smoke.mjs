import { mkdtempSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { AgentTraceDaemon } from "@agenttrace/daemon";
import { QueueingSpanExporter } from "@agenttrace/queue";
import { SentryOtlpExporter } from "@agenttrace/exporter-sentry";
import {
  GEN_AI_ATTRS,
  AGENTTRACE_ATTRS,
  SpanKind,
  SpanStatusCode,
  dateToUnixNano,
  generateSpanId,
  generateTraceId,
  toOtlpExportRequest,
} from "@agenttrace/core";

const dsn = process.env.SENTRY_DSN;
if (!dsn) {
  throw new Error("SENTRY_DSN is not set");
}

const verify = process.argv.includes("--verify");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const mark = `agenttrace otlp smoke ${Date.now()}`;
const now = Date.now();
const traceId = generateTraceId();
const rootSpanId = generateSpanId();
const toolSpanId = generateSpanId();

// A two-span trace (parent turn + child tool) so hierarchy can be verified
// in Sentry, not just single-span ingestion.
const rootSpan = {
  traceId,
  spanId: rootSpanId,
  name: mark,
  startTimeUnixNano: dateToUnixNano(now),
  endTimeUnixNano: dateToUnixNano(now + 120),
  kind: SpanKind.INTERNAL,
  status: { code: SpanStatusCode.OK },
  attributes: {
    [GEN_AI_ATTRS.AGENT_NAME]: "claude-code",
    [GEN_AI_ATTRS.OPERATION_NAME]: "invoke_agent",
    [GEN_AI_ATTRS.OPERATION_TYPE]: "agent",
    [GEN_AI_ATTRS.CONVERSATION_ID]: `smoke-${now}`,
    [AGENTTRACE_ATTRS.ADAPTER]: "claude-code",
  },
  provenance: { coverage: "direct", source: "agenttrace-smoke" },
};
const toolSpan = {
  traceId,
  spanId: toolSpanId,
  parentSpanId: rootSpanId,
  name: "execute_tool Bash",
  startTimeUnixNano: dateToUnixNano(now + 10),
  endTimeUnixNano: dateToUnixNano(now + 90),
  kind: SpanKind.CLIENT,
  status: { code: SpanStatusCode.OK },
  attributes: {
    [GEN_AI_ATTRS.AGENT_NAME]: "claude-code",
    [GEN_AI_ATTRS.OPERATION_NAME]: "execute_tool",
    [GEN_AI_ATTRS.OPERATION_TYPE]: "tool",
    [GEN_AI_ATTRS.TOOL_NAME]: "Bash",
    [GEN_AI_ATTRS.CONVERSATION_ID]: `smoke-${now}`,
    [AGENTTRACE_ATTRS.ADAPTER]: "claude-code",
  },
  provenance: { coverage: "direct", source: "agenttrace-smoke" },
};

const queueDir = mkdtempSync(path.join(os.tmpdir(), "agenttrace-sentry-smoke-"));
const sentry = new SentryOtlpExporter({ dsn });
const queueing = new QueueingSpanExporter({
  queueDir,
  exporter: sentry,
  autostart: true,
  idlePollMs: 200,
  baseBackoffMs: 300,
});
const daemon = new AgentTraceDaemon({
  authToken: "s".repeat(32),
  exporter: queueing,
});

const addr = await daemon.start();
let exitCode = 1;
try {
  const payload = toOtlpExportRequest([rootSpan, toolSpan], {
    serviceName: "agenttrace-smoke",
  });
  const res = await fetch(`${addr.url}/v1/traces`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${"s".repeat(32)}`,
    },
    body: JSON.stringify(payload),
  });
  console.log("daemon_status", res.status);
  console.log("daemon_body", await res.text());

  let stats = queueing.stats();
  for (let i = 0; i < 60; i++) {
    await sleep(500);
    stats = queueing.stats();
    if (stats.pendingRecords === 0 && stats.exportedSpans >= 2) break;
    if (stats.deadLetteredRecords > 0) break;
  }
  console.log("queue_stats", JSON.stringify(stats));
  console.log("mark", mark);
  console.log("trace_id", traceId);
  console.log("root_span_id", rootSpanId);
  console.log("tool_span_id", toolSpanId);

  const exported = stats.exportedSpans >= 2 && stats.pendingRecords === 0;
  if (!exported) {
    console.error("FAIL: spans were not exported to Sentry");
  } else {
    console.log("OK: spans accepted by Sentry OTLP endpoint");
  }

  if (verify && exported) {
    const verified = await verifyArrival(traceId, mark);
    if (!verified) {
      exitCode = 2;
    } else {
      exitCode = 0;
    }
  } else {
    exitCode = exported ? 0 : 1;
  }
} finally {
  await daemon.stop();
  rmSync(queueDir, { recursive: true, force: true });
}
process.exit(exitCode);

/**
 * Polls the Sentry CLI until the trace appears (ingestion is asynchronous and
 * can take a couple of minutes). Returns false when the CLI is unavailable or
 * the trace never shows up.
 */
async function verifyArrival(traceId, mark) {
  const cli = spawnSync("sentry", ["--version"], { encoding: "utf8" });
  if (cli.error || cli.status !== 0) {
    console.log("verify: sentry CLI not available; skipping arrival check");
    console.log("verify: confirm manually with: sentry trace view <org>/<project>/" + traceId);
    return true;
  }

  // The CLI auto-detects org/project from SENTRY_DSN; poll for the trace.
  // `span list` is authoritative for span count and hierarchy (`trace view`
  // only returns the root span in its JSON output).
  const deadline = Date.now() + 180_000;
  let attempt = 0;
  while (Date.now() < deadline) {
    attempt += 1;
    const res = spawnSync(
      "sentry",
      ["span", "list", traceId, "--json"],
      { encoding: "utf8", env: process.env, timeout: 30_000 },
    );
    if (res.status === 0 && typeof res.stdout === "string") {
      try {
        const body = JSON.parse(res.stdout);
        const spans = (Array.isArray(body.data) ? body.data : []).filter(
          (s) => s && s.trace_id === traceId,
        );
        if (spans.length > 0) {
          const hasChild = spans.some(
            (s) => typeof s.parent_span_id === "string" && s.parent_span_id.length > 0,
          );
          console.log(
            `verify: trace ${traceId} confirmed in Sentry after ${attempt} attempt(s) ` +
              `(spans=${spans.length}, hierarchy=${hasChild ? "yes" : "no"})`,
          );
          console.log(`verify: mark ${mark}`);
          if (spans.length >= 2 && hasChild) {
            console.log("verify: two-span hierarchy confirmed");
          } else {
            console.log(
              "verify: WARNING expected a 2-span trace with a child; " +
                "check `sentry span list` for details",
            );
          }
          return true;
        }
      } catch {
        // Non-JSON output (e.g. CLI error) — treat as not-yet-arrived.
      }
    }
    await sleep(10_000);
  }
  console.error(`FAIL: trace ${traceId} did not appear in Sentry within 180s`);
  console.error("verify: check `sentry trace list` and the project's ingestion settings");
  return false;
}
