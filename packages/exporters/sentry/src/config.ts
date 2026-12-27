export interface SentryExporterConfigInput {
  /**
   * Explicit OTLP/HTTP traces endpoint, e.g.
   * `https://o0.ingest.sentry.io/api/12345/integration/otlp/v1/traces`
   */
  endpoint?: string | undefined;
  /**
   * Sentry project public key (ingestion key, not an administrative OAuth token).
   */
  publicKey?: string | undefined;
  /**
   * Optional Sentry project DSN used to derive `endpoint` and `publicKey`.
   */
  dsn?: string | undefined;
  /**
   * Request timeout in milliseconds. Defaults to 10000ms.
   */
  timeoutMs?: number | undefined;
  /**
   * Optional extra HTTP headers (e.g., for testing against a local collector).
   */
  extraHeaders?: Record<string, string> | undefined;
  /**
   * Optional service identity attached to exported OTLP resources.
   */
  serviceName?: string | undefined;
  serviceVersion?: string | undefined;
}

export interface ResolvedSentryExporterConfig {
  endpoint: string;
  publicKey: string;
  timeoutMs: number;
  extraHeaders: Record<string, string>;
  serviceName: string;
  serviceVersion: string;
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

export function isLoopbackHostname(hostname: string): boolean {
  return LOOPBACK_HOSTS.has(hostname.toLowerCase());
}

/**
 * Derives Sentry's OTLP/HTTP traces endpoint and public key from a project DSN.
 * Note: A DSN is a public ingestion identifier, NOT an administrative API token.
 */
export function parseSentryDsn(dsn: string): {
  endpoint: string;
  publicKey: string;
  projectId: string;
  host: string;
} {
  let parsed: URL;
  try {
    parsed = new URL(dsn);
  } catch {
    throw new Error("Invalid Sentry DSN URL");
  }

  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLoopbackHostname(parsed.hostname))) {
    throw new Error("Sentry DSN must use https:// (http:// is only allowed for loopback testing)");
  }

  const publicKey = parsed.username;
  if (!publicKey) {
    throw new Error("Sentry DSN is missing the public key");
  }

  const segments = parsed.pathname.split("/").filter(Boolean);
  const projectId = segments.at(-1);
  if (!projectId || !/^\d+$/.test(projectId)) {
    throw new Error("Sentry DSN is missing a numeric project ID");
  }

  const basePath = segments.length > 1 ? `/${segments.slice(0, -1).join("/")}` : "";
  const endpoint = `${parsed.protocol}//${parsed.host}${basePath}/api/${projectId}/integration/otlp/v1/traces`;

  return {
    endpoint,
    publicKey,
    projectId,
    host: parsed.host,
  };
}

export function resolveSentryConfig(
  input: SentryExporterConfigInput,
): ResolvedSentryExporterConfig {
  let endpoint = input.endpoint;
  let publicKey = input.publicKey;

  if (input.dsn) {
    const derived = parseSentryDsn(input.dsn);
    endpoint = endpoint ?? derived.endpoint;
    publicKey = publicKey ?? derived.publicKey;
  }

  if (!endpoint) {
    throw new Error("Sentry exporter requires either `endpoint` or `dsn`");
  }
  if (!publicKey) {
    throw new Error("Sentry exporter requires either `publicKey` or `dsn`");
  }

  let parsedEndpoint: URL;
  try {
    parsedEndpoint = new URL(endpoint);
  } catch {
    throw new Error("Invalid Sentry OTLP endpoint URL");
  }

  if (
    parsedEndpoint.protocol !== "https:" &&
    !(parsedEndpoint.protocol === "http:" && isLoopbackHostname(parsedEndpoint.hostname))
  ) {
    throw new Error(
      "Sentry OTLP endpoint must use https:// (http:// is only allowed for loopback testing)",
    );
  }

  return {
    endpoint: parsedEndpoint.toString(),
    publicKey,
    timeoutMs: input.timeoutMs ?? 10_000,
    extraHeaders: { ...(input.extraHeaders ?? {}) },
    serviceName: input.serviceName ?? "agenttrace",
    serviceVersion: input.serviceVersion ?? "0.1.0",
  };
}
