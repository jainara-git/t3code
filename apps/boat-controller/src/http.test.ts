import { expect, test } from "vite-plus/test";
import { createMcpServer, ToolError } from "./http.ts";

const TOKEN = "boat-mcp-token-with-32-characters";

function listen(call: (name: string, args: Record<string, unknown>) => Promise<unknown>) {
  const server: {
    listen(port: number, host: string, ready: () => void): void;
    address(): unknown;
    close(done: (error?: Error) => void): void;
  } = createMcpServer(
    TOKEN,
    [{ name: "t3_thread_list", description: "List threads", inputSchema: { type: "object" } }],
    call,
  );
  return new Promise<typeof server>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve(server));
  });
}

async function post(
  server: { address(): unknown },
  body: unknown,
  authorization?: string,
): Promise<{
  status: number;
  json: { result?: { tools?: unknown[] }; error?: { message: string } };
}> {
  const address = server.address();
  if (
    !address ||
    typeof address !== "object" ||
    !("port" in address) ||
    typeof address.port !== "number"
  ) {
    throw new Error("Server is not listening");
  }
  const headers = new Headers({
    accept: "application/json, text/event-stream",
    "content-type": "application/json",
  });
  if (authorization !== undefined) headers.set("authorization", authorization);
  // oxlint-disable-next-line effecttsgo/global-fetch -- This test is the MCP client calling the loopback server.
  const response = await fetch(`http://127.0.0.1:${address.port}/mcp`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  return { status: response.status, json: (await response.json()) as never };
}

test("rejects a missing or wrong bearer and returns a tool result to the owner", async () => {
  const server = await listen(async () => {
    throw new ToolError("Unknown thread.");
  });
  try {
    const request = { jsonrpc: "2.0", id: 1, method: "tools/list" };
    expect((await post(server, request)).status).toBe(401);
    expect((await post(server, request, "Bearer wrong-token")).status).toBe(401);
    const listed = await post(server, request, `Bearer ${TOKEN}`);
    expect(listed.status).toBe(200);
    expect(listed.json.result?.tools).toHaveLength(1);
    const failed = await post(
      server,
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "t3_thread_list", arguments: {} },
      },
      `Bearer ${TOKEN}`,
    );
    expect(failed.json.result).toMatchObject({ isError: true });
    expect(JSON.stringify(failed.json)).not.toContain(TOKEN);
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
});
