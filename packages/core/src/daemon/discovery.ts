import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

export interface DaemonEndpoint {
  url: string;
  token: string;
}

export interface DaemonDiscoveryEnv {
  AGENTTRACE_DAEMON_URL?: string | undefined;
  AGENTTRACE_AUTH_TOKEN?: string | undefined;
  AGENTTRACE_STATE_DIR?: string | undefined;
  HOME?: string | undefined;
}

export interface DaemonDiscovery {
  host: string;
  port: number;
  tokenPath: string;
  pid?: number | undefined;
  startedAt?: string | undefined;
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

/** True when `host` is a loopback address the local daemon can bind/accept. */
export function isLoopbackHost(host: string): boolean {
  return LOOPBACK_HOSTS.has(host.trim().toLowerCase());
}

/**
 * Validates a parsed `daemon.json` discovery document. Refuses non-loopback
 * hosts and invalid ports so a tampered discovery file cannot receive the
 * local bearer token.
 */
export function parseDaemonDiscovery(value: unknown): DaemonDiscovery | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const rec = value as Record<string, unknown>;
  if (typeof rec.host !== "string" || !isLoopbackHost(rec.host)) {
    return null;
  }
  if (
    typeof rec.port !== "number" ||
    !Number.isInteger(rec.port) ||
    rec.port < 1 ||
    rec.port > 65535
  ) {
    return null;
  }
  if (typeof rec.tokenPath !== "string" || rec.tokenPath.length === 0) {
    return null;
  }
  const discovery: DaemonDiscovery = {
    host: rec.host,
    port: rec.port,
    tokenPath: rec.tokenPath,
  };
  if (typeof rec.pid === "number" && Number.isInteger(rec.pid) && rec.pid > 0) {
    discovery.pid = rec.pid;
  }
  if (typeof rec.startedAt === "string") {
    discovery.startedAt = rec.startedAt;
  }
  return discovery;
}

/** Reads and validates `<stateDir>/daemon.json`. Returns null when absent/invalid. */
export function readDaemonDiscoveryFile(discoveryPath: string): DaemonDiscovery | null {
  if (!existsSync(discoveryPath)) {
    return null;
  }
  try {
    return parseDaemonDiscovery(JSON.parse(readFileSync(discoveryPath, "utf8")));
  } catch {
    return null;
  }
}

/** Reads the discovery document and token from a state directory. */
export function readDaemonEndpoint(stateDir: string): DaemonEndpoint | null {
  const discovery = readDaemonDiscoveryFile(path.join(stateDir, "daemon.json"));
  if (!discovery) {
    return null;
  }
  try {
    const token = readFileSync(discovery.tokenPath, "utf8").trim();
    if (token.length === 0) {
      return null;
    }
    return { url: `http://${discovery.host}:${discovery.port}`, token };
  } catch {
    return null;
  }
}

/**
 * Resolves the local daemon endpoint from explicit env overrides or the
 * validated discovery file under `AGENTTRACE_STATE_DIR` / `~/.agenttrace`.
 */
export function resolveDaemonEndpointFromEnv(
  env: DaemonDiscoveryEnv = process.env,
): DaemonEndpoint | null {
  if (env.AGENTTRACE_DAEMON_URL && env.AGENTTRACE_AUTH_TOKEN) {
    return { url: env.AGENTTRACE_DAEMON_URL, token: env.AGENTTRACE_AUTH_TOKEN };
  }
  const stateDir =
    env.AGENTTRACE_STATE_DIR ?? path.join(env.HOME ?? os.homedir(), ".agenttrace");
  return readDaemonEndpoint(stateDir);
}
