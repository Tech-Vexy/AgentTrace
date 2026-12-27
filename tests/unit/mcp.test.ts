import { describe, expect, it } from "vitest";
import {
  GEN_AI_ATTRS,
  JSONRPC_ATTRS,
  MCP_ATTRS,
  McpSpanRecorder,
  SpanKind,
  SpanStatusCode,
  extractMcpTarget,
  mcpSpanName,
  parseMcpJsonRpc,
} from "@agenttrace/core";
import { filterSpan, validatePrivacy } from "@agenttrace/privacy";

const TRACE = "c".repeat(32);

describe("MCP JSON-RPC helpers", () => {
  it("parses messages and ignores malformed input", () => {
    expect(parseMcpJsonRpc('{"jsonrpc":"2.0","id":1,"method":"tools/list"}')?.method).toBe(
      "tools/list",
    );
    expect(parseMcpJsonRpc("not json")).toBeNull();
    expect(parseMcpJsonRpc("[]")).toBeNull();
  });

  it("extracts only safe target identifiers from params", () => {
    expect(
      extractMcpTarget("tools/call", { name: "get_weather", arguments: { secret: "x" } }),
    ).toEqual({ toolName: "get_weather" });
    expect(extractMcpTarget("prompts/get", { name: "analyze-code" })).toEqual({
      promptName: "analyze-code",
    });
    expect(extractMcpTarget("resources/read", { uri: "file:///tmp/x" })).toEqual({
      resourceUri: "file:///tmp/x",
    });
    // Arguments are never surfaced.
    expect(extractMcpTarget("tools/call", { arguments: { a: 1 } })).toEqual({});
  });

  it("builds span names with the documented precedence", () => {
    expect(mcpSpanName("tools/call", { toolName: "get_weather" })).toBe("tools/call get_weather");
    expect(mcpSpanName("prompts/get", { promptName: "analyze-code" })).toBe(
      "prompts/get analyze-code",
    );
    expect(mcpSpanName("tools/list")).toBe("tools/list");
  });
});

describe("McpSpanRecorder", () => {
  it("records a tool call without arguments or results", () => {
    const recorder = new McpSpanRecorder({ traceId: TRACE, serverName: "weather" });
    recorder.recordRequest(
      {
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: { name: "get_weather", arguments: { city: "SECRET_CITY" } },
      },
      { startMs: 1000 },
    );
    const span = recorder.recordResponse(
      { jsonrpc: "2.0", id: 7, result: { content: [{ text: "SECRET_RESULT" }] } },
      { endMs: 1250 },
    );

    expect(span).not.toBeNull();
    const s = span!;
    expect(s.name).toBe("tools/call get_weather");
    expect(s.kind).toBe(SpanKind.CLIENT);
    expect(s.status?.code).toBe(SpanStatusCode.OK);
    expect(BigInt(s.endTimeUnixNano!) - BigInt(s.startTimeUnixNano)).toBe(250_000_000n);
    expect(s.attributes[MCP_ATTRS.METHOD_NAME]).toBe("tools/call");
    expect(s.attributes[MCP_ATTRS.SERVER_NAME]).toBe("weather");
    expect(s.attributes[GEN_AI_ATTRS.TOOL_NAME]).toBe("get_weather");
    expect(s.attributes[GEN_AI_ATTRS.OPERATION_NAME]).toBe("execute_tool");
    expect(s.attributes[JSONRPC_ATTRS.REQUEST_ID]).toBe("7");

    const serialized = JSON.stringify(s);
    expect(serialized).not.toContain("SECRET_CITY");
    expect(serialized).not.toContain("SECRET_RESULT");
    expect(recorder.pendingCount).toBe(0);
  });

  it("learns the protocol version from the initialize response", () => {
    const recorder = new McpSpanRecorder({ traceId: TRACE });
    recorder.recordRequest({ jsonrpc: "2.0", id: "a", method: "initialize", params: {} }, { startMs: 0 });
    recorder.recordResponse(
      {
        jsonrpc: "2.0",
        id: "a",
        result: { protocolVersion: "2025-06-18", capabilities: {} },
      },
      { endMs: 10 },
    );
    recorder.recordRequest({ jsonrpc: "2.0", id: "b", method: "tools/list" }, { startMs: 20 });
    const span = recorder.recordResponse({ jsonrpc: "2.0", id: "b", result: { tools: [] } }, { endMs: 30 });
    expect(span!.attributes[MCP_ATTRS.PROTOCOL_VERSION]).toBe("2025-06-18");
  });

  it("marks JSON-RPC errors and tool isError results as errors", () => {
    const recorder = new McpSpanRecorder({ traceId: TRACE });
    recorder.recordRequest({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "x" } }, { startMs: 0 });
    const rpcError = recorder.recordResponse(
      { jsonrpc: "2.0", id: 1, error: { code: -32602, message: "bad params" } },
      { endMs: 10 },
    );
    expect(rpcError!.status?.code).toBe(SpanStatusCode.ERROR);
    expect(rpcError!.attributes["error.type"]).toBe("-32602");

    recorder.recordRequest({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "y" } }, { startMs: 0 });
    const toolError = recorder.recordResponse(
      { jsonrpc: "2.0", id: 2, result: { isError: true } },
      { endMs: 10 },
    );
    expect(toolError!.status?.code).toBe(SpanStatusCode.ERROR);
    expect(toolError!.attributes["error.type"]).toBe("tool_execution_error");
  });

  it("records notifications as zero-duration spans and ignores unknown responses", () => {
    const recorder = new McpSpanRecorder({ traceId: TRACE });
    const note = recorder.recordNotification(
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { atMs: 500 },
    );
    expect(note).not.toBeNull();
    expect(note!.startTimeUnixNano).toBe(note!.endTimeUnixNano);
    expect(note!.attributes[MCP_ATTRS.METHOD_NAME]).toBe("notifications/initialized");

    expect(recorder.recordResponse({ jsonrpc: "2.0", id: "missing", result: {} })).toBeNull();
  });
});

describe("MCP privacy", () => {
  it("passes MCP metadata through the privacy filter and sanitizes resource URIs", () => {
    const recorder = new McpSpanRecorder({ traceId: TRACE, sessionId: "sess-1" });
    recorder.recordRequest(
      {
        jsonrpc: "2.0",
        id: 3,
        method: "resources/read",
        params: { uri: "file:///home/alice/notes.md?token=SECRET12345" },
      },
      { startMs: 0 },
    );
    const span = recorder.recordResponse({ jsonrpc: "2.0", id: 3, result: { contents: [] } }, { endMs: 5 })!;

    const { span: filtered } = filterSpan(span);
    expect(filtered.attributes[MCP_ATTRS.METHOD_NAME]).toBe("resources/read");
    expect(filtered.attributes[MCP_ATTRS.SESSION_ID]).toBe("sess-1");
    expect(String(filtered.attributes[MCP_ATTRS.RESOURCE_URI])).not.toContain("SECRET12345");
    expect(String(filtered.attributes[MCP_ATTRS.RESOURCE_URI])).not.toContain("/home/alice");
    expect(validatePrivacy(filtered).valid).toBe(true);
  });
});
