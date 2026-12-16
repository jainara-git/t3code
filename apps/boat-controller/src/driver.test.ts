import { expect, test } from "vite-plus/test";
import { BoatHttpError, createBoatDriver, TTL_SECONDS } from "./driver.ts";

function json(body: unknown, status = 200, headers?: HeadersInit) {
  return new Response(
    JSON.stringify(body),
    headers === undefined ? { status } : { status, headers },
  );
}

test("create provisions a private small VM and retries a lost response", async () => {
  const calls: { url: string; method: string; headers: Headers; body?: unknown }[] = [];
  const sleeps: number[] = [];
  const responses = [
    json({ code: "idempotency_in_progress", message: "in progress" }, 409, { "retry-after": "2" }),
    json({ sandbox: { id: "bx_23456789", state: "provisioning" } }),
  ];
  const driver = createBoatDriver({
    apiKey: "boat_test",
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    fetch: async (input, init) => {
      calls.push({
        url: String(input),
        method: init?.method ?? "GET",
        headers: new Headers(init?.headers),
        body: typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : undefined,
      });
      return responses.shift() ?? json({ message: "empty" }, 500);
    },
  });

  await expect(driver.create("guest", "binding:1")).resolves.toEqual({
    id: "bx_23456789",
    state: "provisioning",
  });
  expect(calls).toHaveLength(2);
  expect(calls[0]).toMatchObject({
    url: "https://boat.dev/api/v1/sandboxes",
    method: "POST",
    body: {
      type: "small",
      ttlSeconds: TTL_SECONDS,
      environment: "guest",
      visibility: "private",
    },
  });
  expect(calls[0]?.headers.get("authorization")).toBe("Bearer boat_test");
  expect(calls[0]?.headers.get("idempotency-key")).toBe("binding:1");
  expect(Object.keys(calls[0]?.body as object).sort()).toEqual([
    "environment",
    "ttlSeconds",
    "type",
    "visibility",
  ]);
  expect(sleeps).toEqual([2000]);
});

test("get, resume, extend, and stop use the sandbox path", async () => {
  const calls: string[] = [];
  const driver = createBoatDriver({
    apiKey: "boat_test",
    fetch: async (input, init) => {
      calls.push(`${init?.method ?? "GET"} ${String(input)} ${init?.body ?? ""}`);
      const url = String(input);
      if (init?.method === "GET") return json({ message: "gone" }, 404);
      if (url.endsWith("/stop")) return json({ message: "missing" }, 404);
      return json({ sandbox: { id: "bx_23456789", state: "provisioning" } });
    },
  });

  await expect(driver.get("bx_23456789")).resolves.toBeUndefined();
  await driver.stop("bx_23456789");
  await expect(driver.resume("bx_23456789")).resolves.toMatchObject({ id: "bx_23456789" });
  await driver.extend("bx_23456789");
  expect(calls.map((call) => call.replace(/\s+$/, ""))).toEqual([
    "GET https://boat.dev/api/v1/sandboxes/bx_23456789",
    "POST https://boat.dev/api/v1/sandboxes/bx_23456789/stop",
    `POST https://boat.dev/api/v1/sandboxes/bx_23456789/resume {"ttlSeconds":${TTL_SECONDS}}`,
    `PATCH https://boat.dev/api/v1/sandboxes/bx_23456789 {"ttlSeconds":${TTL_SECONDS}}`,
  ]);
});

test("a client error is not retried", async () => {
  let calls = 0;
  const driver = createBoatDriver({
    apiKey: "boat_test",
    fetch: async () => {
      calls += 1;
      return json({ code: "unknown_environment", message: "Unknown environment" }, 400);
    },
  });
  await expect(driver.create("missing", "binding:1")).rejects.toMatchObject({
    name: "BoatHttpError",
    status: 400,
    code: "unknown_environment",
  });
  expect(calls).toBe(1);
  await expect(driver.create("missing", "binding:1")).rejects.toBeInstanceOf(BoatHttpError);
});

test("a 503 is retried and then raised", async () => {
  let calls = 0;
  const sleeps: number[] = [];
  const driver = createBoatDriver({
    apiKey: "boat_test",
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    fetch: async () => {
      calls += 1;
      return json({ message: "unavailable" }, 503);
    },
  });
  await expect(driver.get("bx_23456789")).rejects.toMatchObject({ status: 503 });
  expect(calls).toBe(4);
  expect(sleeps).toEqual([200, 400, 800]);
});
