import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { SpawnOptions } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import { registerAgentTraceHooks } from "@agenttrace/adapter-claude-code";
import {
  buildClaudeLaunchSettings,
  createClaudeLaunchSettings,
  ensureDaemon,
  injectCodexNotify,
  launchHarness,
  parseLaunchArgs,
  prepareCodexHome,
  runLaunch,
  splitCommandLine,
  type LaunchChild,
} from "@agenttrace/cli";

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) {
    rmSync(dirs.pop()!, { recursive: true, force: true });
  }
});

function tmpDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "at-launch-"));
  dirs.push(dir);
  return dir;
}

interface SpawnCall {
  command: string;
  args: string[];
  options: SpawnOptions;
}

function fakeChild(exitCode = 0): LaunchChild {
  const child = {
    once(event: string, listener: (...args: unknown[]) => void) {
      if (event === "exit") {
        setTimeout(() => listener(exitCode, null), 0);
      }
      return child;
    },
    kill() {
      return true;
    },
  };
  return child as unknown as LaunchChild;
}

function recordingSpawn(exitCode = 0): {
  calls: SpawnCall[];
  spawnFn: (command: string, args: readonly string[], options: SpawnOptions) => LaunchChild;
} {
  const calls: SpawnCall[] = [];
  return {
    calls,
    spawnFn: (command, args, options) => {
      calls.push({ command, args: [...args], options });
      return fakeChild(exitCode);
    },
  };
}

const noFetch = (async () => {
  throw new Error("daemon not running");
}) as unknown as typeof fetch;

describe("parseLaunchArgs", () => {
  it("takes the harness and passes the rest through", () => {
    const parsed = parseLaunchArgs(["claude", "--model", "sonnet", "-p", "hi"]);
    expect(parsed.harness).toBe("claude");
    expect(parsed.args).toEqual(["--model", "sonnet", "-p", "hi"]);
  });

  it("accepts a state dir before the harness and a -- separator", () => {
    const parsed = parseLaunchArgs(["--state-dir", "/tmp/s", "codex", "--", "--full-auto"]);
    expect(parsed.harness).toBe("codex");
    expect(parsed.stateDir).toBe("/tmp/s");
    expect(parsed.args).toEqual(["--full-auto"]);
  });

  it("reports an unknown harness as null", () => {
    expect(parseLaunchArgs(["vim"]).harness).toBeNull();
    expect(parseLaunchArgs(["--help"]).help).toBe(true);
  });
});

describe("claude launch settings", () => {
  it("registers the hook for every lifecycle event", () => {
    const settings = buildClaudeLaunchSettings("agenttrace-claude-hook");
    expect(Object.keys(settings.hooks).length).toBeGreaterThan(5);
    expect(settings.hooks["PreToolUse"]).toEqual([
      { hooks: [{ type: "command", command: "agenttrace-claude-hook" }] },
    ]);
  });

  it("writes a 0600 settings file and removes it on cleanup", () => {
    const root = tmpDir();
    const created = createClaudeLaunchSettings("cmd", root);
    expect(statSync(created.settingsPath).mode & 0o777).toBe(0o600);
    const parsed = JSON.parse(readFileSync(created.settingsPath, "utf8"));
    expect(parsed.hooks).toBeTypeOf("object");
    created.cleanup();
    expect(existsSync(created.settingsPath)).toBe(false);
  });
});

describe("injectCodexNotify", () => {
  it("adds notify above existing keys and tables", () => {
    const toml = 'model = "gpt-5"\n\n[sandbox_workspace_write]\nnetwork_access = false\n';
    const next = injectCodexNotify(toml, ["/bin/hook"]);
    expect(next.startsWith('notify = ["/bin/hook"]\n')).toBe(true);
    expect(next).toContain('model = "gpt-5"');
    expect(next).toContain("[sandbox_workspace_write]");
  });

  it("replaces an existing top-level notify, single or multi-line", () => {
    const single = 'notify = ["notify-send", "Codex"]\nmodel = "gpt-5"\n';
    expect(injectCodexNotify(single, ["/bin/hook"])).toBe(
      'notify = ["/bin/hook"]\nmodel = "gpt-5"\n',
    );

    const multi = 'notify = [\n  "notify-send",\n  "Codex"\n]\nmodel = "gpt-5"\n';
    expect(injectCodexNotify(multi, ["/bin/hook"])).toBe(
      'notify = ["/bin/hook"]\nmodel = "gpt-5"\n',
    );
  });

  it("leaves a notify key inside a table alone", () => {
    const toml = 'model = "gpt-5"\n\n[tui]\nnotify = ["x"]\n';
    const next = injectCodexNotify(toml, ["/bin/hook"]);
    expect(next.startsWith('notify = ["/bin/hook"]')).toBe(true);
    expect(next).toContain('notify = ["x"]');
  });

  it("handles an empty config and escapes paths", () => {
    // TOML basic strings use the same escape rules, so `\` becomes `\\`.
    expect(injectCodexNotify("", ["C:\\hooks\\notify.js"])).toBe(
      'notify = ["C:\\\\hooks\\\\notify.js"]\n',
    );
  });
});

describe("prepareCodexHome", () => {
  it("copies credentials and config into an isolated home", () => {
    const stateDir = tmpDir();
    const source = tmpDir();
    writeFileSync(path.join(source, "auth.json"), '{"token":"secret"}');
    writeFileSync(path.join(source, "config.toml"), 'model = "gpt-5"\n');
    chmodSync(path.join(source, "auth.json"), 0o600);

    const home = prepareCodexHome({
      stateDir,
      sourceHome: source,
      notifyArgs: ["/bin/agenttrace-codex-notify"],
    });

    expect(home).toBe(path.join(stateDir, "harness", "codex"));
    expect(readFileSync(path.join(home, "auth.json"), "utf8")).toBe('{"token":"secret"}');
    expect(statSync(path.join(home, "auth.json")).mode & 0o777).toBe(0o600);
    const config = readFileSync(path.join(home, "config.toml"), "utf8");
    expect(config.startsWith('notify = ["/bin/agenttrace-codex-notify"]')).toBe(true);
    expect(config).toContain('model = "gpt-5"');
    // The user's own config is untouched.
    expect(readFileSync(path.join(source, "config.toml"), "utf8")).toBe('model = "gpt-5"\n');
  });

  it("keeps an existing codex home when the source has no config", () => {
    const stateDir = tmpDir();
    const source = tmpDir();
    const home = prepareCodexHome({ stateDir, sourceHome: source, notifyArgs: ["/bin/hook"] });
    expect(readFileSync(path.join(home, "config.toml"), "utf8")).toBe('notify = ["/bin/hook"]\n');
    expect(existsSync(path.join(home, "auth.json"))).toBe(false);
  });
});

describe("ensureDaemon", () => {
  function writeDiscovery(stateDir: string): void {
    const tokenPath = path.join(stateDir, "daemon.token");
    writeFileSync(tokenPath, "t".repeat(32));
    writeFileSync(
      path.join(stateDir, "daemon.json"),
      JSON.stringify({ host: "127.0.0.1", port: 4318, pid: process.pid, tokenPath }),
    );
  }

  it("reuses a live daemon", async () => {
    const stateDir = tmpDir();
    writeDiscovery(stateDir);
    const status = await ensureDaemon({
      stateDir,
      env: { HOME: tmpDir() } as NodeJS.ProcessEnv,
      fetchFn: (async () => new Response("{}", { status: 200 })) as typeof fetch,
    });
    expect(status).toEqual({ ok: true, url: "http://127.0.0.1:4318", started: false });
  });

  it("reports a missing DSN without starting anything", async () => {
    const stateDir = tmpDir();
    let spawned = false;
    const status = await ensureDaemon({
      stateDir,
      env: { HOME: tmpDir() } as NodeJS.ProcessEnv,
      fetchFn: noFetch,
      spawnDaemon: () => {
        spawned = true;
        return {};
      },
    });
    expect(status.ok).toBe(false);
    expect(status.reason).toBe("not-configured");
    expect(spawned).toBe(false);
  });

  it("starts a detached daemon and waits for health", async () => {
    const stateDir = tmpDir();
    const calls: string[][] = [];
    const status = await ensureDaemon({
      stateDir,
      env: { SENTRY_DSN: "https://k@o1.ingest.sentry.io/42" } as NodeJS.ProcessEnv,
      spawnDaemon: (_command, args) => {
        calls.push(args);
        writeDiscovery(stateDir);
        return { unref: () => undefined };
      },
      fetchFn: (async () => new Response("{}", { status: 200 })) as typeof fetch,
      sleep: async () => undefined,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain("daemon");
    expect(status.ok).toBe(true);
    expect(status.started).toBe(true);
  });
});

describe("launchHarness", () => {
  it("launches claude with temporary settings and passthrough args", async () => {
    const stateDir = tmpDir();
    const home = tmpDir();
    const spawn = recordingSpawn(0);

    const result = await launchHarness("claude", ["--model", "sonnet"], {
      stateDir,
      env: { HOME: home } as NodeJS.ProcessEnv,
      fetchFn: noFetch,
      spawnHarness: spawn.spawnFn,
      hooksCommand: "agenttrace-claude-hook",
      tmpRoot: tmpDir(),
      write: () => undefined,
    });

    expect(result.exitCode).toBe(0);
    expect(spawn.calls).toHaveLength(1);
    const call = spawn.calls[0]!;
    expect(call.command).toBe("claude");
    expect(call.args.slice(0, 2)).toEqual(["--settings", expect.any(String)]);
    expect(call.args.slice(2)).toEqual(["--model", "sonnet"]);
    expect(call.options.env?.AGENTTRACE_STATE_DIR).toBe(stateDir);
    // The temporary settings file must be gone after the session.
    expect(existsSync(call.args[1]!)).toBe(false);
  });

  it("does not add hooks twice when they are already in user settings", async () => {
    const stateDir = tmpDir();
    const home = tmpDir();
    const settingsDir = path.join(home, ".claude");
    mkdirSync(settingsDir, { recursive: true });
    registerAgentTraceHooks({
      settingsPath: path.join(settingsDir, "settings.json"),
      command: "agenttrace-claude-hook",
    });
    const spawn = recordingSpawn(3);

    const result = await launchHarness("claude", ["-p", "hi"], {
      stateDir,
      env: { HOME: home } as NodeJS.ProcessEnv,
      fetchFn: noFetch,
      spawnHarness: spawn.spawnFn,
      hooksCommand: "agenttrace-claude-hook",
      tmpRoot: tmpDir(),
      write: () => undefined,
    });

    expect(result.exitCode).toBe(3);
    expect(spawn.calls[0]!.args).toEqual(["-p", "hi"]);
    expect(result.settingsPath).toBeUndefined();
  });

  it("launches codex with an isolated CODEX_HOME", async () => {
    const stateDir = tmpDir();
    const home = tmpDir();
    mkdirSync(path.join(home, ".codex"), { recursive: true });
    writeFileSync(path.join(home, ".codex", "config.toml"), 'model = "gpt-5"\n');
    const spawn = recordingSpawn(0);

    const result = await launchHarness("codex", ["--full-auto"], {
      stateDir,
      env: { HOME: home } as NodeJS.ProcessEnv,
      fetchFn: noFetch,
      spawnHarness: spawn.spawnFn,
      notifyArgs: ["/bin/agenttrace-codex-notify"],
      write: () => undefined,
    });

    expect(result.exitCode).toBe(0);
    const call = spawn.calls[0]!;
    expect(call.command).toBe("codex");
    expect(call.args).toEqual(["--full-auto"]);
    expect(call.options.env?.CODEX_HOME).toBe(path.join(stateDir, "harness", "codex"));
    expect(readFileSync(path.join(call.options.env!.CODEX_HOME!, "config.toml"), "utf8")).toContain(
      "notify = [\"/bin/agenttrace-codex-notify\"]",
    );
  });
});

describe("runLaunch", () => {
  it("prints usage and exits 1 for an unknown harness", async () => {
    const lines: string[] = [];
    const code = await runLaunch(["vim"], {
      stateDir: tmpDir(),
      write: (line) => lines.push(line),
    });
    expect(code).toBe(1);
    expect(lines.join("\n")).toContain("agenttrace launch");
  });

  it("returns the harness exit code", async () => {
    const spawn = recordingSpawn(7);
    const code = await runLaunch(["codex"], {
      stateDir: tmpDir(),
      env: { HOME: tmpDir() } as NodeJS.ProcessEnv,
      fetchFn: noFetch,
      spawnHarness: spawn.spawnFn,
      notifyArgs: ["/bin/hook"],
      write: () => undefined,
    });
    expect(code).toBe(7);
  });
});

describe("splitCommandLine", () => {
  it("splits plain and quoted arguments", () => {
    expect(splitCommandLine("/usr/bin/node /opt/hook.js")).toEqual([
      "/usr/bin/node",
      "/opt/hook.js",
    ]);
    expect(splitCommandLine('"/Program Files/node" hook.js')).toEqual([
      "/Program Files/node",
      "hook.js",
    ]);
  });
});
