import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export const STATUSES = ["inbox", "todo", "doing", "review", "blocked", "done"] as const;
export type Status = (typeof STATUSES)[number];

/** Allowed moves. Any status except done can also move to blocked. */
const TRANSITIONS: Record<Status, readonly Status[]> = {
  inbox: ["todo", "done"],
  todo: ["doing", "done"],
  doing: ["review"],
  review: ["doing", "done"],
  blocked: ["todo", "doing"],
  done: [],
};
/** The only targets an agent may move a ticket to. */
const AGENT_TARGETS: Partial<Record<Status, true>> = { review: true, blocked: true };

export const HUMAN = "manuel";

export interface Client {
  id: string;
  name: string;
  surface: string | null;
}

export interface Project {
  id: string;
  name: string;
  client: string;
  path: string;
}

export interface Ticket {
  id: string;
  title: string;
  project: string;
  kind: string | null;
  status: Status;
  next: string | null;
  created: string;
  updated: string;
}

export type EventType = "capture" | "move" | "log" | "run";

export interface TicketEvent {
  ts: string;
  actor: string;
  type: EventType;
  from?: Status;
  to?: Status;
  message?: string;
  cwd: string;
}

/** Who is acting and from where; every write records both. */
export interface Context {
  actor: string;
  cwd: string;
}

/** A request the rules refuse. The CLI prints the message and exits non-zero. */
export class Refused extends Error {}

export function isStatus(value: string): value is Status {
  return (STATUSES as readonly string[]).includes(value);
}

export function isAgent(actor: string): boolean {
  return actor.startsWith("agent:");
}

export function checkMove(from: Status, to: Status, actor: string): void {
  if (from === to) throw new Refused(`ticket is already ${to}`);
  const allowed = to === "blocked" ? from !== "done" : TRANSITIONS[from].includes(to);
  if (!allowed) throw new Refused(`cannot move from ${from} to ${to}`);
  if (isAgent(actor) && !AGENT_TARGETS[to]) {
    throw new Refused(`${actor} cannot move a ticket to ${to}; only ${HUMAN} approves and closes`);
  }
}

/** Lowercase ASCII words joined by dashes, cut at a word boundary to at most 40 characters. */
export function slugify(title: string): string {
  const slug = title
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
  if (slug.length <= 40) return slug;
  const cut = slug.slice(0, 41);
  return cut.includes("-") ? cut.slice(0, cut.lastIndexOf("-")) : slug.slice(0, 40);
}

export function expandPath(path: string): string {
  return path === "~" || path.startsWith("~/") ? join(homedir(), path.slice(1)) : path;
}

const now = () => new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
const TICKET_DIR = /^(\d{3,})-[a-z0-9-]+$/;
const ARTIFACT = /^([a-z]+)-(\d+)\.md$/;

export class Elora {
  readonly clients: Client[];
  readonly projects: Project[];
  readonly kinds: string[];
  private readonly ticketsDir: string;

  constructor(readonly home: string) {
    this.clients = readJson<Client[]>(join(home, "registry", "clients.json"));
    this.projects = readJson<Project[]>(join(home, "registry", "projects.json"));
    this.kinds = readdirSync(join(home, "kinds"))
      .filter((f) => f.endsWith(".md"))
      .map((f) => f.slice(0, -3))
      .sort();
    this.ticketsDir = join(home, "tickets");
    mkdirSync(this.ticketsDir, { recursive: true });
  }

  project(id: string): Project {
    const project = this.projects.find((p) => p.id === id);
    if (!project) throw new Refused(`unknown project ${id}; known: ${this.projects.map((p) => p.id).join(", ")}`);
    return project;
  }

  client(id: string): Client | undefined {
    return this.clients.find((c) => c.id === id);
  }

  capture(
    input: { project: string; title: string; body: string; kind?: string; next?: string },
    ctx: Context,
  ): Ticket {
    this.project(input.project);
    if (input.kind !== undefined) this.checkKind(input.kind);
    const slug = slugify(input.title);
    if (!slug) throw new Refused("title needs at least one letter or digit");
    return this.locked(() => {
      const number = Math.max(0, ...this.ticketDirs().map((d) => Number(TICKET_DIR.exec(d)![1]))) + 1;
      const id = `${String(number).padStart(3, "0")}-${slug}`;
      const dir = join(this.ticketsDir, id);
      mkdirSync(dir);
      const ts = now();
      const ticket: Ticket = {
        id,
        title: input.title.trim(),
        project: input.project,
        kind: input.kind ?? null,
        status: "inbox",
        next: input.next ?? null,
        created: ts,
        updated: ts,
      };
      const body = input.body.trim();
      writeFileSync(join(dir, "request.md"), `# ${ticket.title}\n${body ? `\n${body}\n` : ""}`, { flag: "wx" });
      this.save(ticket);
      this.append(id, { ts, actor: ctx.actor, type: "capture", to: "inbox", cwd: ctx.cwd });
      return ticket;
    });
  }

  list(filter: { status?: Status; project?: string; includeDone?: boolean } = {}): Ticket[] {
    return this.ticketDirs()
      .map((d) => this.load(d))
      .filter(
        (t) =>
          (filter.status ? t.status === filter.status : filter.includeDone || t.status !== "done") &&
          (!filter.project || t.project === filter.project),
      );
  }

  /** Resolve `12`, `012` or `012-slug` to a ticket. */
  get(ref: string): Ticket {
    return this.load(this.resolve(ref));
  }

  move(ref: string, to: Status, opts: { message?: string; next?: string }, ctx: Context): Ticket {
    const id = this.resolve(ref);
    return this.locked(() => {
      const ticket = this.load(id);
      checkMove(ticket.status, to, ctx.actor);
      const from = ticket.status;
      const ts = now();
      Object.assign(ticket, { status: to, updated: ts }, opts.next !== undefined && { next: opts.next });
      this.save(ticket);
      this.append(id, { ts, actor: ctx.actor, type: "move", from, to, message: opts.message, cwd: ctx.cwd });
      return ticket;
    });
  }

  /** Record work done elsewhere; with `status`, the entry is a move carrying the message. */
  log(ref: string, message: string, opts: { status?: Status; next?: string }, ctx: Context): Ticket {
    if (!message.trim()) throw new Refused("log message is empty");
    if (opts.status) return this.move(ref, opts.status, { message, next: opts.next }, ctx);
    const id = this.resolve(ref);
    return this.locked(() => {
      const ticket = this.load(id);
      const ts = now();
      Object.assign(ticket, { updated: ts }, opts.next !== undefined && { next: opts.next });
      this.save(ticket);
      this.append(id, { ts, actor: ctx.actor, type: "log", message, cwd: ctx.cwd });
      return ticket;
    });
  }

  request(ref: string): string {
    return readFileSync(join(this.ticketsDir, this.resolve(ref), "request.md"), "utf8");
  }

  /** Artifact file names, ordered by kind then run number. */
  artifacts(ref: string): string[] {
    return readdirSync(join(this.ticketsDir, this.resolve(ref)))
      .flatMap((f) => {
        const m = ARTIFACT.exec(f);
        return m ? [{ f, kind: m[1]!, n: Number(m[2]) }] : [];
      })
      .sort((a, b) => a.kind.localeCompare(b.kind) || a.n - b.n)
      .map((a) => a.f);
  }

  events(ref: string): TicketEvent[] {
    const file = join(this.ticketsDir, this.resolve(ref), "events.jsonl");
    if (!existsSync(file)) return [];
    return readFileSync(file, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as TicketEvent);
  }

  private checkKind(kind: string): void {
    if (!this.kinds.includes(kind)) throw new Refused(`unknown kind ${kind}; known: ${this.kinds.join(", ")}`);
  }

  private ticketDirs(): string[] {
    return readdirSync(this.ticketsDir).filter((d) => TICKET_DIR.test(d)).sort();
  }

  private resolve(ref: string): string {
    const dirs = this.ticketDirs();
    if (/^\d+$/.test(ref)) {
      const n = Number(ref);
      const id = dirs.find((d) => Number(TICKET_DIR.exec(d)![1]) === n);
      if (id) return id;
    } else if (dirs.includes(ref)) {
      return ref;
    }
    throw new Refused(`no ticket ${ref}`);
  }

  private load(id: string): Ticket {
    return readJson<Ticket>(join(this.ticketsDir, id, "ticket.json"));
  }

  private save(ticket: Ticket): void {
    const file = join(this.ticketsDir, ticket.id, "ticket.json");
    writeFileSync(`${file}.tmp`, `${JSON.stringify(ticket, null, 2)}\n`);
    renameSync(`${file}.tmp`, file);
  }

  private append(id: string, event: TicketEvent): void {
    appendFileSync(join(this.ticketsDir, id, "events.jsonl"), `${JSON.stringify(event)}\n`);
  }

  /** Serialize writers across processes with an exclusive lock file; a lock older than 30s is stale. */
  private locked<T>(fn: () => T): T {
    const lock = join(this.ticketsDir, ".lock");
    for (let attempt = 0; ; attempt++) {
      try {
        closeSync(openSync(lock, "wx"));
        break;
      } catch (err) {
        if (!(err instanceof Error && "code" in err && err.code === "EEXIST")) throw err;
        const age = Date.now() - (statSync(lock, { throwIfNoEntry: false })?.mtimeMs ?? Date.now());
        if (age > 30_000) rmSync(lock, { force: true });
        else if (attempt >= 200) throw new Refused("tickets are locked by another elora process");
        else Bun.sleepSync(25);
      }
    }
    try {
      return fn();
    } finally {
      rmSync(lock, { force: true });
    }
  }
}

function readJson<T>(file: string): T {
  return JSON.parse(readFileSync(file, "utf8")) as T;
}

/** The Elora repository: `ELORA_HOME`, else the folder this module is installed in. */
export function defaultHome(): string {
  return process.env.ELORA_HOME ?? resolve(import.meta.dir, "..");
}
