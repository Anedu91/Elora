import { closeSync, existsSync, fstatSync, lstatSync, mkdtempSync, openSync, readFileSync, readlinkSync, readSync, realpathSync, rmSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const SANDBOX = "/usr/bin/sandbox-exec";

function anchorEntries(path: string, anchors: Set<string>): void {
  let dir = "/";
  let links = 0;
  const pending = path.split("/").reverse();
  while (pending.length) {
    const part = pending.pop()!;
    if (!part || part === ".") continue;
    if (part === "..") {
      dir = dirname(dir);
      continue;
    }
    const entry = join(dir, part);
    anchors.add(entry);
    if (!lstatSync(entry).isSymbolicLink()) {
      dir = entry;
      continue;
    }
    // Match macOS's symlink traversal limit if an entry changes during setup.
    if (++links > 32) throw new Error(`cannot protect ${path}: too many symbolic links`);
    const target = readlinkSync(entry);
    if (target.startsWith("/")) dir = "/";
    // Follow links one hop at a time, preserving ".." until after link resolution.
    const parts = target.split("/");
    for (let i = parts.length - 1; i >= 0; i--) pending.push(parts[i]!);
  }
}

function sandboxCommand(binary: string, paths: string[]): string[] {
  const roots = new Set(paths);
  const anchors = new Set(["/"]);
  // A move or replacement of any entry in either resolution chain can change where a root points.
  for (const root of roots) anchorEntries(root, anchors);
  const parameters: string[] = [];
  const match = (kind: "literal" | "subpath", entries: Set<string>) => Array.from(entries, (path) => {
    const name = `PATH_${parameters.length / 2}`;
    parameters.push("-D", `${name}=${path}`);
    return `(${kind} (param "${name}"))`;
  }).join(" ");
  const profile = `(version 1)
(allow default)
(deny file-write* ${match("subpath", roots)})
(deny file-write-unlink file-write-create ${match("literal", anchors)})`;
  return [SANDBOX, "-p", profile, ...parameters, binary];
}

export async function runOmp(
  project: string, tickets: { registered: string; canonical: string }, prompt: string, options: { skill?: string; maxCost?: number },
): Promise<Uint8Array> {
  if (!process.execArgv.includes("--no-env-file") || !process.execArgv.includes("--config=/dev/null")) {
    throw new Error("cannot start omp safely: invoke elora or ./bin/elora.ts directly, without plain bun");
  }
  const binary = Bun.which("omp");
  if (!binary) throw new Error("cannot start omp: executable not found on PATH");
  if (process.platform !== "darwin" || !existsSync(SANDBOX)) {
    throw new Error("cannot start omp safely: macOS sandbox-exec is unavailable");
  }
  const cwd = realpathSync(project);
  const command = sandboxCommand(binary, [project, cwd, resolve(tickets.registered), tickets.canonical]);
  const abort = new AbortController();
  const cancel = () => abort.abort(new Error("omp run cancelled (SIGINT)"));
  process.on("SIGINT", cancel);
  try {
    if (options.skill !== undefined) {
      const listed = await invoke(command, cwd, ["skill", "list", "--json"], abort.signal);
      const { skills } = JSON.parse(new TextDecoder().decode(listed)) as { skills: { name: string; filePath: string }[] };
      const skill = skills.find(({ name }) => name === options.skill);
      if (!skill) throw new Error(`installed skill not found: ${JSON.stringify(options.skill)}`);
      prompt += `\n\nSelected skill instructions:\n\n${readFileSync(skill.filePath, "utf8")}`;
    }

    const result = await invoke(command, cwd, [
      "-p", "--allow-home", "--no-session",
      ...(options.maxCost === undefined ? [] : [`--max-cost=${options.maxCost}`]),
    ], abort.signal, prompt);
    if (!/\S/u.test(new TextDecoder().decode(result))) throw new Error("omp returned no result");
    return result;
  } finally {
    process.off("SIGINT", cancel);
  }
}

async function invoke(command: string[], cwd: string, args: string[], signal: AbortSignal, prompt?: string): Promise<Uint8Array> {
  signal.throwIfAborted();
  // Anonymous captures let the direct process exit determine completion, not EOF from its descendants.
  const scratch = mkdtempSync(join(tmpdir(), "elora-omp-"));
  const captures: number[] = [];
  const capture = (stream: string) => {
    const path = join(scratch, stream);
    const fd = openSync(path, "wx+", 0o600);
    captures.push(fd);
    unlinkSync(path);
    return fd;
  };
  try {
    let stdout, stderr;
    try {
      stdout = capture("stdout");
      stderr = capture("stderr");
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
    let proc;
    try {
      proc = Bun.spawn([...command, ...args], {
        cwd, signal, killSignal: "SIGKILL",
        stdin: prompt === undefined ? "ignore" : Buffer.from(prompt), stdout, stderr,
      });
    } catch (err) {
      throw new Error(`cannot start omp in ${cwd}: ${err instanceof Error ? err.message : err}`);
    }
    const code = await proc.exited;
    signal.throwIfAborted();
    if (code !== 0 || proc.signalCode !== null) {
      const exit = proc.signalCode === null ? `exit ${code}` : `signal ${proc.signalCode}`;
      const diagnostic = capturedBytes(stderr).toString("utf8").trim();
      throw new Error(`omp ${args[0]} failed (${exit})${diagnostic ? `: ${diagnostic}` : ""}`);
    }
    return capturedBytes(stdout);
  } finally {
    for (const fd of captures) closeSync(fd);
  }
}

function capturedBytes(fd: number): Buffer {
  // Read only what was present at exit; an inherited descriptor may still be open for writing.
  const bytes = Buffer.allocUnsafe(fstatSync(fd).size);
  let offset = 0;
  while (offset < bytes.length) {
    const n = readSync(fd, bytes, offset, bytes.length - offset, offset);
    if (n === 0) return bytes.subarray(0, offset);
    offset += n;
  }
  return bytes;
}
