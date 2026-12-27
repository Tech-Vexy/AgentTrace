import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

/**
 * Optional persistent daemon configuration stored at
 * `<stateDir>/config.json` (mode 0600, written by `agenttrace configure`).
 * Environment variables and explicit options always take precedence.
 */
export interface DaemonConfigFile {
  dsn?: string;
  port?: number;
  /**
   * Generic OTLP/HTTP traces endpoint used when no Sentry DSN is configured.
   * e.g. `http://localhost:4318/v1/traces`.
   */
  otlpEndpoint?: string;
}

export const DAEMON_CONFIG_FILENAME = "config.json";

export function daemonConfigPath(stateDir: string): string {
  return path.join(stateDir, DAEMON_CONFIG_FILENAME);
}

/**
 * Loads `<stateDir>/config.json`. Returns an empty config when the file is
 * absent; throws on malformed JSON so misconfiguration is surfaced loudly
 * rather than silently ignored.
 */
export function loadDaemonConfig(stateDir: string): DaemonConfigFile {
  const file = daemonConfigPath(stateDir);
  if (!existsSync(file)) {
    return {};
  }
  const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Malformed AgentTrace daemon config: ${file}`);
  }
  const raw = parsed as Record<string, unknown>;
  const config: DaemonConfigFile = {};
  if (typeof raw.dsn === "string" && raw.dsn.length > 0) {
    config.dsn = raw.dsn;
  }
  if (typeof raw.port === "number" && Number.isInteger(raw.port)) {
    config.port = raw.port;
  }
  if (typeof raw.otlpEndpoint === "string" && raw.otlpEndpoint.length > 0) {
    config.otlpEndpoint = raw.otlpEndpoint;
  }
  return config;
}
