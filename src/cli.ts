import { parseArgs } from "node:util";
import { defaultHome, Elora, HUMAN, isStatus, Refused, RUN_KINDS, STATUSES, type Context, type Status, type Ticket } from "./elora.ts";
import { serve } from "./serve.ts";

const USAGE = `elora: register and follow work across projects

Usage:
  elora capture <project> <title> [--body <text> | --body -] [--kind <kind>] [--next <text>]
  elora list [--status <status>] [--project <project>] [--all]
  elora show <ticket>
  elora serve
  elora move <ticket> <status> [-m <message>] [--next <text>]
  elora log <ticket> <message> [--status <status>] [--next <text>]
  elora step <ticket> <sha>
  elora run <ticket> <${RUN_KINDS.join("|")}> [--skill <name>] [--max-cost <usd>]
  elora projects

<ticket> is a number (12) or a full id (012-fix-quotes).
--body - reads the request from stdin.
Statuses: ${STATUSES.join(", ")}.
ELORA_ACTOR names who acts (default ${HUMAN}); agents use agent:<name>.`;

class UsageError extends Error {}

export async function main(argv: string[]): Promise<number> {
  try {
    return (await run(argv)) ?? 0;
  } catch (err) {
    if (err instanceof Refused) {
      console.error(`elora: ${err.message}`);
      return 1;
    }
    if (
      err instanceof UsageError ||
      (err instanceof Error && "code" in err && String(err.code).startsWith("ERR_PARSE_ARGS"))
    ) {
      console.error(`elora: ${err.message}\n\n${USAGE}`);
      return 2;
    }
    throw err;
  }
}

async function run(argv: string[]): Promise<number | void> {
  const [command, ...rest] = argv;
  if (!command || command === "help" || command === "--help" || command === "-h") {
    console.log(USAGE);
    return;
  }
  const ctx: Context = { actor: process.env.ELORA_ACTOR || HUMAN, cwd: process.cwd() };
  if (command === "run") {
    const { positionals, values } = parseArgs({
      args: rest, allowPositionals: true,
      options: { skill: { type: "string" }, "max-cost": { type: "string" } },
    });
    const [ref, input] = expect(positionals, ["ticket", RUN_KINDS.join("|")]);
    const kind = RUN_KINDS.find((kind) => kind === input);
    if (!kind) throw new UsageError(`unsupported run kind ${input}; expected ${RUN_KINDS.join(", ")}`);
    const cost = values["max-cost"]?.trim();
    let maxCost: number | undefined;
    if (cost !== undefined) {
      maxCost = Number(cost);
      if (!Number.isFinite(maxCost) || maxCost <= 0 || !/^(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(cost)) {
        throw new UsageError("--max-cost must be a finite positive USD amount");
      }
    }
    const elora = new Elora(defaultHome());
    console.log(await elora.run(ref, kind, { skill: values.skill, maxCost }, ctx));
    return;
  }
  const { values, positionals } = parseArgs({
    args: rest,
    allowPositionals: true,
    options: {
      body: { type: "string" },
      kind: { type: "string" },
      next: { type: "string" },
      status: { type: "string" },
      project: { type: "string" },
      message: { type: "string", short: "m" },
      all: { type: "boolean" },
    },
  });
  const elora = new Elora(defaultHome());
  const status = values.status === undefined ? undefined : parseStatus(values.status);

  switch (command) {
    case "capture": {
      const [project, title] = expect(positionals, ["project", "title"]);
      const body = values.body === "-" ? await Bun.stdin.text() : (values.body ?? "");
      const ticket = elora.capture({ project, title, body, kind: values.kind, next: values.next }, ctx);
      console.log(ticket.id);
      return;
    }
    case "list": {
      expect(positionals, []);
      if (values.project !== undefined) elora.project(values.project);
      printTable(elora.list({ status, project: values.project, includeDone: values.all }));
      return;
    }
    case "show": {
      const [ref] = expect(positionals, ["ticket"]);
      const ticket = elora.get(ref);
      const project = elora.project(ticket.project);
      const client = elora.client(project.client);
      const steps: string[] = [];
      const history: string[] = [];
      for (const e of elora.events(ref)) {
        if (e.type === "step") {
          const files = statFileCount(e.stat);
          steps.push(`  ${e.ts}  ${e.sha.slice(0, 7)}  ${e.exitCode === 0 ? "pass" : "fail"}  ${files} file${files === 1 ? "" : "s"} changed`);
        } else {
          const detail = e.type === "run" ? e.artifact ?? e.message : e.message;
          history.push(
            `  ${e.ts}  ${e.actor}  ${e.type}${e.to ? ` ${e.from ?? ""}→${e.to}` : ""}${detail ? `  ${detail}` : ""}`,
          );
        }
      }
      const artifacts = elora.artifacts(ref);
      console.log(
        [
          `${ticket.id}  [${ticket.status}]`,
          `project  ${project.id} (${client?.name ?? project.client}${client?.surface ? `, via ${client.surface}` : ""})`,
          `path     ${project.path}`,
          `kind     ${ticket.kind ?? "-"}`,
          `next     ${ticket.next ?? "-"}`,
          `created  ${ticket.created}   updated ${ticket.updated}`,
          "",
          elora.request(ref).trimEnd(),
          "",
          "Steps:",
          ...steps,
          "",
          artifacts.length ? "artifacts:" : "artifacts: none",
          ...artifacts.map(({ name, body }) => body === undefined ? `  ${name}` : `  ${name}\n${body}`),
          "",
          "events:",
          ...history,
        ].join("\n"),
      );
      return;
    }
    case "serve": {
      expect(positionals, []);
      console.log(`Elora dashboard: ${serve(elora).url}`);
      return;
    }
    case "move": {
      const [ref, to] = expect(positionals, ["ticket", "status"]);
      const ticket = elora.move(ref, parseStatus(to), { message: values.message, next: values.next }, ctx);
      console.log(`${ticket.id} ${ticket.status}`);
      return;
    }
    case "log": {
      const [ref, message] = expect(positionals, ["ticket", "message"]);
      const ticket = elora.log(ref, message, { status, next: values.next }, ctx);
      console.log(`${ticket.id} ${ticket.status}`);
      return;
    }
    case "step": {
      const [ref, sha] = expect(positionals, ["ticket", "sha"]);
      const exitCode = await elora.step(ref, sha, ctx);
      if (exitCode !== 0) console.error(`elora: check failed (exit ${exitCode}); result recorded`);
      return exitCode;
    }
    case "projects": {
      expect(positionals, []);
      const rows = elora.projects.map((p) => [p.id, p.client, elora.client(p.client)?.surface ?? "-", p.path]);
      printRows([["project", "client", "surface", "path"], ...rows]);
      return;
    }
    default:
      throw new UsageError(`unknown command ${command}`);
  }
}

function expect<const N extends readonly string[]>(positionals: string[], names: N): { [K in keyof N]: string } {
  if (positionals.length !== names.length) {
    throw new UsageError(
      names.length ? `expected ${names.map((n) => `<${n}>`).join(" ")}` : `unexpected argument ${positionals[0]}`,
    );
  }
  // Length checked above: one positional per name.
  const named = positionals as { [K in keyof N]: string };
  return named;
}

function parseStatus(value: string): Status {
  if (!isStatus(value)) throw new UsageError(`unknown status ${value}; known: ${STATUSES.join(", ")}`);
  return value;
}

function statFileCount(stat: string): number {
  // Count the file rows above the summary using Git's locale-independent separator.
  const summary = /(?:^|\n) \S[^\n]*\n?$/.exec(stat);
  let files = 0;
  for (let end = summary?.index ?? 0; end > 0;) {
    const start = stat.lastIndexOf("\n", end - 1) + 1;
    if (stat[start] !== " " || stat.lastIndexOf(" | ", end - 1) < start) break;
    files++;
    end = start - 1;
  }
  return files;
}

function printTable(tickets: Ticket[]): void {
  if (!tickets.length) {
    console.log("no tickets");
    return;
  }
  printRows([
    ["id", "status", "project", "kind", "next"],
    ...tickets.map((t) => [t.id, t.status, t.project, t.kind ?? "-", t.next ?? "-"]),
  ]);
}

function printRows(rows: string[][]): void {
  const widths = rows[0]!.map((_, i) => Math.max(...rows.map((r) => r[i]!.length)));
  for (const row of rows) console.log(row.map((cell, i) => cell.padEnd(widths[i]!)).join("  ").trimEnd());
}
