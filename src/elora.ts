import { appendFileSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { constants, homedir } from "node:os";
import { join, resolve } from "node:path";
import { runOmp } from "./omp.ts";

export const RUN_KINDS = ["research", "plan", "fix"] as const;
export type RunKind = (typeof RUN_KINDS)[number];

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
  check?: string;
  harness?: string;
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

export type EventType = "capture" | "move" | "log" | "run" | "step";

interface StepEvidence {
  sha: string;
  stat: string;
  check: string;
  exitCode: number;
  outputTail: string;
}

export type TicketEvent = {
  ts: string;
  actor: string;
  from?: Status;
  to?: Status;
  message?: string;
  cwd: string;
} & (
  | { type: Exclude<EventType, "run" | "step"> }
  | ({ type: "step" } & StepEvidence)
  | ({ type: "run" } & ({ artifact: string; from: Status; to: "review" } | { artifact?: never; message: string }))
);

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

function moveRefusal(from: Status, to: Status, actor: string) {
  if (from === to) return "same";
  if (!(to === "blocked" ? from !== "done" : TRANSITIONS[from].includes(to))) return "transition";
  if (isAgent(actor) && !AGENT_TARGETS[to]) return "actor";
}

export function allowedMoves(from: Status, actor: string): Status[] {
  return STATUSES.filter((to) => moveRefusal(from, to, actor) === undefined);
}

export function checkMove(from: Status, to: Status, actor: string): void {
  switch (moveRefusal(from, to, actor)) {
    case "same": throw new Refused(`ticket is already ${to}`);
    case "transition": throw new Refused(`cannot move from ${from} to ${to}`);
    case "actor": throw new Refused(`${actor} cannot move a ticket to ${to}; only ${HUMAN} approves and closes`);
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
  readonly kinds: string[];
  private readonly ticketsDir: string;

  constructor(readonly home: string) {
    this.clients = readJson<Client[]>(join(home, "registry", "clients.json"));
    this.kinds = readdirSync(join(home, "kinds"))
      .filter((f) => f.endsWith(".md"))
      .map((f) => f.slice(0, -3))
      .sort();
    this.ticketsDir = join(home, "tickets");
  }

  get projects(): Project[] {
    return readJson<Project[]>(join(this.home, "registry", "projects.json"));
  }

  project(id: string): Project {
    const projects = this.projects;
    const project = projects.find((p) => p.id === id);
    if (!project) throw new Refused(`unknown project ${id}; known: ${projects.map((p) => p.id).join(", ")}`);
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
    mkdirSync(this.ticketsDir, { recursive: true });
    return this.locked(() => {
      const number = Math.max(0, ...this.ticketDirs().map((d) => Number(TICKET_DIR.exec(d)![1]))) + 1;
      const id = `${String(number).padStart(3, "0")}-${slug}`;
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
      // Publish the directory only after all files are ready for readers.
      const dir = mkdtempSync(join(this.ticketsDir, ".capture-"));
      try {
        writeFileSync(join(dir, "request.md"), `# ${ticket.title}\n${body ? `\n${body}\n` : ""}`, { flag: "wx" });
        this.save(dir, ticket);
        this.append(dir, { ts, actor: ctx.actor, type: "capture", to: "inbox", cwd: ctx.cwd });
        renameSync(dir, join(this.ticketsDir, id));
      } catch (err) {
        rmSync(dir, { recursive: true, force: true });
        throw err;
      }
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
      const dir = join(this.ticketsDir, id);
      this.save(dir, ticket);
      this.append(dir, { ts, actor: ctx.actor, type: "move", from, to, message: opts.message, cwd: ctx.cwd });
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
      const dir = join(this.ticketsDir, id);
      this.save(dir, ticket);
      this.append(dir, { ts, actor: ctx.actor, type: "log", message, cwd: ctx.cwd });
      return ticket;
    });
  }

  async step(ref: string, inputSha: string, ctx: Context): Promise<number> {
    const ticketId = this.resolve(ref);
    const { id, check, path } = this.project(this.load(ticketId).project);
    if (!check?.trim()) throw new Refused(`project ${id} has no configured check`);
    if (!/^[0-9a-f]{4,64}$/i.test(inputSha)) throw new Refused("provide a hexadecimal commit SHA");

    const registered = resolve(this.home, expandPath(path));
    // Run in the registered checkout even when called from a Git hook or another repository.
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
    const root = projectGit(registered, env, ["rev-parse", "--show-toplevel"]).slice(0, -1);
    const cwd = realpathSync(root);
    if (cwd !== realpathSync(registered)) {
      throw new Refused(`registered directory ${registered} is not the Git worktree root (${cwd})`);
    }
    const git = (...args: string[]) => projectGit(cwd, env, args);
    const head = git("rev-parse", "--verify", "HEAD^{commit}").trim();
    const hashes = git("rev-parse", `--disambiguate=${inputSha.toLowerCase()}`).trim();
    if (!hashes) throw new Refused(`no commit matches ${inputSha} in project ${id}`);
    if (hashes.includes("\n")) throw new Refused(`ambiguous commit SHA ${inputSha} in project ${id}`);
    if (hashes !== head) throw new Refused(`${inputSha} is not HEAD of project ${id} (${head})`);
    if (git("status", "--porcelain=v1", "--untracked-files=all", "--ignore-submodules=none")) {
      throw new Refused(`project ${id} has a dirty working tree`);
    }
    const stat = git("show", "--stat", "--no-color", head, "--");
    const { exitCode, outputTail } = await runCheck(check, cwd, env);

    this.locked(() => this.append(join(this.ticketsDir, ticketId), {
      ts: now(), actor: ctx.actor, cwd: ctx.cwd, type: "step",
      sha: head, stat, check, exitCode, outputTail,
    }));
    return exitCode;
  }

  async run(ref: string, kind: RunKind, opts: { skill?: string; maxCost?: number }, ctx: Context): Promise<string> {
    const id = this.resolve(ref);
    const ticketsDir = realpathSync(this.ticketsDir);
    const dir = join(ticketsDir, id);
    // Comparing status alone misses a move away and back during the run.
    const lastMove = () => readEvents(dir).findLastIndex((event) => event.type === "move");
    const event = { ...ctx, type: "run" as const };
    const fail = (reason: unknown): never => {
      const message = reason instanceof Error ? reason.message : String(reason);
      this.append(dir, { ...event, ts: now(), message });
      throw new Refused(message);
    };
    const { runHarness, cwd, prompt, move } = this.locked(() => {
      const ticket = this.load(id, ticketsDir);
      if (ticket.status !== "doing" && ticket.status !== "review") {
        throw new Refused(`cannot run ${id} in ${ticket.status}; expected doing or review`);
      }
      try {
        const project = this.project(ticket.project);
        const harness = project.harness === undefined ? "omp" : project.harness;
        const runHarness = harness === "omp" ? runOmp : undefined;
        if (!runHarness) throw new Refused(`unsupported harness ${JSON.stringify(harness)} for project ${project.id}; expected "omp"`);
        const cwd = resolve(this.home, expandPath(project.path));
        const template = readFileSync(join(this.home, "kinds", `${kind}.md`), "utf8");
        const files = this.artifactFiles(dir);
        if (kind === "plan") {
          const latest = files.findLastIndex((file) => file.kind === "research");
          if (latest > 0) files.unshift(files.splice(latest, 1)[0]!);
        }
        const fields = {
          ticket: id,
          project: project.id,
          request: readFileSync(join(dir, "request.md"), "utf8"),
          artifacts: files.map(({ name }) => `### ${name}\n\n${readFileSync(join(dir, name), "utf8")}`).join("\n\n") || "(No previous artifacts.)",
        };
        const prompt = template.replace(/\{(ticket|project|request|artifacts)\}/g, (_, key: keyof typeof fields) => fields[key]);
        return { runHarness, cwd, prompt, move: lastMove() };
      } catch (err) {
        return fail(err);
      }
    }, ticketsDir);

    let result: Uint8Array;
    try {
      result = await runHarness(cwd, { registered: this.ticketsDir, canonical: ticketsDir }, prompt, opts);
    } catch (err) {
      return this.locked(() => fail(err), ticketsDir);
    }

    return this.locked(() => {
      const current = this.load(id, ticketsDir);
      const from = current.status;
      if ((from !== "doing" && from !== "review") || move !== lastMove()) {
        return fail(`ticket ${id} moved during the run (now ${from}); result discarded`);
      }
      const latest = this.artifactFiles(dir).findLast((file) => file.kind === kind);
      const number = (latest?.n ?? 0) + 1;
      const artifact = `${kind}-${number}.md`;
      const ts = now();
      writeFileSync(join(dir, artifact), result, { flag: "wx" });
      Object.assign(current, { kind, status: "review", updated: ts });
      this.save(dir, current);
      this.append(dir, { ...event, ts, artifact, from, to: "review" });
      return artifact;
    }, ticketsDir);
  }

  request(ref: string): string {
    return readFileSync(join(this.ticketsDir, this.resolve(ref), "request.md"), "utf8");
  }

  /** Artifacts ordered by kind then run number, with a body only for the latest of each kind. */
  artifacts(ref: string): { name: string; body?: string }[] {
    const dir = join(this.ticketsDir, this.resolve(ref));
    return this.artifactFiles(dir).map(({ name, kind }, i, files) =>
      kind === files[i + 1]?.kind ? { name } : { name, body: readFileSync(join(dir, name), "utf8") },
    );
  }

  private artifactFiles(dir: string): { name: string; kind: string; n: number }[] {
    return readdirSync(dir)
      .flatMap((name) => {
        const m = ARTIFACT.exec(name);
        return m ? [{ name, kind: m[1]!, n: Number(m[2]) }] : [];
      })
      .sort((a, b) => a.kind.localeCompare(b.kind) || a.n - b.n);
  }

  events(ref: string): TicketEvent[] {
    return readEvents(join(this.ticketsDir, this.resolve(ref)));
  }

  private checkKind(kind: string): void {
    if (!this.kinds.includes(kind)) throw new Refused(`unknown kind ${kind}; known: ${this.kinds.join(", ")}`);
  }

  private ticketDirs(): string[] {
    try {
      return readdirSync(this.ticketsDir).filter((d) => TICKET_DIR.test(d)).sort();
    } catch (err) {
      if (err instanceof Error && "code" in err && err.code === "ENOENT") return [];
      throw err;
    }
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

  private load(id: string, ticketsDir = this.ticketsDir): Ticket {
    return readJson<Ticket>(join(ticketsDir, id, "ticket.json"));
  }

  private save(dir: string, ticket: Ticket): void {
    const file = join(dir, "ticket.json");
    writeFileSync(`${file}.tmp`, `${JSON.stringify(ticket, null, 2)}\n`);
    renameSync(`${file}.tmp`, file);
  }

  private append(dir: string, event: TicketEvent): void {
    appendFileSync(join(dir, "events.jsonl"), `${JSON.stringify(event)}\n`);
  }

  /** Serialize writers across processes with an exclusive lock file; a lock older than 30s is stale. */
  private locked<T>(fn: () => T, ticketsDir = this.ticketsDir): T {
    const lock = join(ticketsDir, ".lock");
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

export function statFileCount(stat: string): number {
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

function projectGit(cwd: string, env: NodeJS.ProcessEnv, args: string[]): string {
  const action = `git ${args[0]} in ${cwd}`;
  let proc;
  try {
    proc = Bun.spawnSync(["git", "--no-optional-locks", "--no-replace-objects", "-c", "core.fsmonitor=false", ...args], {
      cwd, env,
    });
  } catch (err) {
    throw new Refused(`cannot run ${action}: ${err instanceof Error ? err.message : err}`);
  }
  if (proc.exitCode !== 0) throw new Refused(`${action} failed: ${proc.stderr.toString().trim()}`);
  return proc.stdout.toString();
}

const CHECK_TAIL_BYTES = 8 * 1024;

async function runCheck(check: string, cwd: string, env: NodeJS.ProcessEnv) {
  // Merge descriptors before starting the command so its tail preserves write order.
  let proc;
  try {
    proc = Bun.spawn(["/bin/sh", "-c", 'exec /bin/sh -c "$1" 2>&1', "elora step", check], {
      cwd, env, stdin: "ignore", stdout: "pipe", stderr: "inherit",
    });
  } catch (err) {
    throw new Refused(`cannot start check in ${cwd}: ${err instanceof Error ? err.message : err}`);
  }

  const tail = Buffer.allocUnsafe(CHECK_TAIL_BYTES);
  let length = 0;
  let end = 0;
  for await (const data of proc.stdout) {
    const chunk = data.subarray(-tail.length);
    const first = Math.min(chunk.length, tail.length - end);
    tail.set(chunk.subarray(0, first), end);
    if (first < chunk.length) tail.set(chunk.subarray(first), 0);
    end = (end + chunk.length) % tail.length;
    length = Math.min(length + chunk.length, tail.length);
  }
  const exit = await proc.exited;
  const signal = proc.signalCode;
  const exitCode = signal === null ? exit : 128 + (typeof signal === "number" ? signal : constants.signals[signal]);
  const bytes = length < tail.length ? tail.subarray(0, length)
    : end === 0 ? tail : Buffer.concat([tail.subarray(end), tail.subarray(0, end)]);
  const text = bytes.toString();
  // Replacing invalid UTF-8 can expand the decoded text past the byte limit.
  let excess = Buffer.byteLength(text) - tail.length;
  let start = 0;
  for (const char of text) {
    if (excess <= 0) break;
    excess -= Buffer.byteLength(char);
    start += char.length;
  }
  return { exitCode, outputTail: text.slice(start) };
}

function readEvents(dir: string): TicketEvent[] {
  const file = join(dir, "events.jsonl");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as TicketEvent);
}

function readJson<T>(file: string): T {
  return JSON.parse(readFileSync(file, "utf8")) as T;
}

/** The Elora repository: `ELORA_HOME`, else the folder this module is installed in. */
export function defaultHome(): string {
  return process.env.ELORA_HOME ?? resolve(import.meta.dir, "..");
}
