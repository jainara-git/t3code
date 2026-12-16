import type { directory, Payload } from "./directory.ts";
import { CommandNotAccepted } from "./guest.ts";
import { ToolError } from "./http.ts";

const text = { type: "string", minLength: 1 };
const thread = { threadId: text };
const message = { message: text, clientRequestId: text };

function tool(name: string, description: string, properties: Payload, required: string[]) {
  return {
    name,
    description,
    inputSchema: { type: "object", properties, required, additionalProperties: false },
  };
}

export const tools = [
  tool("t3_project_list", "List the configured Boat project.", {}, []),
  tool(
    "t3_thread_launch",
    "Run a new thread on a private small VM. Reuse clientRequestId on retries.",
    { projectId: text, title: text, ...message },
    ["projectId", "title", "message"],
  ),
  tool("t3_thread_list", "List launched threads without waking them.", { projectId: text }, []),
  tool(
    "t3_thread_send",
    "Wake this thread if necessary and send a follow-up.",
    { ...thread, ...message },
    ["threadId", "message"],
  ),
  tool("t3_thread_read", "Read the latest conversation, cached while asleep.", thread, [
    "threadId",
  ]),
  tool("t3_thread_wait", "Wait for the current run without waking a stopped machine.", thread, [
    "threadId",
  ]),
];

interface Backend {
  run<T>(
    binding: string,
    wake: boolean,
    fn: (sandboxId: string) => Promise<T>,
  ): Promise<T | undefined>;
  call(sandboxId: string, name: string, args: Payload): Promise<Payload>;
}

export function controller(
  projectId: string,
  store: ReturnType<typeof directory>,
  backend: Backend,
) {
  const launching = new Map<string, Promise<Payload>>();
  async function deliver(binding: string, name: string, args: Payload) {
    const result = await backend.run(binding, true, async (id) => {
      if (!args.clientRequestId) return backend.call(id, name, args);
      const request = `${name}:${String(args.clientRequestId)}`;
      const claim = await store.claim(binding, request, String(args.message));
      if (claim.status === "done") return claim.result;
      if (claim.status === "conflict")
        throw new ToolError("Request ID already used for another message.");
      if (claim.status === "uncertain")
        throw new ToolError("Delivery pending or uncertain. Check the guest before retrying.");
      try {
        const reply = await backend.call(id, name, args);
        store.delivered(binding, request, reply);
        return reply;
      } catch (error) {
        if (!(error instanceof CommandNotAccepted)) throw error;
        store.forget(binding, request);
        throw new ToolError("The VM did not run that command. Retry the same request.");
      }
    });
    if (!result) throw new ToolError("Machine unavailable.");
    return result;
  }
  return async (name: string, args: Payload): Promise<Payload> => {
    const schema = tools.find((entry) => entry.name === name)?.inputSchema;
    if (
      !schema ||
      schema.required.some((key) => !Object.hasOwn(args, key)) ||
      Object.entries(args).some(
        ([key, value]) =>
          !Object.hasOwn(schema.properties, key) ||
          typeof value !== "string" ||
          !value.trim() ||
          value.length > (key === "message" ? 120000 : 256),
      )
    ) {
      throw new ToolError("Unsupported tool or invalid arguments.");
    }
    if (args.projectId !== undefined && args.projectId !== projectId)
      throw new ToolError("Unknown project.");
    if (name === "t3_project_list")
      return { projects: [{ id: projectId, title: projectId }], nextCursor: null };
    if (name === "t3_thread_list") return { threads: store.list(), nextCursor: null };
    if (name === "t3_thread_launch") {
      const title = String(args.title);
      const request = typeof args.clientRequestId === "string" ? args.clientRequestId : undefined;
      const record = await store.reserve(projectId, title, request, {
        projectId,
        title,
        message: args.message,
      });
      if (!record) throw new ToolError("clientRequestId already used for a different launch.");
      if (record.receipt) return record.receipt;
      const { binding } = record;
      const pending = launching.get(binding);
      if (pending) return pending;
      const launch = deliver(binding, name, { ...args, clientRequestId: binding })
        .then((result) => {
          if (typeof result.threadId !== "string" || !result.threadId)
            throw new Error("Invalid launch result");
          const receipt = { ...result, projectId };
          store.record(binding, result.threadId, receipt);
          return receipt;
        })
        .finally(() => launching.delete(binding));
      launching.set(binding, launch);
      return launch;
    }
    const row = store.lookup(String(args.threadId));
    if (!row) throw new ToolError("Unknown thread.");
    if (name === "t3_thread_send") return deliver(row.binding, name, args);
    const result = await backend.run(row.binding, false, async (id) => {
      const reply = await backend.call(id, name, args);
      if (name === "t3_thread_read") store.cache(row.binding, reply);
      return reply;
    });
    if (result && name === "t3_thread_wait") return result;
    const history = result ?? store.history(row.binding);
    if (!history) throw new ToolError("No cached result. Send a message to resume.");
    const detail = history.thread;
    if (!detail || typeof detail !== "object" || !("status" in detail))
      throw new ToolError("No cached status.");
    if (name === "t3_thread_read") {
      return { ...history, thread: { ...detail, projectId }, cached: !result };
    }
    return {
      threadId: args.threadId,
      status: detail.status,
      runId: "latestRunId" in detail ? detail.latestRunId : null,
      timedOut: false,
      cached: true,
    };
  };
}
