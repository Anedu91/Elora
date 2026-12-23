import { Refused, STATUSES, type Elora, type Ticket } from "./elora.ts";

const headers = {
  "Cache-Control": "no-store",
  "Cross-Origin-Resource-Policy": "same-origin",
  "X-Content-Type-Options": "nosniff",
};

export function serve(elora: Elora, port?: number) {
  const dashboard = Bun.file(new URL("./dashboard.html", import.meta.url));
  return Bun.serve({
    hostname: "127.0.0.1",
    port,
    development: false,
    fetch(request, server) {
      if (request.headers.get("host") !== server.url.host) {
        return new Response("Invalid Host", { status: 403, headers });
      }
      if (request.method !== "GET") {
        return new Response("Method not allowed", { status: 405, headers: { ...headers, Allow: "GET" } });
      }

      const { pathname, searchParams } = new URL(request.url);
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
        let ticket: Ticket;
        try {
          ticket = elora.get(id);
        } catch (err) {
          if (err instanceof Refused) return new Response("Ticket not found", { status: 404, headers });
          throw err;
        }
        if (ticket.id === id) {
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
          }, { headers });
        }
      }
      return new Response("Not found", { status: 404, headers });
    },
  });
}
