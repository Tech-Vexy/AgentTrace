import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const SERVICE_NAME = "agenttrace";

export interface ServiceInstallResult {
  kind: "systemd-user" | "launchd" | "manual";
  /** Unit file that was written (or would be written for "manual"). */
  unitPath: string;
  /** Human-readable follow-up notes. */
  notes: string[];
}

function cliEntrypoint(): string {
  // dist/index.js inside this package; works for both repo and global installs.
  return fileURLToPath(new URL("./index.js", import.meta.url));
}

function shQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function systemdEscape(value: string): string {
  // `%` is a systemd specifier prefix and must be doubled inside unit files.
  return value.replace(/%/g, "%%");
}

function systemdQuote(value: string): string {
  // Quote one ExecStart argv token; single quotes keep shell metacharacters
  // inert. The value is already specifier-escaped.
  return shQuote(value);
}

function systemdEnvAssignment(name: string, value: string): string {
  const escaped = value
    .replace(/\\/g, "\\\\")
    .replace(/%/g, "%%")
    .replace(/"/g, '\\"');
  return `"${name}=${escaped}"`;
}

function xmlEscape(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function homeDir(env: NodeJS.ProcessEnv): string {
  return env.HOME ?? env.USERPROFILE ?? os.homedir();
}

function findOnPath(name: string, env: NodeJS.ProcessEnv): boolean {
  const pathEnv = env.PATH ?? "";
  return pathEnv
    .split(path.delimiter)
    .some((dir) => dir && existsSync(path.join(dir, name)));
}

function hasSystemdUser(env: NodeJS.ProcessEnv): boolean {
  if (process.platform !== "linux" || !findOnPath("systemctl", env)) {
    return false;
  }
  const uid = typeof process.getuid === "function" ? process.getuid() : -1;
  return uid >= 0 && existsSync(`/run/user/${uid}`);
}

export function systemdUnit(stateDir: string, _env: NodeJS.ProcessEnv = process.env): string {
  const exec = `${systemdQuote(systemdEscape(process.execPath))} ${systemdQuote(
    systemdEscape(cliEntrypoint()),
  )} daemon --state-dir ${systemdQuote(systemdEscape(stateDir))}`;
  return [
    "[Unit]",
    "Description=AgentTrace local telemetry daemon",
    "After=network-online.target",
    "Wants=network-online.target",
    "",
    "[Service]",
    `ExecStart=${exec}`,
    "Restart=on-failure",
    "RestartSec=2",
    `Environment=${systemdEnvAssignment("AGENTTRACE_STATE_DIR", stateDir)}`,
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n");
}

export function launchdPlist(
  stateDir: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const home = homeDir(env);
  const stdout = path.join(stateDir, "daemon.log");
  const stderr = path.join(stateDir, "daemon.log");
  const args = [process.execPath, cliEntrypoint(), "daemon", "--state-dir", stateDir];
  const argXml = args.map((a) => `      <string>${xmlEscape(a)}</string>`).join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>ai.agenttrace.daemon</string>
  <key>ProgramArguments</key>
  <array>
${argXml}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>AGENTTRACE_STATE_DIR</key>
    <string>${xmlEscape(stateDir)}</string>
    <key>HOME</key>
    <string>${xmlEscape(home)}</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${xmlEscape(stdout)}</string>
  <key>StandardErrorPath</key>
  <string>${xmlEscape(stderr)}</string>
</dict>
</plist>
`;
}

export interface ServiceOptions {
  stateDir: string;
  env?: NodeJS.ProcessEnv | undefined;
  /** Skip actually starting/enabling the service (unit file only). */
  noStart?: boolean | undefined;
}

/**
 * Installs the daemon as a user-level OS service. Falls back to writing the
 * unit file plus manual instructions when no supported service manager is
 * available.
 */
export function installService(options: ServiceOptions): ServiceInstallResult {
  const stateDir = options.stateDir;
  const env = options.env ?? process.env;
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const notes: string[] = [];

  if (hasSystemdUser(env)) {
    const unitDir = path.join(homeDir(env), ".config", "systemd", "user");
    const unitPath = path.join(unitDir, `${SERVICE_NAME}.service`);
    mkdirSync(unitDir, { recursive: true });
    writeFileSync(unitPath, systemdUnit(stateDir, env), { mode: 0o644 });

    if (!options.noStart) {
      spawnSync("systemctl", ["--user", "daemon-reload"], { stdio: "inherit" });
      const enable = spawnSync(
        "systemctl",
        ["--user", "enable", "--now", `${SERVICE_NAME}.service`],
        { stdio: "inherit" },
      );
      if (enable.status !== 0) {
        notes.push(
          `systemctl enable failed; start manually with: systemctl --user start ${SERVICE_NAME}.service`,
        );
      }
    } else {
      notes.push(
        `Unit written to ${unitPath}. Enable with: systemctl --user daemon-reload && systemctl --user enable --now ${SERVICE_NAME}.service`,
      );
    }
    return { kind: "systemd-user", unitPath, notes };
  }

  if (process.platform === "darwin") {
    const agentsDir = path.join(homeDir(env), "Library", "LaunchAgents");
    const plistPath = path.join(agentsDir, `ai.agenttrace.daemon.plist`);
    mkdirSync(agentsDir, { recursive: true });
    writeFileSync(plistPath, launchdPlist(stateDir, env), { mode: 0o644 });

    if (!options.noStart) {
      const domain = `gui/${typeof process.getuid === "function" ? process.getuid() : 501}`;
      spawnSync("launchctl", ["bootout", domain, plistPath], { stdio: "ignore" });
      const boot = spawnSync("launchctl", ["bootstrap", domain, plistPath], {
        stdio: "inherit",
      });
      if (boot.status !== 0) {
        notes.push(
          `launchctl bootstrap failed; load manually with: launchctl bootstrap ${domain} ${plistPath}`,
        );
      }
    } else {
      notes.push(
        `Plist written to ${plistPath}. Load with: launchctl bootstrap gui/$(id -u) ${plistPath}`,
      );
    }
    return { kind: "launchd", unitPath: plistPath, notes };
  }

  const fallbackPath = path.join(stateDir, `${SERVICE_NAME}.service`);
  writeFileSync(fallbackPath, systemdUnit(stateDir, env), { mode: 0o644 });
  notes.push(
    `No supported service manager detected. A systemd unit template was written to ${fallbackPath}.`,
    "Run the daemon in the foreground with: agenttrace daemon",
    "Or install it manually under your init system of choice.",
  );
  return { kind: "manual", unitPath: fallbackPath, notes };
}

export interface ServiceUninstallResult {
  removed: boolean;
  notes: string[];
}

export function uninstallService(options: {
  stateDir: string;
  env?: NodeJS.ProcessEnv | undefined;
}): ServiceUninstallResult {
  const env = options.env ?? process.env;
  const notes: string[] = [];
  let removed = false;

  if (hasSystemdUser(env)) {
    spawnSync("systemctl", ["--user", "disable", "--now", `${SERVICE_NAME}.service`], {
      stdio: "ignore",
    });
    const unitPath = path.join(
      homeDir(env),
      ".config",
      "systemd",
      "user",
      `${SERVICE_NAME}.service`,
    );
    if (existsSync(unitPath)) {
      rmSync(unitPath, { force: true });
      removed = true;
    }
    spawnSync("systemctl", ["--user", "daemon-reload"], { stdio: "ignore" });
    return { removed, notes };
  }

  if (process.platform === "darwin") {
    const plistPath = path.join(
      homeDir(env),
      "Library",
      "LaunchAgents",
      "ai.agenttrace.daemon.plist",
    );
    if (existsSync(plistPath)) {
      const domain = `gui/${typeof process.getuid === "function" ? process.getuid() : 501}`;
      spawnSync("launchctl", ["bootout", domain, plistPath], { stdio: "ignore" });
      rmSync(plistPath, { force: true });
      removed = true;
    }
    return { removed, notes };
  }

  const fallbackPath = path.join(options.stateDir, `${SERVICE_NAME}.service`);
  if (existsSync(fallbackPath)) {
    rmSync(fallbackPath, { force: true });
    removed = true;
  }
  if (!removed) {
    notes.push("No AgentTrace service installation found.");
  }
  return { removed, notes };
}

export function serviceStatus(options: {
  env?: NodeJS.ProcessEnv | undefined;
} = {}): { kind: string; active: boolean | null; detail: string } {
  const env = options.env ?? process.env;
  if (hasSystemdUser(env)) {
    const res = spawnSync(
      "systemctl",
      ["--user", "is-active", `${SERVICE_NAME}.service`],
      { encoding: "utf8" },
    );
    const state = (res.stdout ?? "").trim();
    return {
      kind: "systemd-user",
      active: state === "active",
      detail: state || "unknown",
    };
  }
  if (process.platform === "darwin") {
    const plistPath = path.join(
      homeDir(env),
      "Library",
      "LaunchAgents",
      "ai.agenttrace.daemon.plist",
    );
    return {
      kind: "launchd",
      active: existsSync(plistPath) ? null : false,
      detail: existsSync(plistPath) ? "installed (plist present)" : "not installed",
    };
  }
  return { kind: "none", active: null, detail: "no service manager detected" };
}

export function readServiceUnit(env: NodeJS.ProcessEnv = process.env): string | null {
  const home = homeDir(env);
  const candidates = [
    path.join(home, ".config", "systemd", "user", `${SERVICE_NAME}.service`),
    path.join(home, "Library", "LaunchAgents", "ai.agenttrace.daemon.plist"),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      try {
        return readFileSync(candidate, "utf8");
      } catch {
        return null;
      }
    }
  }
  return null;
}
