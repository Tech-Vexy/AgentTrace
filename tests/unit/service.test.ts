import { describe, expect, it } from "vitest";
import { launchdPlist, systemdUnit } from "@agenttrace/cli";

describe("service unit escaping", () => {
  it("quotes and escapes the systemd environment state dir (spaces and %)", () => {
    const unit = systemdUnit("/tmp/agent trace/%h");
    expect(unit).toContain('Environment="AGENTTRACE_STATE_DIR=/tmp/agent trace/%%h"');
    expect(unit).toContain("--state-dir '/tmp/agent trace/%%h'");
    expect(unit).toContain("ExecStart=");
  });

  it("XML-escapes every launchd plist value", () => {
    const plist = launchdPlist(`/tmp/a&b<c>"d'e`, {
      HOME: `/Users/me&<x>"y'`,
    } as NodeJS.ProcessEnv);
    expect(plist).toContain("/tmp/a&amp;b&lt;c&gt;&quot;d&apos;e");
    expect(plist).toContain("/Users/me&amp;&lt;x&gt;&quot;y&apos;");
    expect(plist).not.toContain('a&b<c>"d\'e');
  });
});
