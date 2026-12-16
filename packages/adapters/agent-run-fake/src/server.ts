import { type AgentRunClient, AgentRunError, isAgentRunError, LIMITS } from "@footing/agent-run-contract";

// The Agent Run API over HTTP in front of any AgentRunClient: a local fake server for the HTTP adapter's tests and
// the conformance suite. A `(Request) => Promise<Response>` handler, so a test calls it as `fetch` or puts it
// behind `Bun.serve`.

export interface FakeServerOptions {
  /** When set, every call needs `Authorization: Bearer <token>`. */
  token?: string;
}

export type FetchHandler = (req: Request) => Promise<Response>;

function problem(err: AgentRunError): Response {
  return new Response(JSON.stringify({ type: "about:blank", ...err.toProblem() }), {
    status: err.status,
    headers: { "content-type": "application/problem+json" },
  });
}

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
}

const seconds = (ms: number) => String(Math.max(0, Math.ceil(ms / 1000)));

export function fakeRunServer(client: AgentRunClient, opts: FakeServerOptions = {}): FetchHandler {
  return async (req) => {
    try {
      if (opts.token !== undefined && req.headers.get("authorization") !== `Bearer ${opts.token}`) {
        return new Response(JSON.stringify({ title: "sign-in needed", status: 401, code: "unauthorized" }), {
          status: 401,
          headers: { "content-type": "application/problem+json" },
        });
      }
      const url = new URL(req.url);
      const parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
      if (parts[0] !== "v1") throw new AgentRunError("not_found", `no route ${url.pathname}`);
      if (req.method === "GET" && parts.length === 2 && parts[1] === "agents") {
        return json({ agents: await client.agents() });
      }
      if (req.method === "GET" && parts.length === 5 && parts[1] === "agents" && parts[3] === "personas") {
        try {
          return json(await client.persona(parts[2] as string, parts[4] as string));
        } catch (err) {
          // Agent Plane answers this route in the conversation API's format: `{ error: { code, message } }`.
          if (isAgentRunError(err) && err.code === "not_found") {
            return json({ error: { code: "not_found", message: err.message } }, 404);
          }
          throw err;
        }
      }
      if (parts[1] !== "runs") throw new AgentRunError("not_found", `no route ${url.pathname}`);
      if (req.method === "POST" && parts.length === 2) {
        const key = req.headers.get("idempotency-key");
        if (!key) throw new AgentRunError("invalid_request", "Idempotency-Key header required");
        let body: unknown;
        try {
          body = await req.json();
        } catch {
          throw new AgentRunError("invalid_request", "body is not JSON");
        }
        const { run, retryAfterMs } = await client.submit(body as never, { idempotencyKey: key });
        const headers: Record<string, string> = { location: `/v1/runs/${run.id}` };
        if (retryAfterMs !== undefined) headers["retry-after"] = seconds(retryAfterMs);
        return json(run, 202, headers);
      }
      const runId = parts[2];
      if (!runId) throw new AgentRunError("not_found", `no route ${url.pathname}`);
      if (req.method === "GET" && parts.length === 3) {
        const raw = url.searchParams.get("wait");
        let waitSeconds: number | undefined;
        if (raw !== null) {
          waitSeconds = Number(raw);
          if (!Number.isInteger(waitSeconds) || waitSeconds < 0 || waitSeconds > LIMITS.maxWaitSeconds) {
            throw new AgentRunError("invalid_request", `wait must be an integer 0–${LIMITS.maxWaitSeconds}`);
          }
        }
        const { run, retryAfterMs } = await client.get(runId, waitSeconds !== undefined ? { waitSeconds } : undefined);
        return json(run, 200, retryAfterMs !== undefined ? { "retry-after": seconds(retryAfterMs) } : {});
      }
      if (req.method === "POST" && parts.length === 4 && parts[3] === "cancel") {
        return json(await client.cancel(runId), 202);
      }
      if (req.method === "GET" && parts.length === 4 && parts[3] === "questions" && client.questions) {
        return json({ questions: await client.questions(runId) });
      }
      if (req.method === "POST" && parts.length === 5 && parts[3] === "questions" && parts[4] && client.answer) {
        let body: unknown;
        try {
          body = await req.json();
        } catch {
          throw new AgentRunError("invalid_request", "body is not JSON");
        }
        return json(await client.answer(runId, decodeURIComponent(parts[4]), body as never), 200);
      }
      if (req.method === "GET" && parts.length === 5 && parts[3] === "artifacts" && parts[4]) {
        const a = await client.artifact(runId, parts[4]);
        return new Response(new Uint8Array(a.bytes), {
          status: 200,
          headers: {
            "content-type": a.mediaType,
            digest: `sha-256=${Buffer.from(a.sha256, "hex").toString("base64")}`,
          },
        });
      }
      throw new AgentRunError("not_found", `no route ${req.method} ${url.pathname}`);
    } catch (err) {
      if (isAgentRunError(err)) return problem(err);
      return problem(new AgentRunError("internal", (err as Error).message));
    }
  };
}
