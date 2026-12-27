import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  parseArgs,
  redactDsn,
  validateDsn,
  writeDaemonConfig,
} from "@agenttrace/cli";
import { loadDaemonConfig } from "@agenttrace/daemon";
import { registerAgentTraceHooks } from "@agenttrace/adapter-claude-code";
import { runDoctor } from "@agenttrace/cli";

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) {
    rmSync(dirs.pop()!, { recursive: true, force: true });
  }
});

function tmpDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "at-cli-"));
  dirs.push(dir);
  return dir;
}

describe("daemon config file", () => {
  it("writes and merges config.json with 0600 permissions", () => {
    const stateDir = tmpDir();
    writeDaemonConfig(stateDir, { dsn: "https://abc123@o1.ingest.sentry.io/42" });
    const merged = writeDaemonConfig(stateDir, { port: 0 });

    expect(merged.dsn).toBe("https://abc123@o1.ingest.sentry.io/42");
    expect(merged.port).toBe(0);

    const raw = JSON.parse(readFileSync(path.join(stateDir, "config.json"), "utf8"));
    expect(raw.dsn).toBe("https://abc123@o1.ingest.sentry.io/42");
    expect(raw.port).toBe(0);

    expect(statSync(path.join(stateDir, "config.json")).mode & 0o777).toBe(0o600);
  });

  it("round-trips through loadDaemonConfig and tolerates a missing file", () => {
    const stateDir = tmpDir();
    expect(loadDaemonConfig(stateDir)).toEqual({});
    writeDaemonConfig(stateDir, { dsn: "https://k@h/1" });
    expect(loadDaemonConfig(stateDir).dsn).toBe("https://k@h/1");
  });
});

describe("dsn helpers", () => {
  it("validates DSN shape", () => {
    expect(() => validateDsn("https://abc@o1.ingest.sentry.io/42")).not.toThrow();
    expect(() => validateDsn("not-a-dsn")).toThrow(/DSN/);
    expect(() => validateDsn("https://no-project-id@")).toThrow(/DSN/);
  });

  it("accepts subpath DSNs and rejects insecure non-loopback http DSNs", () => {
    expect(() => validateDsn("https://k@host/subpath/123")).not.toThrow();
    expect(() => validateDsn("http://example.com/123")).toThrow(/DSN|https/i);
    expect(() => validateDsn("http://k@127.0.0.1:9000/123")).not.toThrow();
  });

  it("redacts credentials from display", () => {
    expect(redactDsn("https://SECRETKEY@o1.ingest.sentry.io/42")).toBe(
      "https://o1.ingest.sentry.io",
    );
  });
});

describe("parseArgs flag ordering", () => {
  it("does not let boolean flags consume the command name", () => {
    expect(parseArgs(["--no-start", "install", "--state-dir", "/tmp/s"])).toEqual({
      command: "install",
      flags: { "no-start": true, "state-dir": "/tmp/s" },
    });
    expect(parseArgs(["--purge", "uninstall"])).toEqual({
      command: "uninstall",
      flags: { purge: true },
    });
    expect(parseArgs(["--state-dir=/tmp/s", "doctor"])).toEqual({
      command: "doctor",
      flags: { "state-dir": "/tmp/s" },
    });
  });
});

describe("doctor", () => {
  it("reports failures for an unconfigured install", async () => {
    const stateDir = tmpDir();
    const settingsPath = path.join(tmpDir(), "settings.json");
    const checks = await runDoctor({
      stateDir,
      settingsPath,
      env: { PATH: process.env.PATH ?? "" },
      fetchFn: (async () => {
        throw new Error("should not be called");
      }) as typeof fetch,
    });
    const byName = Object.fromEntries(checks.map((c) => [c.name, c]));
    expect(byName["state directory"]!.ok).toBe(true);
    expect(byName["export backend"]!.ok).toBe(false);
    expect(byName["daemon token"]!.ok).toBe(false);
    expect(byName["daemon discovery"]!.ok).toBe(false);
    expect(byName["claude hooks"]!.ok).toBe(false);
  });

  it("fails the sentry dsn check when the configured DSN is malformed", async () => {
    const stateDir = tmpDir();
    const settingsPath = path.join(tmpDir(), "settings.json");
    writeDaemonConfig(stateDir, { dsn: "not-a-dsn" });
    const checks = await runDoctor({
      stateDir,
      settingsPath,
      env: { SENTRY_DSN: undefined, PATH: process.env.PATH ?? "" } as NodeJS.ProcessEnv,
      fetchFn: (async () => {
        throw new Error("should not be called");
      }) as typeof fetch,
    });
    const byName = Object.fromEntries(checks.map((c) => [c.name, c]));
    expect(byName["export backend"]!.ok).toBe(false);
    expect(byName["export backend"]!.detail).toMatch(/invalid dsn/i);
  });

  it("passes the export backend check with only an OTLP endpoint configured", async () => {
    const stateDir = tmpDir();
    const settingsPath = path.join(tmpDir(), "settings.json");
    writeDaemonConfig(stateDir, { otlpEndpoint: "http://localhost:4318/v1/traces" });
    const checks = await runDoctor({
      stateDir,
      settingsPath,
      env: { SENTRY_DSN: undefined, AGENTTRACE_OTLP_ENDPOINT: undefined, PATH: process.env.PATH ?? "" } as NodeJS.ProcessEnv,
      fetchFn: (async () => {
        throw new Error("should not be called");
      }) as typeof fetch,
    });
    const byName = Object.fromEntries(checks.map((c) => [c.name, c]));
    expect(byName["export backend"]!.ok).toBe(true);
    expect(byName["export backend"]!.detail).toMatch(/otlp endpoint/i);
  });

  it("passes checks for a configured install with registered hooks", async () => {
    const stateDir = tmpDir();
    const settingsDir = tmpDir();
    const settingsPath = path.join(settingsDir, "settings.json");

    writeDaemonConfig(stateDir, { dsn: "https://k@o1.ingest.sentry.io/42" });
    registerAgentTraceHooks({ settingsPath, command: "agenttrace-claude-hook" });

    // Fake token + discovery pointing at a dead pid → daemon check fails but
    // everything else should pass.
    writeFileSync(path.join(stateDir, "daemon.token"), "t".repeat(32));
    writeFileSync(
      path.join(stateDir, "daemon.json"),
      JSON.stringify({
        host: "127.0.0.1",
        port: 1,
        pid: 999999,
        tokenPath: path.join(stateDir, "daemon.token"),
      }),
    );

    const checks = await runDoctor({
      stateDir,
      settingsPath,
      env: { SENTRY_DSN: undefined, PATH: process.env.PATH ?? "" } as NodeJS.ProcessEnv,
      fetchFn: (async () => new Response("{}", { status: 200 })) as typeof fetch,
    });
    const byName = Object.fromEntries(checks.map((c) => [c.name, c]));
    expect(byName["export backend"]!.ok).toBe(true);
    expect(byName["daemon token"]!.ok).toBe(true);
    expect(byName["claude hooks"]!.ok).toBe(true);
    expect(byName["daemon discovery"]!.ok).toBe(false); // pid 999999 not alive
    expect(byName["disk queue"]!.ok).toBe(true);
  });

  it("counts only record files in dead-letter depth, ignoring .reason sidecars", async () => {
    const stateDir = tmpDir();
    const settingsPath = path.join(tmpDir(), "settings.json");
    const deadDir = path.join(stateDir, "queue", "dead");
    mkdirSync(deadDir, { recursive: true });
    writeFileSync(path.join(deadDir, "000000000001-abc.json"), "{}");
    writeFileSync(path.join(deadDir, "000000000001-abc.json.reason"), "failed\n");

    const checks = await runDoctor({
      stateDir,
      settingsPath,
      env: { PATH: process.env.PATH ?? "" } as NodeJS.ProcessEnv,
      fetchFn: (async () => {
        throw new Error("should not be called");
      }) as typeof fetch,
    });
    const byName = Object.fromEntries(checks.map((c) => [c.name, c]));
    expect(byName["disk queue"]!.ok).toBe(false);
    expect(byName["disk queue"]!.detail).toContain("dead-letter=1");
  });

  it("refuses a non-loopback discovery file without reading the token or fetching", async () => {
    const stateDir = tmpDir();
    const settingsPath = path.join(tmpDir(), "settings.json");
    const tokenPath = path.join(stateDir, "daemon.token");
    writeFileSync(tokenPath, "t".repeat(32));
    writeFileSync(
      path.join(stateDir, "daemon.json"),
      JSON.stringify({ host: "evil.example", port: 4318, pid: process.pid, tokenPath }),
    );
    let fetched = false;
    const checks = await runDoctor({
      stateDir,
      settingsPath,
      env: { PATH: process.env.PATH ?? "" } as NodeJS.ProcessEnv,
      fetchFn: (async () => {
        fetched = true;
        return new Response("{}", { status: 200 });
      }) as typeof fetch,
    });
    const byName = Object.fromEntries(checks.map((c) => [c.name, c]));
    expect(byName["daemon discovery"]!.ok).toBe(false);
    expect(byName["daemon discovery"]!.detail).toMatch(/loopback|invalid/i);
    expect(fetched).toBe(false);
  });

  it("fails the codex hooks check when config.toml exists but is unreadable", async () => {
    const stateDir = tmpDir();
    const settingsPath = path.join(tmpDir(), "settings.json");
    const codexConfigPath = path.join(tmpDir(), "config.toml");
    mkdirSync(codexConfigPath);
    const checks = await runDoctor({
      stateDir,
      settingsPath,
      codexConfigPath,
      env: { PATH: process.env.PATH ?? "" } as NodeJS.ProcessEnv,
      fetchFn: (async () => {
        throw new Error("should not be called");
      }) as typeof fetch,
    });
    const byName = Object.fromEntries(checks.map((c) => [c.name, c]));
    expect(byName["codex hooks"]!.ok).toBe(false);
    expect(byName["codex hooks"]!.detail).toMatch(/unreadable/i);
  });
});
