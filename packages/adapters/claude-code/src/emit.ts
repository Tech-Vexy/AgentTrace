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
 * Resolves the local daemon endpoint. Explicit env vars win (used by tests and
 * advanced setups); otherwise the runtime discovery file published by the
 * daemon at `<stateDir>/daemon.json` is validated (loopback host + valid port)
 * before the local bearer token is read. Returns null when the daemon has not
 * been discovered — the hook must then fail open silently.
 */
export function resolveDaemonEndpoint(env: EndpointEnv = process.env): DaemonEndpoint | null {
  return resolveDaemonEndpointFromEnv(env);
}

/**
 * POSTs pending spans to the daemon's OTLP/HTTP traces endpoint.
 * Bounded by `timeoutMs`; any failure returns false so the caller keeps the
 * spans queued for the next hook invocation. Never throws.
 */
export async function flushPendingSpans(
  endpoint: DaemonEndpoint,
  spans: readonly AgentSpan[],
  timeoutMs = 1500,
): Promise<boolean> {
  if (spans.length === 0) {
    return true;
  }
  try {
    const payload = toOtlpExportRequest(spans, {
      serviceName: "claude-code",
      scopeName: "agenttrace-adapter-claude-code",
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
