// oxlint-disable effecttsgo/node-builtin-import -- Host is a forbidden fetch header, so one request uses Node HTTP.
import { expect, test } from "vite-plus/test";
import * as NodeHttp from "node:http";
import { createMcpServer, ToolError } from "./http.ts";

const TOKEN = "boat-mcp-token-with-32-characters";
const tool = {
  name: "t3_thread_list",
  description: "List threads",
  inputSchema: { type: "object" },
};

function open(call: (name: string, args: Record<string, unknown>) => Promise<unknown>) {
  const server = createMcpServer(TOKEN, [tool], call);
  return new Promise<typeof server>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve(server));
  });
}

async function close(server: { close(done: (error?: Error) => void): void }) {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
}

function portOf(server: { address(): unknown }) {
  const address = server.address();
  if (
    !address ||
    typeof address !== "object" ||
    !("port" in address) ||
    typeof address.port !== "number"
  ) {
    throw new Error("Server is not listening");
  }
  return address.port;
}

async function post(
  server: { address(): unknown },
  body: unknown,
  init?: { authorization?: string; headers?: HeadersInit; method?: string; path?: string },
) {
  const headers = new Headers({
    accept: "application/json, text/event-stream",
    "content-type": "application/json",
  });
  if (init?.authorization !== undefined) headers.set("authorization", init.authorization);
  if (init?.headers !== undefined) {
    for (const [name, value] of new Headers(init.headers).entries()) headers.set(name, value);
  }
  const request: RequestInit = { method: init?.method ?? "POST", headers };
  if (init?.method !== "GET") request.body = typeof body === "string" ? body : JSON.stringify(body);
  // oxlint-disable-next-line effecttsgo/global-fetch -- This test is the MCP client calling the loopback server.
  const response = await fetch(
    `http://127.0.0.1:${portOf(server)}${init?.path ?? "/mcp"}`,
    request,
  );
  return { status: response.status, headers: response.headers, text: await response.text() };
}

function owner(extra?: HeadersInit): {
  authorization: string;
  headers?: HeadersInit;
} {
  return extra === undefined
    ? { authorization: `Bearer ${TOKEN}` }
    : { authorization: `Bearer ${TOKEN}`, headers: extra };
}

test("rejects a missing or wrong bearer and returns a safe tool error", async () => {
  const server = await open(async () => {
    throw new ToolError("Unknown thread.");
  });
  try {
    const request = { jsonrpc: "2.0", id: 1, method: "tools/list" };
    expect((await post(server, request)).status).toBe(401);
    expect((await post(server, request, { authorization: "Bearer wrong-token" })).status).toBe(401);
    const listed = await post(server, request, owner());
    expect(listed.status).toBe(200);
    expect(listed.headers.get("mcp-session-id")).toBeNull();
    expect(JSON.parse(listed.text)).toEqual({
      jsonrpc: "2.0",
      id: 1,
      result: { tools: [tool] },
    });
    const failed = await post(
      server,
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "t3_thread_list", arguments: {} },
      },
      owner(),
    );
    expect(JSON.parse(failed.text)).toEqual({
      jsonrpc: "2.0",
      id: 2,
      result: { content: [{ type: "text", text: "Unknown thread." }], isError: true },
    });
    expect(failed.text).not.toContain("http.test.ts");
    expect(failed.text).not.toContain(TOKEN);
  } finally {
    await close(server);
  }
});

test("returns structured content plus text and hides other failures", async () => {
  const server = await open(async (_name, args) => {
    if (args.mode === "leak") throw new Error("secret-internal");
    return { threads: [], nextCursor: null };
  });
  try {
    const ok = await post(
      server,
      {
        jsonrpc: "2.0",
        id: "call",
        method: "tools/call",
        params: { name: "t3_thread_list", arguments: {} },
      },
      owner(),
    );
    expect(JSON.parse(ok.text)).toEqual({
      jsonrpc: "2.0",
      id: "call",
      result: {
        content: [{ type: "text", text: '{"threads":[],"nextCursor":null}' }],
        structuredContent: { threads: [], nextCursor: null },
      },
    });
    const hidden = await post(
      server,
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "t3_thread_list", arguments: { mode: "leak" } },
      },
      owner(),
    );
    expect(hidden.text).not.toContain("secret-internal");
    expect(JSON.parse(hidden.text)).toMatchObject({
      result: { content: [{ type: "text", text: "Tool failed" }], isError: true },
    });
    const note = await post(
      server,
      { jsonrpc: "2.0", method: "notifications/initialized" },
      owner(),
    );
    expect(note.status).toBe(202);
    expect(note.text).toBe("");
  } finally {
    await close(server);
  }
});

test("accepts the configured tunnel host and still rejects every other name", async () => {
  expect(() => createMcpServer(TOKEN, [], async () => ({}), { publicHost: "not a host" })).toThrow(
    /public host/,
  );
  const server = createMcpServer(TOKEN, [], async () => ({}), {
    publicHost: "threads.example.com",
  });
  await new Promise<void>((resolve) => {
    server.listen(0, () => resolve());
  });
  const ping = { jsonrpc: "2.0", id: 1, method: "ping" };
  const ask = (headers: Record<string, string>) =>
    new Promise<{ status: number }>((resolve, reject) => {
      const req = NodeHttp.request(
        {
          hostname: "127.0.0.1",
          port: portOf(server),
          path: "/mcp",
          method: "POST",
          headers: {
            accept: "application/json, text/event-stream",
            "content-type": "application/json",
            authorization: `Bearer ${TOKEN}`,
            ...headers,
          },
        },
        (res) => {
          res.resume();
          resolve({ status: res.statusCode ?? 0 });
        },
      );
      req.on("error", reject);
      req.end(JSON.stringify(ping));
    });
  try {
    expect((await ask({ host: "threads.example.com" })).status).toBe(200);
    expect((await ask({ host: "threads.example.com:443" })).status).toBe(200);
    expect((await ask({ host: "evil.example" })).status).toBe(403);
    expect(
      (await ask({ host: "threads.example.com", origin: "https://threads.example.com" })).status,
    ).toBe(200);
    expect(
      (await ask({ host: "threads.example.com", origin: "http://threads.example.com" })).status,
    ).toBe(403);
    expect((await ask({ host: "127.0.0.1", origin: "https://evil.example" })).status).toBe(403);
  } finally {
    await close(server);
  }
});

test("accepts only a loopback client and a bounded body", async () => {
  const server = createMcpServer(TOKEN, [], async () => ({}));
  expect(server.listening).toBe(false);
  expect(() => server.listen(0, "0.0.0.0")).toThrow(/loopback/);
  await new Promise<void>((resolve) => {
    server.listen(0, () => resolve());
  });
  expect(server.address()).toMatchObject({ address: "127.0.0.1" });
  try {
    const ping = { jsonrpc: "2.0", id: 1, method: "ping" };
    expect((await post(server, ping, owner({ origin: "https://evil.example" }))).status).toBe(403);
    expect((await post(server, ping, owner({ origin: "null" }))).status).toBe(403);
    expect((await post(server, ping, owner({ origin: "http://127.0.0.1:6274" }))).status).toBe(200);
    expect((await post(server, ping, owner({ accept: "application/json" }))).status).toBe(406);
    expect((await post(server, ping, { ...owner(), method: "GET" })).status).toBe(405);
    const forbiddenHost = await new Promise<{ status: number }>((resolve, reject) => {
      const req = NodeHttp.request(
        {
          hostname: "127.0.0.1",
          port: portOf(server),
          path: "/mcp",
          method: "POST",
          headers: {
            host: "evil.example",
            accept: "application/json, text/event-stream",
            "content-type": "application/json",
            authorization: `Bearer ${TOKEN}`,
          },
        },
        (res) => {
          res.resume();
          resolve({ status: res.statusCode ?? 0 });
        },
      );
      req.on("error", reject);
      req.end(JSON.stringify(ping));
    });
    expect(forbiddenHost.status).toBe(403);
    const oversized = await post(server, "x".repeat(1024 * 1024 + 1), owner());
    expect(oversized.status).toBe(413);
  } finally {
    await close(server);
  }
});
