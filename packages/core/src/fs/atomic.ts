import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";

/**
 * Writes `content` to `filePath` atomically: a unique temp file in the same
 * directory is written, chmodded to `mode`, then renamed over the target.
 * Parent directories are created with 0700 permissions.
 */
export function writeFileAtomic(filePath: string, content: string, mode = 0o600): void {
  const dir = path.dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(tmpPath, content, { encoding: "utf8", mode });
  chmodSync(tmpPath, mode);
  renameSync(tmpPath, filePath);
}
