import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  CLAUDE_HOOK_EVENTS,
  isAgentTraceHookCommand,
  listAgentTraceHookEvents,
  registerAgentTraceHooks,
  unregisterAgentTraceHooks,
} from "@agenttrace/adapter-claude-code";

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) {
    rmSync(dirs.pop()!, { recursive: true, force: true });
  }
});

function tmpSettings(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "at-hooks-"));
  dirs.push(dir);
  return path.join(dir, "settings.json");
}

const CMD = "agenttrace-claude-hook";

describe("claude hook registration", () => {
  it("creates a settings file with all adapter events", () => {
    const settingsPath = tmpSettings();
    const result = registerAgentTraceHooks({ settingsPath, command: CMD });

    expect(result.created).toBe(true);
    expect(result.events.sort()).toEqual([...CLAUDE_HOOK_EVENTS].sort());

    const settings = JSON.parse(readFileSync(settingsPath, "utf8"));
    for (const event of CLAUDE_HOOK_EVENTS) {
      const groups = settings.hooks[event];
      expect(groups).toHaveLength(1);
      expect(groups[0].hooks[0]).toEqual({ type: "command", command: CMD });
    }
  });

  it("is idempotent and preserves unrelated settings and hooks", () => {
    const settingsPath = tmpSettings();
    writeFileSync(
      settingsPath,
      JSON.stringify({
        model: "claude-opus",
        hooks: {
          PreToolUse: [
            { matcher: "Bash", hooks: [{ type: "command", command: "echo hi" }] },
          ],
          Notification: [
            { hooks: [{ type: "command", command: "notify-send done" }] },
          ],
        },
      }),
    );

    const first = registerAgentTraceHooks({ settingsPath, command: CMD });
    expect(first.events).toContain("PreToolUse");
    expect(first.events).toContain("Stop");
    expect(first.events).not.toContain("Notification");

    const afterFirst = readFileSync(settingsPath, "utf8");
    const second = registerAgentTraceHooks({ settingsPath, command: CMD });
    expect(second.events).toEqual([]);
    expect(readFileSync(settingsPath, "utf8")).toBe(afterFirst);

    const settings = JSON.parse(afterFirst);
    expect(settings.model).toBe("claude-opus");
    // Foreign hook preserved alongside ours in the same event.
    const preToolUse = settings.hooks.PreToolUse;
    expect(preToolUse).toHaveLength(2);
    expect(preToolUse[0].hooks[0].command).toBe("echo hi");
    expect(preToolUse[0].matcher).toBe("Bash");
    // Untouched event preserved verbatim.
    expect(settings.hooks.Notification[0].hooks[0].command).toBe("notify-send done");
  });

  it("replaces a stale AgentTrace command", () => {
    const settingsPath = tmpSettings();
    registerAgentTraceHooks({
      settingsPath,
      command: '"node" "/repo/packages/adapters/claude-code/dist/hook.js"',
    });
    const result = registerAgentTraceHooks({ settingsPath, command: CMD });
    expect(result.events.length).toBe(CLAUDE_HOOK_EVENTS.length);

    const settings = JSON.parse(readFileSync(settingsPath, "utf8"));
    for (const event of CLAUDE_HOOK_EVENTS) {
      const ours = settings.hooks[event].flatMap((g: { hooks: { command: string }[] }) =>
        g.hooks.filter((h) => isAgentTraceHookCommand(h.command)),
      );
      expect(ours).toHaveLength(1);
      expect(ours[0]!.command).toBe(CMD);
    }
  });

  it("unregister removes only AgentTrace hooks and prunes empty groups", () => {
    const settingsPath = tmpSettings();
    writeFileSync(
      settingsPath,
      JSON.stringify({
        hooks: {
          Stop: [
            { hooks: [{ type: "command", command: "agenttrace-claude-hook" }] },
            { hooks: [{ type: "command", command: "echo keep" }] },
          ],
          SessionEnd: [
            { hooks: [{ type: "command", command: "agenttrace-claude-hook" }] },
          ],
        },
        other: 1,
      }),
    );

    const result = unregisterAgentTraceHooks({ settingsPath });
    expect(result.events.sort()).toEqual(["SessionEnd", "Stop"]);

    const settings = JSON.parse(readFileSync(settingsPath, "utf8"));
    expect(settings.other).toBe(1);
    expect(settings.hooks.Stop).toHaveLength(1);
    expect(settings.hooks.Stop[0].hooks[0].command).toBe("echo keep");
    expect(settings.hooks.SessionEnd).toBeUndefined();
  });

  it("unregister on a file without AgentTrace hooks is a no-op", () => {
    const settingsPath = tmpSettings();
    writeFileSync(settingsPath, JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "x" }] }] } }));
    const before = readFileSync(settingsPath, "utf8");
    const result = unregisterAgentTraceHooks({ settingsPath });
    expect(result.events).toEqual([]);
    expect(JSON.parse(readFileSync(settingsPath, "utf8"))).toEqual(
      JSON.parse(before),
    );
  });

  it("refuses to clobber malformed settings JSON", () => {
    const settingsPath = tmpSettings();
    writeFileSync(settingsPath, "{ not json");
    expect(() =>
      registerAgentTraceHooks({ settingsPath, command: CMD }),
    ).toThrow();
    expect(readFileSync(settingsPath, "utf8")).toBe("{ not json");
  });

  it("lists registered events for doctor checks", () => {
    const settingsPath = tmpSettings();
    expect(listAgentTraceHookEvents(settingsPath)).toEqual([]);
    registerAgentTraceHooks({ settingsPath, command: CMD, events: ["Stop", "SessionEnd"] });
    expect(listAgentTraceHookEvents(settingsPath)).toEqual(["SessionEnd", "Stop"]);
  });
});
