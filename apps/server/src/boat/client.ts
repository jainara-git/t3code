import * as Effect from "effect/Effect";

const API = "https://boat.dev/api/v1";
const ATTEMPTS = 4;
const TTL_SECONDS = 3600;

const RETRYABLE_STATUS = new Set([408, 429, 500, 502, 503, 504]);
const RETRYABLE_CODE = new Set([
  "idempotency_in_progress",
  "sandbox_starting",
  "sandbox_restoring",
  "sandbox_resuming",
  "sandbox_stopping",
  "machine_not_running",
]);

export interface BoatSandbox {
  readonly id: string;
  readonly state: string;
}

export interface BoatSshAccess {
  readonly sshUser: string;
  readonly host: string;
  readonly port: number;
  readonly hostKey: string;
}

export type BoatFetch = (url: string, init?: RequestInit) => Promise<Response>;

// oxlint-disable-next-line effecttsgo/extends-native-error -- Callers classify Boat HTTP failures with instanceof.
export class BoatHttpError extends Error {
  readonly status: number;
  readonly code: string | undefined;

  constructor(status: number, message: string, code?: string) {
    super(message);
    this.name = "BoatHttpError";
    this.status = status;
    this.code = code;
  }
}

export interface BoatClient {
  create(environment: string, threadId: string): Promise<BoatSandbox>;
  get(id: string): Promise<BoatSandbox | undefined>;
  resume(id: string): Promise<BoatSandbox>;
  stop(id: string): Promise<void>;
  extend(id: string): Promise<void>;
  sshKey(id: string, key: string): Promise<BoatSshAccess>;
  delete(id: string): Promise<void>;
}

interface ClientOptions {
  readonly apiKey: string;
  readonly fetch?: BoatFetch;
  readonly sleep?: (ms: number) => Promise<void>;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function errorCode(body: unknown) {
  const top = record(body);
  if (!top) return undefined;
  if (typeof top.code === "string") return top.code;
  const nested = record(top.error);
  return typeof nested?.code === "string" ? nested.code : undefined;
}

function errorMessage(body: unknown, fallback: string) {
  const top = record(body);
  if (typeof top?.message === "string") return top.message;
  const nested = record(top?.error);
  return typeof nested?.message === "string" ? nested.message : fallback;
}

function sandboxOf(body: unknown): BoatSandbox {
  const top = record(body);
  const sandbox = record(top?.sandbox) ?? top;
  if (typeof sandbox?.id !== "string") throw new Error("Boat returned no sandbox");
  return {
    id: sandbox.id,
    state: typeof sandbox.state === "string" ? sandbox.state : "unknown",
  };
}

function sshAccessOf(body: unknown): BoatSshAccess {
  const top = record(body);
  if (!top) throw new Error("Boat returned no SSH access");
  const sshUser = typeof top.sshUser === "string" && top.sshUser ? top.sshUser : "user";
  const hostKey = typeof top.hostKey === "string" ? top.hostKey : "";
  if (!hostKey) throw new Error("Boat returned no SSH host key");
  if (typeof top.sshEndpoint === "string" && top.sshEndpoint) {
    const endpoint = parseEndpoint(top.sshEndpoint);
    return { sshUser, host: endpoint.host, port: endpoint.port, hostKey };
  }
  if (typeof top.machineIp === "string" && top.machineIp) {
    return { sshUser, host: top.machineIp, port: 22, hostKey };
  }
  throw new Error("Boat returned no SSH endpoint");
}

function parseEndpoint(endpoint: string) {
  if (endpoint.startsWith("[")) {
    const close = endpoint.indexOf("]");
    if (close === -1) throw new Error("Boat returned an invalid SSH endpoint");
    const host = endpoint.slice(1, close);
    const portText = endpoint.slice(close + 1).replace(/^:/, "");
    const port = portText ? Number(portText) : 22;
    if (!host || !Number.isInteger(port) || port <= 0) {
      throw new Error("Boat returned an invalid SSH endpoint");
    }
    return { host, port };
  }
  const split = endpoint.lastIndexOf(":");
  if (split === -1) return { host: endpoint, port: 22 };
  const host = endpoint.slice(0, split);
  const port = Number(endpoint.slice(split + 1));
  if (!host || !Number.isInteger(port) || port <= 0) {
    throw new Error("Boat returned an invalid SSH endpoint");
  }
  return { host, port };
}

function backoff(attempt: number, response?: Response) {
  const retryAfter = Number(response?.headers.get("retry-after"));
  const exponential = Math.min(4000, 200 * 2 ** (attempt - 1));
  return Number.isFinite(retryAfter) && retryAfter > 0
    ? Math.max(exponential, retryAfter * 1000)
    : exponential;
}

export function createBoatClient(options: ClientOptions): BoatClient {
  const fetchImpl = options.fetch ?? fetch;
  const sleep = options.sleep ?? ((ms: number) => Effect.runPromise(Effect.sleep(ms)));

  async function send(
    method: string,
    path: string,
    body?: Record<string, unknown>,
    extra?: Record<string, string>,
  ): Promise<unknown> {
    const headers: Record<string, string> = {
      authorization: `Bearer ${options.apiKey}`,
      ...extra,
    };
    let payload: string | undefined;
    if (body) {
      headers["content-type"] = "application/json";
      payload = JSON.stringify(body);
    }
    for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
      let response: Response;
      try {
        response = await fetchImpl(`${API}${path}`, {
          method,
          headers,
          ...(payload ? { body: payload } : {}),
          signal: AbortSignal.timeout(15000),
          redirect: "error",
        });
      } catch (error) {
        if (attempt === ATTEMPTS) throw error;
        await sleep(backoff(attempt));
        continue;
      }
      const text = await response.text();
      let parsed: unknown;
      if (text) {
        try {
          parsed = JSON.parse(text) as unknown;
        } catch {
          parsed = undefined;
        }
      }
      if (response.ok) return parsed;
      const code = errorCode(parsed);
      const retry =
        attempt < ATTEMPTS &&
        (RETRYABLE_STATUS.has(response.status) ||
          (response.status === 409 && code !== undefined && RETRYABLE_CODE.has(code)));
      if (retry) {
        await sleep(backoff(attempt, response));
        continue;
      }
      throw new BoatHttpError(
        response.status,
        errorMessage(parsed, response.statusText || "Boat request failed"),
        code,
      );
    }
    throw new Error("Boat request failed");
  }

  const machine = (id: string) => `/sandboxes/${encodeURIComponent(id)}`;
  const ttl = { ttlSeconds: TTL_SECONDS };

  return {
    async create(environment, threadId) {
      return sandboxOf(
        await send(
          "POST",
          "/sandboxes",
          { type: "small", ...ttl, environment, visibility: "private" },
          { "Idempotency-Key": threadId },
        ),
      );
    },
    async get(id) {
      try {
        return sandboxOf(await send("GET", machine(id)));
      } catch (error) {
        if (error instanceof BoatHttpError && error.status === 404) return undefined;
        throw error;
      }
    },
    async resume(id) {
      return sandboxOf(await send("POST", `${machine(id)}/resume`, ttl));
    },
    async stop(id) {
      try {
        await send("POST", `${machine(id)}/stop`);
      } catch (error) {
        if (error instanceof BoatHttpError && error.status === 404) return;
        throw error;
      }
    },
    async extend(id) {
      await send("PATCH", machine(id), ttl);
    },
    async sshKey(id, key) {
      return sshAccessOf(await send("POST", `${machine(id)}/sshkey`, { key }));
    },
    async delete(id) {
      try {
        await send("DELETE", machine(id), undefined, { "X-Ascii-Confirm-Delete": id });
      } catch (error) {
        if (error instanceof BoatHttpError && error.status === 404) return;
        throw error;
      }
    },
  };
}
