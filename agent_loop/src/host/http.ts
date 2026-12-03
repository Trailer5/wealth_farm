import type { createAgentBackend } from "./backend.ts";
import { jsonResponse, readJsonRequest, RequestBodyError } from "./web.ts";

export type AgentHttpAccess = "agent" | "manager:read" | "manager:review" | "manager:control";

export type AgentHttpOptions = {
  readonly basePath?: string;
  readonly authorize: (request: Request, access: AgentHttpAccess) => string | null | Response | Promise<string | null | Response>;
  readonly session?: (request: Request, userId: string) => Response | Promise<Response>;
  readonly managerControl?: "wake" | "all";
};

export function createAgentHttpHandler(backend: ReturnType<typeof createAgentBackend>, options: AgentHttpOptions) {
  const base = (options.basePath ?? "/api").replace(/\/$/, "");
  if (base && !/^\/(?:[\w-]+\/)*[\w-]+$/.test(base)) throw new TypeError("basePath must be an absolute URL path");
  const { runs, conversations, manager } = backend;
  return async (request: Request): Promise<Response> => {
    const { pathname, searchParams } = new URL(request.url);
    const path = pathname.startsWith(`${base}/`) ? pathname.slice(base.length) : "";
    const { method } = request;
    async function serve(access: AgentHttpAccess, handle: (userId: string) => Response | Promise<Response>) {
      const owner = await options.authorize(request, access);
      if (owner instanceof Response) return owner;
      if (!owner) return jsonResponse(401, { error: "Authentication required" });
      try {
        return await handle(owner);
      } catch (error) {
        if (error instanceof RequestBodyError) return jsonResponse(error.status, { error: error.message });
        throw error;
      }
    }

    if (path === "/session" && method === "GET") {
      if (options.session) return serve("agent", (owner) => options.session!(request, owner));
      if (backend.session) return serve("agent", () => jsonResponse(200, backend.session));
    }
    if (path === "/runs" && method === "GET") return serve("agent", runs.list);
    if (path === "/runs" && method === "POST") return serve("agent", (owner) => runs.create(owner, request));
    const run = /^\/runs\/([\w-]+)$/.exec(path);
    if (run && method === "DELETE") return serve("agent", (owner) => runs.cancel(owner, run[1]));

    if (conversations) {
      if (path === "/conversations" && method === "GET") return serve("agent", conversations.list);
      const conversation = /^\/conversations\/([\w-]+)$/.exec(path);
      if (conversation && method === "GET") return serve("agent", (owner) => conversations.get(owner, conversation[1]));
      if (conversation && method === "DELETE") return serve("agent", (owner) => conversations.remove(owner, conversation[1]));
    }

    if (manager) {
      if (path === "/manager" && method === "GET") {
        const kind = searchParams.get("reportKind");
        return serve("manager:read", () => manager.overview({
          reportQuery: searchParams.get("report") ?? undefined, taskQuery: searchParams.get("task") ?? undefined,
          reportHistory: Number(searchParams.get("reportHistory") ?? 20), taskHistory: Number(searchParams.get("taskHistory") ?? 20),
          reportKind: kind === "development" || kind === "monitoring" ? kind : undefined, includeStats: false,
        }));
      }
      if (path === "/manager/statistics" && method === "GET") return serve("manager:read", manager.statistics);
      if (path === "/manager/code" && method === "GET" && manager.code) return serve("manager:read", () => manager.code!(searchParams));
      const report = /^\/manager\/reports\/([\w-]+)$/.exec(path);
      if (report && method === "GET") return serve("manager:read", () => manager.report(report[1]));
      if (report && method === "POST") return serve("manager:review", (owner) => manager.reviewRequest(owner, report[1], request));
      const task = /^\/manager\/tasks\/([\w-]+)$/.exec(path);
      if (task && method === "GET") return serve("manager:read", () => manager.task(task[1]));
      if (path === "/manager/wake" && method === "POST" && options.managerControl) return serve("manager:control", (owner) => manager.control(owner, { action: "wake" }));
      if (path === "/manager/control" && method === "POST" && options.managerControl === "all") return serve("manager:control", async (owner) => manager.control(owner, await readJsonRequest(request)));
    }
    return jsonResponse(404, { error: "Not found" });
  };
}