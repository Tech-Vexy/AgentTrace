import os from "node:os";
import path from "node:path";
import type { SpanExporter } from "@agenttrace/core";
import { SentryOtlpExporter } from "@agenttrace/exporter-sentry";
import { OtlpHttpExporter } from "@agenttrace/exporter-otlp";
import type { PrivacyPolicy } from "@agenttrace/privacy";
import {
  QueueingSpanExporter,
  type DiskQueueOptions,
  type QueueingExporterOptions,
  type QueueingExporterStats,
} from "@agenttrace/queue";
import { loadDaemonConfig } from "./config.js";
import { loadOrCreateAuthToken } from "./auth.js";
import type { HealthSnapshot } from "./health/status.js";
import { AgentTraceDaemon } from "./receiver/server.js";

export type DaemonPumpOptions = Pick<
  QueueingExporterOptions,
  "batchSize" | "idlePollMs" | "baseBackoffMs" | "maxBackoffMs" | "maxAttempts"
>;

export interface DaemonRuntimeOptions {
  /** State directory. Defaults to `AGENTTRACE_STATE_DIR` or `~/.agenttrace`. */
  stateDir?: string | undefined;
  env?: NodeJS.ProcessEnv | undefined;
  /** Sentry DSN. Defaults to `SENTRY_DSN`. Takes precedence over `otlpEndpoint`. */
  dsn?: string | undefined;
  /**
   * Generic OTLP/HTTP traces endpoint. Defaults to `AGENTTRACE_OTLP_ENDPOINT`,
   * then `otlpEndpoint` in `<stateDir>/config.json`. Used only when no DSN
   * resolves.
   */
  otlpEndpoint?: string | undefined;
  /** Downstream exporter override (takes precedence over `dsn`). */
  downstreamExporter?: SpanExporter | undefined;
  /** Daemon port. Defaults to 0 (an available port). */
  port?: number | undefined;
  privacyPolicy?: PrivacyPolicy | undefined;
  /** Disk queue bounds; the queue is stored at `<stateDir>/queue`. */
  queueOptions?: Omit<DiskQueueOptions, "dir"> | undefined;
  pumpOptions?: DaemonPumpOptions | undefined;
}

/**
 * Managed daemon runtime that wires the full local pipeline:
 * receiver → privacy filter → persistent disk queue → OTLP exporter
 * (Sentry via DSN, or any OTLP/HTTP endpoint).
 * The auth token, discovery file, and queue all live under one state directory.
 */
export class AgentTraceRuntime {
  readonly stateDir: string;
  readonly tokenPath: string;
  readonly discoveryPath: string;
  readonly queueDir: string;
  private readonly daemon: AgentTraceDaemon;
  private readonly exporter: QueueingSpanExporter;
  private started = false;

  constructor(options: DaemonRuntimeOptions = {}) {
    const env = options.env ?? process.env;
    this.stateDir =
      options.stateDir ||
      env.AGENTTRACE_STATE_DIR ||
      path.join(env.HOME ?? os.homedir(), ".agenttrace");
    this.tokenPath = path.join(this.stateDir, "daemon.token");
    this.discoveryPath = path.join(this.stateDir, "daemon.json");
    this.queueDir = path.join(this.stateDir, "queue");

    // Persistent config (<stateDir>/config.json) is the lowest-precedence
    // source: explicit options > environment > config file.
    const fileConfig = loadDaemonConfig(this.stateDir);

    const downstream =
      options.downstreamExporter ??
      (() => {
        const dsn = options.dsn ?? env.SENTRY_DSN ?? fileConfig.dsn;
        if (dsn) {
          return new SentryOtlpExporter({ dsn });
        }
        const otlpEndpoint =
          options.otlpEndpoint ?? env.AGENTTRACE_OTLP_ENDPOINT ?? fileConfig.otlpEndpoint;
        if (otlpEndpoint) {
          return new OtlpHttpExporter({ endpoint: otlpEndpoint });
        }
        throw new Error(
          "AgentTrace runtime requires a Sentry DSN (run `agenttrace configure --dsn ...`, set SENTRY_DSN, or pass `dsn`), an OTLP endpoint (`--otlp-endpoint`, AGENTTRACE_OTLP_ENDPOINT, or `otlpEndpoint` in config.json), or a `downstreamExporter`",
        );
      })();

    this.exporter = new QueueingSpanExporter({
      queueDir: this.queueDir,
      queueOptions: { ...(options.queueOptions ?? {}), dir: this.queueDir },
      exporter: downstream,
      autostart: true,
      ...(options.pumpOptions ?? {}),
    });

    this.daemon = new AgentTraceDaemon({
      port: options.port ?? fileConfig.port ?? 0,
      authToken: loadOrCreateAuthToken(this.tokenPath),
      exporter: this.exporter,
      discoveryPath: this.discoveryPath,
      tokenPath: this.tokenPath,
      ...(options.privacyPolicy !== undefined ? { privacyPolicy: options.privacyPolicy } : {}),
    });
  }

  get address(): { host: "127.0.0.1"; port: number; url: string } {
    return this.daemon.address;
  }

  async start(): Promise<{ host: "127.0.0.1"; port: number; url: string }> {
    try {
      const addr = await this.daemon.start();
      this.started = true;
      return addr;
    } catch (error) {
      await this.exporter.dispose();
      throw error;
    }
  }

  async stop(): Promise<void> {
    if (this.started) {
      this.started = false;
      await this.daemon.stop();
      return;
    }
    await this.exporter.dispose();
  }

  getHealthSnapshot(): HealthSnapshot {
    return this.daemon.getHealthSnapshot();
  }

  stats(): QueueingExporterStats {
    return this.exporter.stats();
  }
}

export function createDaemonRuntime(options: DaemonRuntimeOptions = {}): AgentTraceRuntime {
  return new AgentTraceRuntime(options);
}
