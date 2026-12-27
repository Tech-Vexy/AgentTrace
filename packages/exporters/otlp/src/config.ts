const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

export function isLoopbackHostname(hostname: string): boolean {
  return LOOPBACK_HOSTS.has(hostname.toLowerCase());
}

export interface OtlpExporterConfigInput {
  /**
   * OTLP/HTTP traces endpoint, e.g.
   * `http://localhost:4318/v1/traces` or `https://collector.example.com/v1/traces`.
   */
  endpoint: string;
  /**
   * Request timeout in milliseconds. Defaults to 10000ms.
   */
  timeoutMs?: number | undefined;
  /**
   * Optional extra HTTP headers (e.g., `authorization` for collectors that
   * require one).
   */
  headers?: Record<string, string> | undefined;
  /**
   * Optional service identity attached to exported OTLP resources.
   */
  serviceName?: string | undefined;
  serviceVersion?: string | undefined;
}

export interface ResolvedOtlpExporterConfig {
  endpoint: string;
  timeoutMs: number;
  headers: Record<string, string>;
  serviceName: string;
  serviceVersion: string;
}

export function resolveOtlpConfig(
  input: OtlpExporterConfigInput,
): ResolvedOtlpExporterConfig {
  let parsedEndpoint: URL;
  try {
    parsedEndpoint = new URL(input.endpoint);
  } catch {
    throw new Error("Invalid OTLP endpoint URL");
  }

  if (
    parsedEndpoint.protocol !== "https:" &&
    !(parsedEndpoint.protocol === "http:" && isLoopbackHostname(parsedEndpoint.hostname))
  ) {
    throw new Error(
      "OTLP endpoint must use https:// (http:// is only allowed for loopback testing)",
    );
  }

  return {
    endpoint: parsedEndpoint.toString(),
    timeoutMs: input.timeoutMs ?? 10_000,
    headers: { ...(input.headers ?? {}) },
    serviceName: input.serviceName ?? "agenttrace",
    serviceVersion: input.serviceVersion ?? "0.1.0",
  };
}
