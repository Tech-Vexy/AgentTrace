import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { rmSync } from "node:fs";
import { fromOtlpExportRequest, type AgentSpan, type SpanExporter } from "@agenttrace/core";
import {
  DEFAULT_PRIVACY_POLICY,
  filterSpan,
  validatePrivacy,
  type PrivacyPolicy,
} from "@agenttrace/privacy";
import { publishDiscoveryInfo, verifyBearerToken } from "../auth.js";
import { HealthTracker, type HealthSnapshot } from "../health/status.js";

export const DEFAULT_MAX_BODY_BYTES = 1024 * 1024; // 1 MiB
export const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;
export const LOOPBACK_HOST = "127.0.0.1" as const;

export interface DaemonServerOptions {
  host?: string | undefined;
  port?: number | undefined;
  authToken: string;
  exporter: SpanExporter;
  privacyPolicy?: PrivacyPolicy | undefined;
  maxBodyBytes?: number | undefined;
  requestTimeoutMs?: number | undefined;
  discoveryPath?: string | undefined;
  tokenPath?: string | undefined;
}

class PayloadTooLargeError extends Error {
  constructor(maxBytes: number) {
    super(`Request body exceeds limit of ${maxBytes} bytes`);
  }
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(payload),
    "cache-control": "no-store",
  });
  res.end(payload);
}

async function readBody(req: IncomingMessage, maxBytes: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    const fail = (err: Error) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    };

    req.on("data", (chunk: Buffer) => {
      if (settled) {
        return;
      }
      total += chunk.length;
      if (total > maxBytes) {
        // Stop accumulating but let the handler reply with 413. Destroying the
        // socket here would surface as a connection reset instead of a status.
        chunks.length = 0;
        fail(new PayloadTooLargeError(maxBytes));
        return;
      }
      chunks.push(chunk);
    });

    req.on("end", () => {
      if (!settled) {
        settled = true;
        resolve(Buffer.concat(chunks).toString("utf8"));
      }
    });

    // A client that disconnects mid-body emits "aborted"/"close" without "end".
    req.on("aborted", () => fail(new Error("Request aborted by client")));
    req.on("close", () => {
      if (!settled && !req.complete) {
        fail(new Error("Request closed before body completed"));
      }
    });
    req.on("error", fail);
  });
}

/**
 * Local AgentTrace daemon HTTP receiver.
 * - Binds exclusively to 127.0.0.1.
 * - Requires local bearer token auth on all routes.
 * - Enforces schema validation, privacy filtering, and privacy validation
 *   before forwarding spans to the configured exporter.
 */
export class AgentTraceDaemon {
  private readonly host: "127.0.0.1";
  private readonly requestedPort: number;
  private readonly authToken: string;
  private readonly exporter: SpanExporter;
  private readonly privacyPolicy: PrivacyPolicy;
  private readonly maxBodyBytes: number;
  private readonly requestTimeoutMs: number;
  private readonly discoveryPath: string | undefined;
  private readonly tokenPath: string | undefined;
  private readonly health: HealthTracker;
  private server: Server | null = null;
  private boundPort: number | null = null;

  constructor(options: DaemonServerOptions) {
    const host = options.host ?? LOOPBACK_HOST;
    if (host !== LOOPBACK_HOST) {
      throw new Error(`AgentTrace daemon must bind exclusively to ${LOOPBACK_HOST}`);
    }
    if (!options.authToken || options.authToken.length < 16) {
      throw new Error("AgentTrace daemon requires a local auth token of at least 16 characters");
    }

    this.host = LOOPBACK_HOST;
    this.requestedPort = options.port ?? 0;
    this.authToken = options.authToken;
    this.exporter = options.exporter;
    this.privacyPolicy = options.privacyPolicy ?? DEFAULT_PRIVACY_POLICY;
    this.maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.discoveryPath = options.discoveryPath;
    this.tokenPath = options.tokenPath;
    this.health = new HealthTracker({
      privacyPolicyVersion: this.privacyPolicy.version,
    });
  }

  get address(): { host: "127.0.0.1"; port: number; url: string } {
    if (this.boundPort === null) {
      throw new Error("Daemon is not listening");
    }
    return {
      host: this.host,
      port: this.boundPort,
      url: `http://${this.host}:${this.boundPort}`,
    };
  }

  getHealthSnapshot(): HealthSnapshot {
    const snapshot = this.health.snapshot();
    if (typeof this.exporter.stats === "function") {
      try {
        return { ...snapshot, exporterStats: this.exporter.stats() };
      } catch {
        // A broken stats() hook must not take down /health.
      }
    }
    return snapshot;
  }

  async start(): Promise<{ host: "127.0.0.1"; port: number; url: string }> {
    if (this.server) {
      return this.address;
    }

    const server = createServer((req, res) => {
      this.handleRequest(req, res).catch(() => {
        if (!res.headersSent) {
          sendJson(res, 500, { error: "Internal daemon error" });
        } else if (!res.writableEnded) {
          res.end();
        }
      });
    });
    server.requestTimeout = this.requestTimeoutMs;
    server.headersTimeout = Math.min(this.requestTimeoutMs, 5_000);

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(this.requestedPort, this.host, () => {
        server.off("error", reject);
        resolve();
      });
    });

    const addr = server.address();
    if (!addr || typeof addr === "string") {
      throw new Error("Failed to determine daemon bound port");
    }

    this.server = server;
    this.boundPort = addr.port;

    if (this.discoveryPath && this.tokenPath) {
      publishDiscoveryInfo(this.discoveryPath, {
        host: this.host,
        port: this.boundPort,
        pid: process.pid,
        tokenPath: this.tokenPath,
        startedAt: new Date().toISOString(),
      });
    }

    return this.address;
  }

  async stop(): Promise<void> {
    if (!this.server) {
      return;
    }
    const server = this.server;
    this.server = null;
    this.boundPort = null;

    await new Promise<void>((resolve, reject) => {
      server.close((err) => {
        if (err) {
          reject(err);
        } else {
          resolve();
        }
      });
      // Close idle keep-alive sockets so shutdown does not wait on pooled
      // HTTP connections from hooks or health probes.
      server.closeIdleConnections?.();
    });

    if (this.discoveryPath) {
      rmSync(this.discoveryPath, { force: true });
    }

    if (typeof this.exporter.dispose === "function") {
      await this.exporter.dispose();
    }
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!verifyBearerToken(req.headers.authorization, this.authToken)) {
      sendJson(res, 401, { error: "Unauthorized" });
      return;
    }

    const method = req.method ?? "GET";
    let pathname: string;
    try {
      pathname = new URL(req.url ?? "/", `http://${this.host}`).pathname;
    } catch {
      sendJson(res, 400, { error: "Invalid request URL" });
      return;
    }

    if (method === "GET" && pathname === "/health") {
      // Merge exporter/queue stats so `/health` matches the in-process snapshot.
      sendJson(res, 200, this.getHealthSnapshot());
      return;
    }

    if (method === "POST" && pathname === "/v1/traces") {
      await this.handleTraces(req, res);
      return;
    }

    sendJson(res, 404, { error: "Not found" });
  }

  private async handleTraces(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const contentType = (req.headers["content-type"] ?? "").toLowerCase();
    if (!contentType.includes("application/json")) {
      sendJson(res, 415, { error: "Unsupported Media Type; expected application/json" });
      return;
    }

    let rawBody: string;
    try {
      rawBody = await readBody(req, this.maxBodyBytes);
    } catch (error) {
      if (error instanceof PayloadTooLargeError) {
        // Close the connection after responding so the unread remainder is not
        // misparsed as a follow-up HTTP request on a keep-alive connection.
        res.setHeader("connection", "close");
        sendJson(res, 413, { error: error.message });
        res.once("finish", () => req.socket.destroy());
        return;
      }
      if (!res.writableEnded) {
        sendJson(res, 400, { error: "Failed to read request body" });
      }
      return;
    }

    let payload: unknown;
    try {
      payload = JSON.parse(rawBody);
    } catch {
      sendJson(res, 400, { error: "Invalid JSON payload" });
      return;
    }

    const parsed = fromOtlpExportRequest(payload);
    if (parsed.errors.length > 0 && parsed.spans.length === 0) {
      this.health.recordInvalid(Math.max(1, parsed.errors.length));
      sendJson(res, 400, {
        error: "Invalid OTLP traces payload",
        details: parsed.errors.slice(0, 10),
      });
      return;
    }

    if (parsed.errors.length > 0) {
      this.health.recordInvalid(parsed.errors.length);
    }

    this.health.recordReceived(parsed.spans.length);

    const safeSpans: AgentSpan[] = [];
    let privacyRejected = 0;

    for (const span of parsed.spans) {
      const { span: filtered, report } = filterSpan(span, this.privacyPolicy);
      const sanitizedCount =
        report.sanitizedKeys.length +
        (report.statusMessageSanitized ? 1 : 0) +
        (report.spanNameSanitized ? 1 : 0) +
        (report.provenanceSourceSanitized ? 1 : 0);
      this.health.recordPrivacyTransformations(report.removedKeys.length, sanitizedCount);

      const validation = validatePrivacy(filtered, this.privacyPolicy);
      if (!validation.valid) {
        privacyRejected += 1;
        this.health.recordPrivacyRejection(1);
        continue;
      }

      this.health.recordCoverageLevel(filtered.provenance.coverage);
      safeSpans.push(filtered);
    }

    const rejectedSpans = parsed.errors.length + privacyRejected;

    if (safeSpans.length === 0) {
      sendJson(res, 200, {
        partialSuccess: {
          rejectedSpans,
          ...(rejectedSpans > 0
            ? { errorMessage: "No spans passed validation and privacy checks" }
            : {}),
        },
      });
      return;
    }

    let exportResult;
    try {
      exportResult = await this.exporter.export(safeSpans);
    } catch (error) {
      // Exporters are expected to return an ExportResult, but a buggy or
      // throwing implementation must not drop the request silently.
      const message = error instanceof Error ? error.message : String(error);
      exportResult = {
        ok: false,
        acceptedSpanCount: 0,
        retryable: true,
        error: `Exporter threw: ${message}`,
      };
    }
    this.health.recordExportResult(exportResult, safeSpans.length);

    if (!exportResult.ok) {
      const status = exportResult.retryable ? 503 : 502;
      sendJson(res, status, {
        error: exportResult.error ?? "Exporter failed",
        retryable: exportResult.retryable,
        partialSuccess: {
          rejectedSpans: rejectedSpans + (safeSpans.length - exportResult.acceptedSpanCount),
        },
      });
      return;
    }

    sendJson(res, 200, {
      partialSuccess:
        rejectedSpans > 0 ? { rejectedSpans } : {},
    });
  }
}
