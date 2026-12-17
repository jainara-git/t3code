// oxlint-disable-next-line effecttsgo/node-builtin-import -- Bearer checks need a timing-safe digest.
import * as NodeCrypto from "node:crypto";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- MCP clients speak Node's HTTP server, not Effect HttpServer.
import * as NodeHttp from "node:http";

const MAX_BODY_BYTES = 1024 * 1024;
const ENDPOINT = "/mcp";
const PROTOCOL_VERSIONS = new Set(["2025-03-26", "2025-06-18", "2025-11-25"]);
const SERVER_PROTOCOL = "2025-06-18";

// oxlint-disable-next-line effecttsgo/extends-native-error -- The HTTP boundary identifies tool failures with instanceof.
export class ToolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ToolError";
  }
}

interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: object;
}

class HttpFailure {
  readonly status: number;
  readonly code: number;
  readonly message: string;
  constructor(status: number, code: number, message: string) {
    this.status = status;
    this.code = code;
    this.message = message;
  }
}

export interface ServerOptions {
  /** Hostname a loopback tunnel may present. The process still refuses other peers. */
  publicHost?: string;
}

export function createMcpServer(
  token: string,
  tools: readonly { name: string; description: string; inputSchema: object }[],
  call: (name: string, args: Record<string, unknown>) => Promise<unknown>,
  options?: ServerOptions,
): NodeHttp.Server {
  if (typeof token !== "string" || !/^[\x21-\x7e]{1,256}$/.test(token))
    throw new Error("Invalid MCP token");
  if (typeof call !== "function") throw new Error("Missing tool handler");
  const publicHost = publicHostname(options?.publicHost);
  const published = publishTools(tools);
  const names = new Set(published.map((tool) => tool.name));
  const tokenDigest = NodeCrypto.createHash("sha256").update(token).digest();
  const server = NodeHttp.createServer((req, res) => {
    void handle(req, res, tokenDigest, publicHost, published, names, call).catch(() => {
      if (!res.headersSent) sendJson(res, 500, rpcError(null, -32603, "Internal error"));
      else res.destroy();
    });
  });
  server.on("connection", (socket) => {
    if (!isLoopbackAddress(socket.remoteAddress)) socket.destroy();
  });
  server.on("clientError", (_error, socket) => {
    if (socket.writable) socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
  });
  server.maxHeadersCount = 100;
  return restrictListen(server);
}

function publishTools(
  tools: readonly { name: string; description: string; inputSchema: object }[],
): ToolDefinition[] {
  if (!Array.isArray(tools)) throw new Error("Invalid tool list");
  const names = new Set<string>();
  return tools.map((tool) => {
    if (
      typeof tool?.name !== "string" ||
      !/^[A-Za-z0-9._-]{1,128}$/.test(tool.name) ||
      names.has(tool.name)
    )
      throw new Error("Invalid tool name");
    names.add(tool.name);
    if (typeof tool.description !== "string" || tool.description.length > 4096)
      throw new Error("Invalid tool description");
    if (!isRecord(tool.inputSchema)) throw new Error("Invalid tool inputSchema");
    return {
      name: tool.name,
      description: tool.description,
      inputSchema: structuredClone(tool.inputSchema),
    };
  });
}

function restrictListen(server: NodeHttp.Server): NodeHttp.Server {
  const listen = NodeHttp.Server.prototype.listen;
  server.listen = function (this: NodeHttp.Server, ...args: unknown[]) {
    return listen.apply(this, loopbackListen(args) as Parameters<NodeHttp.Server["listen"]>);
  } as NodeHttp.Server["listen"];
  return server;
}

function loopbackListen(args: readonly unknown[]): unknown[] {
  const [first, second, third] = args;
  if (first === undefined) return [0, "127.0.0.1"];
  if (typeof first === "function") return [0, "127.0.0.1", first];
  if (typeof first === "number") {
    if (typeof second === "string") {
      if (!isLoopbackHost(second)) throw new Error("MCP server only listens on loopback");
      return [...args];
    }
    if (second === undefined || typeof second === "function")
      return second === undefined ? [first, "127.0.0.1"] : [first, "127.0.0.1", second];
    if (typeof second === "number") {
      const options = { port: first, host: "127.0.0.1", backlog: second };
      return typeof third === "function" ? [options, third] : [options];
    }
  }
  if (isPlainOptions(first)) {
    if (typeof first.path === "string") throw new Error("MCP server only listens on loopback");
    const host = typeof first.host === "string" ? first.host : undefined;
    if (host !== undefined && !isLoopbackHost(host))
      throw new Error("MCP server only listens on loopback");
    return [{ ...first, host: host ?? "127.0.0.1" }, ...args.slice(1)];
  }
  throw new Error("MCP server only listens on loopback");
}

function isPlainOptions(value: unknown): value is { host?: string; path?: string } {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

async function handle(
  req: NodeHttp.IncomingMessage,
  res: NodeHttp.ServerResponse,
  tokenDigest: Buffer,
  publicHost: string | undefined,
  tools: readonly ToolDefinition[],
  names: ReadonlySet<string>,
  call: (name: string, args: Record<string, unknown>) => Promise<unknown>,
): Promise<void> {
  let id: string | number | null = null;
  try {
    assertLoopbackPeer(req);
    assertLoopbackHeader(
      headerOne(req.headers.host),
      (host) => hostIsLoopback(host) || hostMatches(host, publicHost),
      403,
      "Forbidden",
    );
    // CLI clients omit Origin. Browsers send it. A tunnel may send its own https origin.
    const origin = headerOne(req.headers.origin);
    if (origin !== undefined && !originAllowed(origin, publicHost))
      throw new HttpFailure(403, -32003, "Forbidden");
    const length = declaredLength(req.headers["content-length"]);
    if (length !== undefined && length > MAX_BODY_BYTES)
      throw new HttpFailure(413, -32600, "Payload too large");
    if (!authorized(headerOne(req.headers.authorization), tokenDigest))
      throw new HttpFailure(401, -32001, "Unauthorized");
    const path = requestPath(req.url);
    if (path !== ENDPOINT) throw new HttpFailure(404, -32601, "Not found");
    if (req.method !== "POST") throw new HttpFailure(405, -32601, "Method not allowed");
    if (!jsonContent(headerOne(req.headers["content-type"])))
      throw new HttpFailure(415, -32600, "Unsupported media type");
    if (!acceptsStreamable(headerOne(req.headers.accept)))
      throw new HttpFailure(406, -32600, "Not acceptable");
    const version = headerOne(req.headers["mcp-protocol-version"]);
    if (version !== undefined && !PROTOCOL_VERSIONS.has(version))
      throw new HttpFailure(400, -32600, "Unsupported protocol version");
    const message = parseMessage(await readBody(req, length));
    if (!Object.hasOwn(message, "id")) {
      sendEmpty(res, 202);
      return;
    }
    const parsed = parseId(message.id);
    if (parsed === undefined) throw new HttpFailure(400, -32600, "Invalid request");
    id = parsed;
    sendJson(res, 200, await dispatch(message, id, tools, names, call));
  } catch (error) {
    if (res.headersSent) return;
    if (error instanceof HttpFailure) {
      if (error.status === 401) res.setHeader("www-authenticate", "Bearer");
      if (error.status === 405) res.setHeader("allow", "POST");
      sendJson(res, error.status, rpcError(null, error.code, error.message));
      if (error.status === 413) req.destroy();
      return;
    }
    sendJson(res, 500, rpcError(id, -32603, "Internal error"));
  }
}

async function dispatch(
  message: Record<string, unknown>,
  id: string | number,
  tools: readonly ToolDefinition[],
  names: ReadonlySet<string>,
  call: (name: string, args: Record<string, unknown>) => Promise<unknown>,
): Promise<unknown> {
  const method = message.method;
  if (typeof method !== "string") return rpcError(id, -32600, "Invalid request");
  if (Object.hasOwn(message, "params") && !isRecord(message.params))
    return rpcError(id, -32602, "Invalid params");
  const params = isRecord(message.params) ? message.params : {};
  if (method === "ping") return rpcOk(id, {});
  if (method === "initialize") return rpcOk(id, initializeResult(params));
  if (method === "tools/list") return rpcOk(id, { tools });
  if (method === "tools/call") return rpcOk(id, await callTool(params, names, call));
  return rpcError(id, -32601, "Method not found");
}

function initializeResult(params: Record<string, unknown>) {
  const requested = params.protocolVersion;
  const protocolVersion =
    typeof requested === "string" && PROTOCOL_VERSIONS.has(requested) ? requested : SERVER_PROTOCOL;
  return {
    protocolVersion,
    capabilities: { tools: { listChanged: false } },
    serverInfo: { name: "boat-controller", version: "0.1.0" },
  };
}

async function callTool(
  params: Record<string, unknown>,
  names: ReadonlySet<string>,
  call: (name: string, args: Record<string, unknown>) => Promise<unknown>,
): Promise<unknown> {
  if (typeof params.name !== "string" || !names.has(params.name))
    return toolFailure("Unknown tool");
  const args = Object.hasOwn(params, "arguments") ? params.arguments : {};
  if (!isRecord(args)) return rpcShapeError();
  try {
    const rendered = present(await call(params.name, plain(args)));
    return {
      content: [{ type: "text", text: rendered.text }],
      structuredContent: rendered.structuredContent,
    };
  } catch (error) {
    return toolFailure(error instanceof ToolError ? safeMessage(error.message) : "Tool failed");
  }
}

function rpcShapeError(): never {
  throw new HttpFailure(400, -32602, "Invalid params");
}

function toolFailure(text: string) {
  return { content: [{ type: "text", text }], isError: true };
}

function present(value: unknown): { text: string; structuredContent: Record<string, unknown> } {
  const text = JSON.stringify(isRecord(value) ? value : { value });
  const parsed: unknown = JSON.parse(text);
  if (!isRecord(parsed)) throw new Error("Unusable tool result");
  return { text, structuredContent: parsed };
}

function plain(value: Record<string, unknown>): Record<string, unknown> {
  const args: Record<string, unknown> = Object.create(null);
  for (const key of Object.keys(value)) args[key] = value[key];
  return args;
}

function safeMessage(message: string): string {
  let text = "";
  for (const char of message) {
    const code = char.codePointAt(0) ?? 0;
    if (char === "\n" || char === "\t" || (code >= 0x20 && code !== 0x7f)) text += char;
    if (text.length >= 500) break;
  }
  text = text.trim();
  return text.length === 0 ? "Tool failed" : text;
}

function parseMessage(body: Buffer): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
  } catch {
    throw new HttpFailure(400, -32700, "Parse error");
  }
  if (!isRecord(parsed) || parsed.jsonrpc !== "2.0" || typeof parsed.method !== "string")
    throw new HttpFailure(400, -32600, "Invalid request");
  return parsed;
}

function parseId(value: unknown): string | number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.length > 0 && value.length <= 256) return value;
  return undefined;
}

function readBody(req: NodeHttp.IncomingMessage, declared: number | undefined): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let received = 0;
    let settled = false;
    const fail = (error: HttpFailure) => {
      if (settled) return;
      settled = true;
      reject(error);
      req.destroy();
    };
    req.on("data", (chunk: Buffer) => {
      received += chunk.length;
      if (received > MAX_BODY_BYTES || (declared !== undefined && received > declared)) {
        fail(new HttpFailure(413, -32600, "Payload too large"));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (settled) return;
      settled = true;
      if (declared !== undefined && received !== declared) {
        reject(new HttpFailure(400, -32600, "Invalid content length"));
        return;
      }
      resolve(Buffer.concat(chunks));
    });
    req.on("error", () => fail(new HttpFailure(400, -32600, "Invalid request")));
  });
}

function declaredLength(value: string | string[] | undefined): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !/^(0|[1-9]\d*)$/.test(value))
    throw new HttpFailure(400, -32600, "Invalid content length");
  const length = Number(value);
  if (!Number.isSafeInteger(length)) throw new HttpFailure(400, -32600, "Invalid content length");
  return length;
}

function authorized(header: string | undefined, tokenDigest: Buffer): boolean {
  if (header === undefined || header.length > 512) return false;
  const space = header.indexOf(" ");
  if (space <= 0 || header.slice(0, space).toLowerCase() !== "bearer") return false;
  const presented = header.slice(space + 1);
  if (!/^[\x21-\x7e]+$/.test(presented)) return false;
  const digest = NodeCrypto.createHash("sha256").update(presented).digest();
  return NodeCrypto.timingSafeEqual(digest, tokenDigest);
}

function publicHostname(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const host = value.trim().toLowerCase();
  if (
    host.length === 0 ||
    host.length > 253 ||
    !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/.test(host)
  )
    throw new Error("Invalid public host");
  return host;
}

function hostMatches(host: string, publicHost: string | undefined): boolean {
  if (publicHost === undefined) return false;
  const colon = host.lastIndexOf(":");
  const name = colon !== -1 && /^\d+$/.test(host.slice(colon + 1)) ? host.slice(0, colon) : host;
  return name.toLowerCase() === publicHost;
}

function originAllowed(origin: string, publicHost: string | undefined): boolean {
  if (origin === "null") return false;
  try {
    const url = new URL(origin);
    if (url.username !== "" || url.password !== "" || (url.pathname !== "/" && url.pathname !== ""))
      return false;
    if ((url.protocol === "http:" || url.protocol === "https:") && isLoopbackHost(url.hostname))
      return true;
    return (
      publicHost !== undefined &&
      url.protocol === "https:" &&
      url.port === "" &&
      url.hostname.toLowerCase() === publicHost
    );
  } catch {
    return false;
  }
}

function hostIsLoopback(host: string): boolean {
  if (host.startsWith("[")) {
    const end = host.indexOf("]");
    const rest = end === -1 ? "" : host.slice(end + 1);
    return end > 1 && (rest === "" || /^:\d+$/.test(rest)) && isLoopbackHost(host.slice(1, end));
  }
  const colon = host.lastIndexOf(":");
  if (colon === -1) return isLoopbackHost(host);
  return /^\d+$/.test(host.slice(colon + 1)) && isLoopbackHost(host.slice(0, colon));
}

function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  if (host === "localhost" || host === "::1") return true;
  const match = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(host);
  if (!match) return false;
  const octets = [match[1], match[2], match[3], match[4]].map((part) => Number(part));
  return (
    octets.length === 4 &&
    octets.every((part) => Number.isInteger(part) && part <= 255) &&
    octets[0] === 127
  );
}

function isLoopbackAddress(address: string | undefined): boolean {
  if (!address) return false;
  const mapped = address.toLowerCase().startsWith("::ffff:") ? address.slice(7) : address;
  return isLoopbackHost(mapped);
}

function assertLoopbackPeer(req: NodeHttp.IncomingMessage): void {
  if (!isLoopbackAddress(req.socket.remoteAddress)) throw new HttpFailure(403, -32003, "Forbidden");
}

function assertLoopbackHeader(
  value: string | undefined,
  allow: (value: string) => boolean,
  status: number,
  message: string,
): void {
  if (value === undefined || !allow(value)) throw new HttpFailure(status, -32003, message);
}

function headerOne(value: string | string[] | undefined): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function requestPath(url: string | undefined): string {
  if (url === undefined) return "";
  try {
    return new URL(url, "http://127.0.0.1").pathname;
  } catch {
    return "";
  }
}

function jsonContent(value: string | undefined): boolean {
  if (value === undefined) return false;
  const [type, ...params] = value.split(";").map((part) => part.trim().toLowerCase());
  return (
    type === "application/json" &&
    params.every((part) => part === "" || part === "charset=utf-8" || part === "charset=utf8")
  );
}

function acceptsStreamable(value: string | undefined): boolean {
  if (value === undefined) return false;
  const types = new Set(
    value
      .split(",")
      .map((part) => part.split(";")[0]?.trim().toLowerCase())
      .filter((part): part is string => part !== undefined && part.length > 0),
  );
  return types.has("application/json") && types.has("text/event-stream");
}

function rpcOk(id: string | number, result: unknown) {
  return { jsonrpc: "2.0", id, result };
}

function rpcError(id: string | number | null, code: number, message: string) {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

function sendJson(res: NodeHttp.ServerResponse, status: number, body: unknown): void {
  if (res.writableEnded || res.destroyed) return;
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "content-length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

function sendEmpty(res: NodeHttp.ServerResponse, status: number): void {
  if (res.writableEnded || res.destroyed) return;
  res.writeHead(status, { "cache-control": "no-store", "content-length": 0 });
  res.end();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return (
    value !== null &&
    typeof value !== "undefined" &&
    typeof value === "object" &&
    !Array.isArray(value)
  );
}
