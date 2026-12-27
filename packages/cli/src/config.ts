import { existsSync, readFileSync } from "node:fs";
import { writeFileAtomic } from "@agenttrace/core";
import { parseSentryDsn } from "@agenttrace/exporter-sentry";
import { resolveOtlpConfig } from "@agenttrace/exporter-otlp";
import { daemonConfigPath, loadDaemonConfig, type DaemonConfigFile } from "@agenttrace/daemon";

export function validateDsn(dsn: string): void {
  try {
    parseSentryDsn(dsn.trim());
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Invalid Sentry DSN: ${detail}`);
  }
}

export function validateOtlpEndpoint(endpoint: string): void {
  try {
    resolveOtlpConfig({ endpoint: endpoint.trim() });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Invalid OTLP endpoint: ${detail}`);
  }
}

/** Redacts a DSN for display: keeps only scheme and host. */
export function redactDsn(dsn: string): string {
  try {
    const url = new URL(dsn);
    return `${url.protocol}//${url.host}`;
  } catch {
    return "<unparseable>";
  }
}

/**
 * Merges `patch` into `<stateDir>/config.json`, preserving unrelated keys.
 * Written atomically with mode 0600 — the DSN is an ingestion credential.
 */
export function writeDaemonConfig(
  stateDir: string,
  patch: DaemonConfigFile,
): DaemonConfigFile {
  const file = daemonConfigPath(stateDir);
  let existing: Record<string, unknown> = {};
  if (existsSync(file)) {
    const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      existing = parsed as Record<string, unknown>;
    }
  }
  const merged: Record<string, unknown> = { ...existing };
  if (patch.dsn !== undefined) merged.dsn = patch.dsn;
  if (patch.port !== undefined) merged.port = patch.port;
  if (patch.otlpEndpoint !== undefined) merged.otlpEndpoint = patch.otlpEndpoint;

  writeFileAtomic(file, `${JSON.stringify(merged, null, 2)}\n`, 0o600);

  return loadDaemonConfig(stateDir);
}

export function readDaemonConfig(stateDir: string): DaemonConfigFile {
  return loadDaemonConfig(stateDir);
}
