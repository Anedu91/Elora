import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Elora, Refused, type Context } from "../src/elora.ts";

const REPO = resolve(import.meta.dir, "..");
const human: Context = { actor: "manuel", cwd: "/work" };
const agent: Context = { actor: "agent:omp", cwd: "/work/repo" };

let home: string;
let elora: Elora;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "elora-"));
  cpSync(join(REPO, "registry"), join(home, "registry"), { recursive: true });
  cpSync(join(REPO, "kinds"), join(home, "kinds"), { recursive: true });
  elora = new Elora(home);
});

afterEach(() => rmSync(home, { recursive: true, force: true }));

const capture = (title = "Subir tarifas a respond", body = "Cliente pidió subir el archivo.") =>
  elora.capture({ project: "respond-io", title, body }, human);

describe("capture", () => {
  test("allocates sequential ids with a slug and starts in inbox", () => {
    const first = capture("Subir tarifas: ¡Ñandú 2027!");
    const second = capture("Otra cosa");
    expect(second.id).toBe("002-otra-cosa");
    const long = capture("Subir tabla de formas de pago permitidas para ventas en México");
    expect(first.id).toBe("001-subir-tarifas-nandu-2027");
    expect(long.id).toBe("003-subir-tabla-de-formas-de-pago-permitidas");
    expect(first.status).toBe("inbox");
    expect(elora.request("1")).toBe("# Subir tarifas: ¡Ñandú 2027!\n\nCliente pidió subir el archivo.\n");
    expect(elora.events("1")).toMatchObject([{ actor: "manuel", type: "capture", to: "inbox", cwd: "/work" }]);
  });

  test("refuses unknown projects and kinds", () => {
    expect(() => elora.capture({ project: "nope", title: "x", body: "" }, human)).toThrow(Refused);
    expect(() => elora.capture({ project: "respond-io", title: "x", body: "", kind: "implement" }, human)).toThrow(
      /unknown kind implement/,
    );
  });
});

describe("lifecycle", () => {
  test("human walks a ticket to done; each move is an event", () => {
    const { id } = capture();
    for (const to of ["todo", "doing", "review", "doing", "review", "done"] as const) elora.move(id, to, {}, human);
    expect(elora.get(id).status).toBe("done");
    expect(elora.events(id).filter((e) => e.type === "move").map((e) => `${e.from}>${e.to}`)).toEqual([
      "inbox>todo",
      "todo>doing",
      "doing>review",
      "review>doing",
      "doing>review",
      "review>done",
    ]);
  });

  test("refuses moves outside the transition table", () => {
    const { id } = capture();
    expect(() => elora.move(id, "review", {}, human)).toThrow(/cannot move from inbox to review/);
    expect(() => elora.move(id, "inbox", {}, human)).toThrow(/already inbox/);
    elora.move(id, "done", {}, human);
    expect(() => elora.move(id, "blocked", {}, human)).toThrow(/cannot move from done to blocked/);
  });

  test("blocked is reachable from any open status and returns to todo or doing", () => {
    const { id } = capture();
    elora.move(id, "blocked", {}, agent);
    expect(() => elora.move(id, "review", {}, human)).toThrow(Refused);
    elora.move(id, "doing", {}, human);
    expect(elora.get(id).status).toBe("doing");
  });

  test("agents cannot approve or close", () => {
    const { id } = capture();
    elora.move(id, "todo", {}, human);
    expect(() => elora.move(id, "doing", {}, agent)).toThrow(/agent:omp cannot move a ticket to doing/);
    elora.move(id, "doing", {}, human);
    elora.log(id, "Subí el archivo a respond.io", { status: "review", next: "Revisar en respond" }, agent);
    expect(() => elora.move(id, "doing", {}, agent)).toThrow(/only manuel approves/);
    expect(() => elora.move(id, "done", {}, agent)).toThrow(/only manuel approves/);
    expect(elora.get(id)).toMatchObject({ status: "review", next: "Revisar en respond" });
  });
});

describe("log", () => {
  test("records work done elsewhere without touching the request", () => {
    const { id } = capture();
    const request = elora.request(id);
    elora.log(id, "Cambié la tabla de tarifas", { next: "Validar con el cliente" }, agent);
    expect(elora.get(id)).toMatchObject({ status: "inbox", next: "Validar con el cliente" });
    expect(elora.events(id).at(-1)).toMatchObject({
      actor: "agent:omp",
      type: "log",
      message: "Cambié la tabla de tarifas",
      cwd: "/work/repo",
    });
    expect(elora.request(id)).toBe(request);
  });

  test("refuses an empty message and unknown tickets", () => {
    const { id } = capture();
    expect(() => elora.log(id, "  ", {}, human)).toThrow(/empty/);
    expect(() => elora.log("99", "x", {}, human)).toThrow(/no ticket 99/);
  });
});

test("list filters by status and project and hides done by default", () => {
  const a = capture("Uno");
  const b = capture("Dos");
  elora.capture({ project: "gnp-home", title: "Tres", body: "" }, human);
  elora.move(a.id, "done", {}, human);
  elora.move(b.id, "todo", {}, human);
  expect(elora.list().map((t) => t.title)).toEqual(["Dos", "Tres"]);
  expect(elora.list({ includeDone: true })).toHaveLength(3);
  expect(elora.list({ status: "done" }).map((t) => t.title)).toEqual(["Uno"]);
  expect(elora.list({ project: "respond-io" }).map((t) => t.title)).toEqual(["Dos"]);
});

describe("cli", () => {
  const cli = (args: string[], env: Record<string, string> = {}, stdin?: string, cwd?: string) => {
    const proc = Bun.spawnSync(["bun", join(REPO, "bin/elora.ts"), ...args], {
      cwd,
      env: { ...process.env, ELORA_HOME: home, ELORA_ACTOR: "", ...env },
      stdin: stdin === undefined ? "ignore" : new TextEncoder().encode(stdin),
    });
    return { code: proc.exitCode, out: proc.stdout.toString(), err: proc.stderr.toString() };
  };

  test("captures from stdin, and agents are refused with exit 1", () => {
    const captured = cli(["capture", "respond-io", "Subir tarifas", "--body", "-"], {}, "Desde el correo.\n");
    expect(captured).toMatchObject({ code: 0, out: "001-subir-tarifas\n" });
    expect(readFileSync(join(home, "tickets/001-subir-tarifas/request.md"), "utf8")).toContain("Desde el correo.");
    expect(cli(["move", "1", "todo"]).code).toBe(0);
    const refused = cli(["move", "1", "doing"], { ELORA_ACTOR: "agent:omp" });
    expect(refused.code).toBe(1);
    expect(refused.err).toContain("only manuel approves");
    expect(cli(["show", "1"]).out).toContain("manuel  move inbox→todo");
  });

  test("show prints the complete latest artifact of each kind and only names older runs", () => {
    const { id } = capture();
    const dir = join(home, "tickets", id);
    const plan = "# Current plan\n\n1. Confirm the request.\n2. Ship the change.\n";
    const research = "# Current research\n\n> The checkout is unavailable.\n\nKeep the stored evidence.";
    for (const [name, body] of [
      ["plan-1.md", "Superseded plan marker"],
      ["plan-2.md", plan],
      ["research-2.md", "Superseded research marker"],
      ["research-10.md", research],
    ] as const) {
      writeFileSync(join(dir, name), body);
    }
    symlinkSync("unavailable.md", join(dir, "research-1.md"));

    const { code, out } = cli(["show", id]);
    expect(code).toBe(0);
    expect(out).toContain(`plan-2.md\n${plan}`);
    expect(out).toContain(`research-10.md\n${research}`);
    expect(out).toContain("plan-1.md");
    expect(out).toContain("research-1.md");
    expect(out).toContain("research-2.md");
    expect(out).not.toContain("Superseded plan marker");
    expect(out).not.toContain("Superseded research marker");
  });

  test.each([
    ["2 files", " source.txt | 5 +++++\n notes.md   | 3 ---\n 2 files changed, 5 insertions(+), 3 deletions(-)\n"],
    ["3 files", " source.txt | 5 +++++\n image.png  | Bin 120 -> 238 bytes\n script.sh  | 0\n 3 archivos cambiados, 5 inserciones(+)\n"],
    ["0 files", "commit bbbbbbb000000000000000000000000000000000\n\n    Empty commit referencing a previous stat:\n\n     source.txt | 5 +++++\n     1 file changed, 5 insertions(+)\n"],
  ])("show reads stored steps with %s changed in the second step", (files, stat) => {
    const request = "Keep the original request visible.";
    const { id } = capture("Review the steps", request);
    elora.log(id, "Context from the project", {}, agent);
    const path = join(home, "unavailable-checkout");
    const checkRun = join(home, "check-ran");
    const check = `touch "${checkRun}"`;
    writeFileSync(join(home, "registry/projects.json"), JSON.stringify([
      { id: "respond-io", name: "Fixture", client: "simple-seguros", path, check },
    ]));

    const dir = join(home, "tickets", id);
    const ticket = join(dir, "ticket.json");
    const events = join(dir, "events.jsonl");
    for (const step of [
      {
        ts: "2026-01-02T12:00:00Z",
        sha: "aaaaaaa000000000000000000000000000000000",
        exitCode: 0,
        stat: " source.txt | 5 +++++\n 1 file changed, 5 insertions(+)\n",
      },
      { ts: "2026-01-01T12:00:00Z", sha: "bbbbbbb000000000000000000000000000000000", exitCode: 7, stat },
    ]) {
      appendFileSync(events, JSON.stringify({
        type: "step", actor: agent.actor, cwd: path, check, outputTail: "", ...step,
      }) + "\n");
    }
    const originalTicket = readFileSync(ticket, "utf8");
    const originalEvents = readFileSync(events, "utf8");

    const { code, out } = cli(["show", id]);
    expect(code).toBe(0);
    expect(out.match(/^Steps:\n((?:  .+\n)*)/m)?.[1]).toBe(
      `  2026-01-02T12:00:00Z  aaaaaaa  pass  1 file changed\n` +
      `  2026-01-01T12:00:00Z  bbbbbbb  fail  ${files} changed\n`,
    );
    expect(out).toContain(request);
    const history = out.split("\nevents:\n")[1];
    expect(history).toContain("agent:omp  log  Context from the project");
    expect(history).not.toMatch(/\bstep\b|aaaaaaa|bbbbbbb/);
    expect(existsSync(checkRun)).toBe(false);
    expect(readFileSync(ticket, "utf8")).toBe(originalTicket);
    expect(readFileSync(events, "utf8")).toBe(originalEvents);
  });

  test("captures a ticket with the fix kind", () => {
    const captured = cli(["capture", "elora", "x", "--kind", "fix", "--body", "y"]);
    expect(captured.code).toBe(0);
    const shown = cli(["show", captured.out.trim()]);
    expect(shown.code).toBe(0);
    expect(shown.out).toMatch(/^kind\s+fix$/m);
  });

  test("refuses an unknown kind on capture", () => {
    const refused = cli(["capture", "elora", "x", "--kind", "unregistered", "--body", "y"]);
    expect(refused.code).toBe(1);
    expect(refused.err).toContain("unknown kind");
  });

  test("usage errors exit 2", () => {
    expect(cli(["move", "1"]).code).toBe(2);
    expect(cli(["list", "--status", "nope"]).code).toBe(2);
    expect(cli(["frobnicate"]).code).toBe(2);
  });

  describe("step", () => {
    const passingCheck = `printf 'ran\\n' >> "$HOME/project/check-ran" && test -f source.txt && printf 'check passed\\n'`;
    const git = (cwd: string, ...args: string[]) => {
      const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
      const proc = Bun.spawnSync(["git", ...args], {
        cwd, env: { ...env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
      });
      if (proc.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${proc.stderr.toString()}`);
      return proc.stdout.toString();
    };

    const init = (path: string, content: string) => {
      mkdirSync(path);
      git(path, "init", "-q");
      git(path, "config", "user.name", "Elora Fixture");
      git(path, "config", "user.email", "fixture@example.test");
      git(path, "config", "commit.gpgsign", "false");
      writeFileSync(join(path, ".gitignore"), "check-ran\n");
      writeFileSync(join(path, "source.txt"), content);
      git(path, "add", ".");
      git(path, "commit", "-qm", "Fixture commit");
      return git(path, "rev-parse", "HEAD").trim();
    };

    const fixture = (check: string | null = passingCheck, registeredPath = "~/project") => {
      const path = join(home, "project");
      const caller = join(home, "caller");
      mkdirSync(caller);
      const sha = init(path, "fixture\n");
      const { id } = capture();
      writeFileSync(join(home, "registry/projects.json"), JSON.stringify([
        { id: "respond-io", name: "Fixture", client: "simple-seguros", path: registeredPath, check: check ?? undefined },
      ]));
      const dir = join(home, "tickets", id);
      const state = () => readFileSync(join(dir, "ticket.json"), "utf8");
      const history = () => readFileSync(join(dir, "events.jsonl"), "utf8");
      const previous = history();
      const ran = join(path, "check-ran");
      const step = (input = sha, ref = id, env: Record<string, string> = {}) =>
        cli(["step", ref, input], { HOME: home, XDG_CONFIG_HOME: home, ELORA_ACTOR: agent.actor, ...env }, undefined, caller);
      const recorded = () => {
        const after = history();
        expect(after.startsWith(previous)).toBe(true);
        const lines = after.slice(previous.length).trimEnd().split("\n");
        expect(lines).toHaveLength(1);
        return JSON.parse(lines[0]!);
      };
      const refuse = (outcome: { code: number | null; err: string }, reason: RegExp) => {
        expect(outcome.code).toBe(1);
        expect(outcome.err).toMatch(reason);
        expect(history()).toBe(previous);
        expect(existsSync(ran)).toBe(false);
      };
      return { path, caller, sha, state, step, ran, recorded, refuse };
    };

    test("show does not invoke Git or checks with a registered checkout available", () => {
      const f = fixture();
      expect(f.step().code).toBe(0);
      rmSync(f.ran);

      const bin = join(home, "bin");
      const gitRan = join(home, "git-ran");
      mkdirSync(bin);
      writeFileSync(join(bin, "git"), '#!/bin/sh\n: > "$ELORA_SHOW_GIT_MARKER"\nexec "$ELORA_SHOW_REAL_GIT" "$@"\n', { mode: 0o755 });
      const { code, out } = cli(["show", "1"], {
        HOME: home,
        XDG_CONFIG_HOME: home,
        PATH: `${bin}:${process.env.PATH}`,
        ELORA_SHOW_GIT_MARKER: gitRan,
        ELORA_SHOW_REAL_GIT: Bun.which("git")!,
      }, undefined, f.caller);

      expect(code).toBe(0);
      expect(out).toContain(`${f.sha.slice(0, 7)}  pass`);
      expect(existsSync(gitRan)).toBe(false);
      expect(existsSync(f.ran)).toBe(false);
    });

    test.each(["~/project", "project", "~/alias"])("records a clean commit from outside %s without changing ticket state", (path) => {
      const f = fixture(passingCheck, path);
      if (path === "~/alias") symlinkSync(f.path, join(home, "alias"), "dir");
      writeFileSync(f.ran, "already ignored\n");
      const state = f.state();
      expect(f.step(f.sha.slice(0, 12), "1").code).toBe(0);
      expect(f.recorded()).toEqual({
        type: "step",
        ts: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/),
        actor: agent.actor,
        cwd: realpathSync(f.caller),
        sha: f.sha,
        stat: git(f.path, "show", "--stat", f.sha, "--"),
        check: passingCheck,
        exitCode: 0,
        outputTail: "check passed\n",
      });
      expect(f.state()).toBe(state);
      expect(readFileSync(f.ran, "utf8")).toBe("already ignored\nran\n");
    });

    test("returns failure after recording the check exit code and diagnostic", () => {
      const check = "printf 'fixture failed\\n' >&2; exit 7";
      const f = fixture(check);
      expect(f.step().code).toBeGreaterThan(0);
      expect(f.recorded()).toMatchObject({ type: "step", sha: f.sha, check, exitCode: 7, outputTail: "fixture failed\n" });
    });

    test("retains only the bounded combined stdout and stderr tail", () => {
      const f = fixture(
        `printf 'early marker\\n'; awk 'BEGIN {for (i=0; i<50000; i++) printf "☃"}'; ` +
        `printf '\\nfinal stdout\\n'; printf 'final stderr\\n' >&2`,
      );
      expect(f.step().code).toBe(0);
      const finalLines = "\nfinal stdout\nfinal stderr\n";
      const snowmen = Math.floor((8192 - Buffer.byteLength(finalLines)) / Buffer.byteLength("☃"));
      expect(f.recorded().outputTail).toBe("☃".repeat(snowmen) + finalLines);
    });

    test.each(["staged", "unstaged", "untracked"])("refuses a %s change without running the check", (kind) => {
      const f = fixture();
      if (kind === "untracked") writeFileSync(join(f.path, "untracked.txt"), "new\n");
      else {
        writeFileSync(join(f.path, "source.txt"), "edited\n");
        if (kind === "staged") {
          git(f.path, "add", "source.txt");
          writeFileSync(join(f.path, "source.txt"), "fixture\n");
        }
      }
      f.refuse(f.step(), /dirty working tree/);
    });

    test("refuses older, absent, and non-SHA revisions without running the check", () => {
      const f = fixture();
      writeFileSync(join(f.path, "source.txt"), "second\n");
      git(f.path, "commit", "-qam", "Second fixture commit");
      f.refuse(f.step(), /not HEAD/);
      f.refuse(f.step("0".repeat(f.sha.length)), /no commit matches/);
      f.refuse(f.step("HEAD"), /hexadecimal commit SHA/);
    });

    test("refuses an unknown ticket", () => {
      const f = fixture();
      f.refuse(f.step(f.sha, "99"), /no ticket 99/);
    });

    test.each([null, " \t "])("refuses an absent or blank check (%j)", (check) => {
      const f = fixture(check);
      f.refuse(f.step(), /no configured check/);
    });

    test("refuses a project directory where Git cannot verify the commit", () => {
      const f = fixture(passingCheck, "~/not-a-repo");
      mkdirSync(join(home, "not-a-repo"));
      f.refuse(f.step(), /git rev-parse.*failed/);
    });

    test("refuses a registered subdirectory of a different worktree", () => {
      const f = fixture(passingCheck, "~/project/nested");
      mkdirSync(join(f.path, "nested"));
      f.refuse(f.step(), /not the Git worktree root/);
    });

    test("refuses a configured worktree root outside the registered directory", () => {
      const f = fixture();
      const other = join(home, "other");
      mkdirSync(other);
      cpSync(join(f.path, "source.txt"), join(other, "source.txt"));
      cpSync(join(f.path, ".gitignore"), join(other, ".gitignore"));
      git(f.path, "config", "core.worktree", other);
      f.refuse(f.step(), /not the Git worktree root/);
    });

    test("verifies the registered HEAD despite caller repository overrides", () => {
      const f = fixture();
      const other = join(home, "other");
      init(other, "other fixture\n");
      expect(f.step(f.sha, undefined, {
        GIT_DIR: join(other, ".git"),
        GIT_WORK_TREE: other,
        GIT_INDEX_FILE: join(other, ".git/index"),
      }).code).toBe(0);
      expect(f.recorded()).toMatchObject({ type: "step", sha: f.sha, exitCode: 0 });
    });

    test("still refuses a staged change when the caller supplies a clean index", () => {
      const f = fixture();
      const cleanIndex = join(home, "clean-index");
      cpSync(join(f.path, ".git/index"), cleanIndex);
      writeFileSync(join(f.path, "source.txt"), "staged elsewhere\n");
      git(f.path, "add", "source.txt");
      writeFileSync(join(f.path, "source.txt"), "fixture\n");
      f.refuse(f.step(f.sha, undefined, { GIT_INDEX_FILE: cleanIndex }), /dirty working tree/);
    });
  });
});
