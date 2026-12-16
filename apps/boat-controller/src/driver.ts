import * as Effect from "effect/Effect";

const API = "https://boat.dev/api/v1";
const ATTEMPTS = 4;

/** Boat auto-stop, in seconds. Refreshed on resume and extend. */
export const TTL_SECONDS = 3600;

const RETRYABLE_STATUS = new Set([408, 429, 500, 502, 503, 504]);
const RETRYABLE_CODE = new Set([
  "idempotency_in_progress",
  "sandbox_stopping",
  "sandbox_resuming",
  "sandbox_restoring",
]);

export interface Sandbox {
  id: string;
  state: string;
  setupStatus?: string;
}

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

export interface BoatDriver {
  create(environmentName: string, idempotencyKey: string): Promise<Sandbox>;
  /** `undefined` when Boat answers 404. */
  get(id: string): Promise<Sandbox | undefined>;
  /** Already stopped or already gone is success. */
  stop(id: string): Promise<void>;
  resume(id: string): Promise<Sandbox>;
  /** Push the auto-stop deadline out by {@link TTL_SECONDS}. */
  extend(id: string): Promise<void>;
}

interface DriverOptions {
  apiKey: string;
  fetch?: (url: string, options: RequestInit) => Promise<Response>;
  sleep?: (ms: number) => Promise<void>;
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

function sandboxOf(body: unknown): Sandbox {
  const top = record(body);
  const sandbox = record(top?.sandbox) ?? top;
  if (typeof sandbox?.id !== "string") throw new Error("Boat returned no sandbox");
  return {
    id: sandbox.id,
    state: typeof sandbox.state === "string" ? sandbox.state : "unknown",
    ...(typeof sandbox.setupStatus === "string" ? { setupStatus: sandbox.setupStatus } : {}),
  };
}

function backoff(attempt: number, response?: Response) {
  const retryAfter = Number(response?.headers.get("retry-after"));
  const exponential = Math.min(4000, 200 * 2 ** (attempt - 1));
  return Number.isFinite(retryAfter) && retryAfter > 0
    ? Math.max(exponential, retryAfter * 1000)
    : exponential;
}

export function createBoatDriver(options: DriverOptions): BoatDriver {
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
        (RETRYABLE_STATUS.has(response.status) || (code !== undefined && RETRYABLE_CODE.has(code)));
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
    async create(environmentName, idempotencyKey) {
      return sandboxOf(
        await send(
          "POST",
          "/sandboxes",
          { type: "small", ...ttl, environment: environmentName, visibility: "private" },
          { "Idempotency-Key": idempotencyKey },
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
    async stop(id) {
      try {
        await send("POST", `${machine(id)}/stop`);
      } catch (error) {
        if (error instanceof BoatHttpError && error.status === 404) return;
        throw error;
      }
    },
    async resume(id) {
      return sandboxOf(await send("POST", `${machine(id)}/resume`, ttl));
    },
    async extend(id) {
      await send("PATCH", machine(id), ttl);
    },
  };
}
