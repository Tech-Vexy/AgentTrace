import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { parseDaemonDiscovery } from "@agenttrace/core";
import {
  listAgentTraceHookEvents,
  CLAUDE_HOOK_EVENTS,
} from "@agenttrace/adapter-claude-code";
import { listCursorHookEvents, CURSOR_HOOK_EVENTS } from "@agenttrace/adapter-cursor";
import { loadDaemonConfig } from "@agenttrace/daemon";
import { redactDsn, validateDsn, validateOtlpEndpoint } from "./config.js";
import {
  resolveClaudeSettingsPath,
  resolveCodexConfigPath,
  resolveCursorHooksPath,
} from "./paths.js";
import { serviceStatus } from "./service.js";

export interface DoctorCheck {
  name: string;
  ok: boolean;
  detail: string;
}

export interface DoctorOptions {
  stateDir: string;
  settingsPath?: string | undefined;
  cursorHooksPath?: string | undefined;
  codexConfigPath?: string | undefined;
  env?: NodeJS.ProcessEnv | undefined;
  fetchFn?: typeof fetch | undefined;
}

function check(name: string, ok: boolean, detail: string): DoctorCheck {
  return { name, ok, detail };
}

function queueDepth(
  stateDir: string,
): { pending: number; dead: number; bytes: number } | null {
  const queueDir = path.join(stateDir, "queue");
  if (!existsSync(queueDir)) {
    return null;
  }
  const countDir = (dir: string): { count: number; bytes: number } => {
    let count = 0;
    let bytes = 0;
    if (!existsSync(dir)) {
      return { count, bytes };
    }
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        const sub = countDir(p);
        count += sub.count;
        bytes += sub.bytes;
      } else if (entry.name.endsWith(".json")) {
        // Count only record files: skip `.reason` sidecars and `.tmp` files.
        count += 1;
        try {
          bytes += statSync(p).size;
        } catch {
          // Ignore files that vanish mid-scan.
        }
      }
    }
    return { count, bytes };
  };
  const pending = countDir(path.join(queueDir, "pending"));
  const dead = countDir(path.join(queueDir, "dead"));
  return {
    pending: pending.count,
    dead: dead.count,
    bytes: pending.bytes + dead.bytes,
  };
}

/**
 * Runs read-only health checks across the install: config, credentials,
 * discovery file, live daemon health, queue backlog, hook registration, and
 * service status. Never mutates anything.
 */
export async function runDoctor(options: DoctorOptions): Promise<DoctorCheck[]> {
  const env = options.env ?? process.env;
  const stateDir = options.stateDir;
  const checks: DoctorCheck[] = [];

  // 1. State directory
  const stateDirExists = existsSync(stateDir);
  checks.push(
    check(
      "state directory",
      stateDirExists,
      stateDirExists ? stateDir : `${stateDir} (missing — run install or configure)`,
    ),
  );

  // 2. Export backend configured (Sentry DSN or generic OTLP endpoint)
  let dsnConfigured = false;
  let dsnDetail = "not configured";
  try {
    const fileConfig = stateDirExists ? loadDaemonConfig(stateDir) : {};
    const dsn = env.SENTRY_DSN ?? fileConfig.dsn;
    const otlpEndpoint = env.AGENTTRACE_OTLP_ENDPOINT ?? fileConfig.otlpEndpoint;
    if (dsn) {
      try {
        validateDsn(dsn);
        dsnConfigured = true;
        dsnDetail = `sentry dsn configured (${redactDsn(dsn)})`;
      } catch (error) {
        dsnDetail = `invalid DSN: ${error instanceof Error ? error.message : String(error)}`;
      }
    } else if (otlpEndpoint) {
      try {
        validateOtlpEndpoint(otlpEndpoint);
        dsnConfigured = true;
        dsnDetail = `otlp endpoint configured (${otlpEndpoint})`;
      } catch (error) {
        dsnDetail = `invalid OTLP endpoint: ${error instanceof Error ? error.message : String(error)}`;
      }
    }
  } catch (error) {
    dsnDetail = `config error: ${error instanceof Error ? error.message : String(error)}`;
  }
  checks.push(check("export backend", dsnConfigured, dsnDetail));

  // 3. Auth token
  const tokenPath = path.join(stateDir, "daemon.token");
  const tokenOk = existsSync(tokenPath);
  checks.push(
    check("daemon token", tokenOk, tokenOk ? tokenPath : `${tokenPath} (missing)`),
  );

  // 4. Discovery file + live daemon
  const discoveryPath = path.join(stateDir, "daemon.json");
  let daemonLive: DoctorCheck | null = null;
  if (!existsSync(discoveryPath)) {
    daemonLive = check("daemon discovery", false, `${discoveryPath} (daemon not running)`);
  } else {
    try {
      const raw: unknown = JSON.parse(readFileSync(discoveryPath, "utf8"));
      const info = parseDaemonDiscovery(raw);
      if (!info) {
        daemonLive = check(
          "daemon discovery",
          false,
          "invalid discovery file (host must be loopback and port 1-65535)",
        );
      } else {
        const pidAlive =
          info.pid === undefined ||
          (() => {
            try {
              process.kill(info.pid!, 0);
              return true;
            } catch {
              return false;
            }
          })();
        if (!pidAlive) {
          daemonLive = check(
            "daemon discovery",
            false,
            "stale discovery file (pid not running)",
          );
        } else {
          const token = readFileSync(info.tokenPath, "utf8").trim();
          const fetchFn = options.fetchFn ?? fetch;
          const res = await fetchFn(
            `http://${info.host}:${info.port}/health`,
            {
              headers: { authorization: `Bearer ${token}` },
              signal: AbortSignal.timeout(2000),
            },
          );
          if (!res.ok) {
            daemonLive = check("daemon health", false, `HTTP ${res.status}`);
          } else {
            const body = (await res.json()) as Record<string, unknown>;
            const queue = body.exporterStats as
              | { pendingRecords?: number; deadLetteredRecords?: number }
              | undefined;
            daemonLive = check(
              "daemon health",
              true,
              `live on ${info.host}:${info.port}` +
                (queue?.pendingRecords !== undefined
                  ? `, queue pending=${queue.pendingRecords}` +
                    (queue.deadLetteredRecords
                      ? `, dead-letter=${queue.deadLetteredRecords}`
                      : "")
                  : ""),
            );
          }
        }
      }
    } catch (error) {
      daemonLive = check(
        "daemon discovery",
        false,
        `unreadable: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  if (daemonLive) {
    checks.push(daemonLive);
  }

  // 5. Queue backlog (a non-empty pending set during an outage is by design;
  // dead-lettered records indicate permanently failed spans and are flagged).
  const queue = queueDepth(stateDir);
  checks.push(
    check(
      "disk queue",
      queue === null || queue.dead === 0,
      queue === null
        ? "empty"
        : `pending=${queue.pending}, dead-letter=${queue.dead}, ${(queue.bytes / 1024).toFixed(1)} KiB`,
    ),
  );

  // 6. Claude Code hook registration
  const settingsPath =
    options.settingsPath ?? resolveClaudeSettingsPath(undefined, env);
  const registered = listAgentTraceHookEvents(settingsPath);
  const expected = CLAUDE_HOOK_EVENTS.length;
  checks.push(
    check(
      "claude hooks",
      registered.length === expected,
      registered.length === 0
        ? `none registered (settings: ${settingsPath})`
        : `${registered.length}/${expected} events registered`,
    ),
  );

  // 7. Cursor hook registration (optional; passes when absent or complete)
  const cursorHooksPath =
    options.cursorHooksPath ?? resolveCursorHooksPath(undefined, env);
  const cursorRegistered = listCursorHookEvents(cursorHooksPath);
  checks.push(
    check(
      "cursor hooks",
      cursorRegistered.length === 0 || cursorRegistered.length >= CURSOR_HOOK_EVENTS.length,
      cursorRegistered.length === 0
        ? `not registered (optional; hooks: ${cursorHooksPath})`
        : `${cursorRegistered.length}/${CURSOR_HOOK_EVENTS.length} events registered`,
    ),
  );

  // 8. Codex notify/OTLP configuration (optional, config.toml)
  const codexConfigPath =
    options.codexConfigPath ?? resolveCodexConfigPath(undefined, env);
  let codexOk = true;
  let codexDetail = `not configured (optional; config: ${codexConfigPath})`;
  if (existsSync(codexConfigPath)) {
    try {
      const toml = readFileSync(codexConfigPath, "utf8");
      if (toml.includes("agenttrace-codex-notify")) {
        codexDetail = "notify hook configured";
      } else if (/otel\.exporter\s*=/.test(toml)) {
        codexDetail = "native OTLP exporter configured";
      } else {
        codexDetail = "config present; no AgentTrace notify or OTLP exporter";
      }
    } catch (error) {
      codexOk = false;
      codexDetail = `unreadable: ${error instanceof Error ? error.message : String(error)}`;
    }
  }
  checks.push(check("codex hooks", codexOk, codexDetail));

  // 9. OS service
  const svc = serviceStatus({ env });
  checks.push(
    check(
      "daemon service",
      svc.active === true || svc.active === null,
      `${svc.kind}: ${svc.detail}`,
    ),
  );

  return checks;
}
