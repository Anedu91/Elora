import { allowedMoves, HUMAN, isStatus, Refused, STATUSES, type Elora } from "./elora.ts";

const headers = {
  "Cache-Control": "no-store",
  "Cross-Origin-Resource-Policy": "same-origin",
  "X-Content-Type-Options": "nosniff",
};

function exactTicket(elora: Elora, id: string) {
  try {
    const ticket = elora.get(id);
    if (ticket.id === id) return ticket;
  } catch (err) {
    if (!(err instanceof Refused)) throw err;
  }
}

function writeError(status: number, error: string) {
  return Response.json({ error }, { status, headers });
}

async function writeTicket(request: Request, origin: string, elora: Elora, id: string, action: "move" | "log") {
  if (request.headers.get("origin") !== origin) return writeError(403, "Invalid Origin");
  const mediaType = request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  if (mediaType !== "application/json") return writeError(415, "Expected application/json");

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return writeError(400, "Invalid JSON");
  }
  const field = action === "move" ? "status" : "message";
  if (!body || typeof body !== "object" || !Object.hasOwn(body, field) || Object.keys(body).length !== 1) {
    return writeError(400, `Expected only ${field}`);
  }
  const value = (body as Record<string, unknown>)[field];
  if (typeof value !== "string") return writeError(400, `Expected ${field} to be text`);
  const status = action === "move" && isStatus(value) ? value : undefined;
  if (action === "move" && status === undefined) return writeError(400, "Unknown status");
  if (!exactTicket(elora, id)) return writeError(404, "Ticket not found");

  const ctx = { actor: HUMAN, cwd: process.cwd() };
  try {
    if (status !== undefined) elora.move(id, status, {}, ctx);
    else elora.log(id, value, {}, ctx);
    return Response.json({ ok: true }, { headers });
  } catch (err) {
    if (err instanceof Refused) return writeError(action === "move" ? 409 : 400, err.message);
    throw err;
  }
}

export function serve(elora: Elora, port?: number) {
  const dashboard = Bun.file(new URL("./dashboard.html", import.meta.url));
  return Bun.serve({
    hostname: "127.0.0.1",
    port,
    development: false,
    fetch(request, server) {
      if (request.headers.get("host") !== server.url.host) {
        if (request.method === "POST") return writeError(403, "Invalid Host");
        return new Response("Invalid Host", { status: 403, headers });
      }

      const { pathname, searchParams } = new URL(request.url);
      const writeRoute = /^\/api\/tickets\/([^/]+)\/(move|log)$/.exec(pathname);
      if (request.method === "POST" && writeRoute) {
        return writeTicket(request, server.url.origin, elora, writeRoute[1]!, writeRoute[2] as "move" | "log");
      }
      if (request.method !== "GET") {
        return new Response("Method not allowed", { status: 405, headers: { ...headers, Allow: writeRoute ? "POST" : "GET" } });
      }
      if (pathname === "/") {
        return new Response(dashboard, { headers: {
          ...headers,
          "Content-Type": "text/html; charset=utf-8",
          "Content-Security-Policy": "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'",
        } });
      }
      if (pathname === "/api/tickets") {
        const tickets = elora.list({
          project: searchParams.get("project") ?? undefined,
          includeDone: searchParams.get("all") === "1",
        }).map(({ id, title, project, kind, status, next }) => ({ id, title, project, kind, status, next }));
        const projects = elora.projects.map(({ id }) => id);
        return Response.json({ tickets, projects, statuses: STATUSES }, { headers });
      }

      const id = /^\/api\/tickets\/([^/]+)$/.exec(pathname)?.[1];
      if (id !== undefined) {
        const ticket = exactTicket(elora, id);
        if (!ticket) return new Response("Ticket not found", { status: 404, headers });
        const steps = [];
        for (const event of elora.events(id)) {
          if (event.type === "step") {
            steps.push({ sha: event.sha, result: event.exitCode === 0 ? "pass" : "fail", stat: event.stat });
          }
        }
        return Response.json({
          ticket,
          request: elora.request(id),
          artifacts: elora.artifacts(id).filter(({ body }) => body !== undefined),
          steps,
          allowedMoves: allowedMoves(ticket.status, HUMAN),
        }, { headers });
      }
      return new Response("Not found", { status: 404, headers });
    },
  });
}
