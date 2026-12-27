import {
  resolveDaemonEndpointFromEnv,
  toOtlpExportRequest,
  type AgentSpan,
  type DaemonEndpoint,
} from "@agenttrace/core";

export type { DaemonEndpoint };

export interface EndpointEnv {
  AGENTTRACE_DAEMON_URL?: string | undefined;
  AGENTTRACE_AUTH_TOKEN?: string | undefined;
  AGENTTRACE_STATE_DIR?: string | undefined;
  HOME?: string | undefined;
}

/**
 * Resolves the local daemon endpoint from env or the validated discovery file.
 * Returns null when discovery is missing/invalid (non-loopback host, bad port).
 */
export function resolveDaemonEndpoint(env: EndpointEnv = process.env): DaemonEndpoint | null {
  return resolveDaemonEndpointFromEnv(env);
}

/** POSTs spans to the daemon. Never throws; returns false on any failure. */
export async function flushSpans(
  endpoint: DaemonEndpoint,
  spans: readonly AgentSpan[],
  timeoutMs = 1500,
): Promise<boolean> {
  if (spans.length === 0) {
    return true;
  }
  try {
    const payload = toOtlpExportRequest(spans, {
      serviceName: "codex",
      scopeName: "agenttrace-adapter-codex",
    });
    const res = await fetch(`${endpoint.url}/v1/traces`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${endpoint.token}`,
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
    });
    return res.ok;
  } catch {
    return false;
  }
}
