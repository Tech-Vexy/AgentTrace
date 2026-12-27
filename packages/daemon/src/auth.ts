import { randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { writeFileAtomic } from "@agenttrace/core";

export interface RuntimeDiscoveryInfo {
  host: "127.0.0.1";
  port: number;
  pid: number;
  tokenPath: string;
  startedAt: string;
}

/**
 * Loads an existing local authentication token or creates a new one with 0600 permissions.
 */
export function loadOrCreateAuthToken(tokenPath: string): string {
  if (existsSync(tokenPath)) {
    const existing = readFileSync(tokenPath, "utf8").trim();
    if (existing.length >= 24) {
      return existing;
    }
  }
  const token = randomBytes(32).toString("base64url");
  writeFileAtomic(tokenPath, `${token}\n`, 0o600);
  return token;
}

/**
 * Verifies an Authorization Bearer header in constant time.
 */
export function verifyBearerToken(
  authorizationHeader: string | undefined,
  expectedToken: string,
): boolean {
  if (!authorizationHeader) {
    return false;
  }
  const match = /^Bearer\s+(\S+)$/i.exec(authorizationHeader.trim());
  if (!match || !match[1]) {
    return false;
  }
  const providedBuf = Buffer.from(match[1], "utf8");
  const expectedBuf = Buffer.from(expectedToken, "utf8");
  if (providedBuf.length !== expectedBuf.length) {
    return false;
  }
  return timingSafeEqual(providedBuf, expectedBuf);
}

export function publishDiscoveryInfo(discoveryPath: string, info: RuntimeDiscoveryInfo): void {
  writeFileAtomic(discoveryPath, `${JSON.stringify(info, null, 2)}\n`, 0o600);
}
