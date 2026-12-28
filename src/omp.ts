import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";

const SANDBOX = "/usr/bin/sandbox-exec";

function sandboxCommand(binary: string, paths: string[]): string[] {
  const roots = new Set(paths);
  const anchors = new Set<string>();
  // Moving an ancestor would move a protected tree out of the path-based profile.
  for (const root of roots) {
    for (let parent = dirname(root); !anchors.has(parent); parent = dirname(parent)) anchors.add(parent);
  }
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
  project: string, tickets: string, prompt: string, options: { skill?: string; maxCost?: number },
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
  const ticketsPath = resolve(tickets);
  const command = sandboxCommand(binary, [project, cwd, ticketsPath, realpathSync(ticketsPath)]);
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
  let proc;
  try {
    proc = Bun.spawn([...command, ...args], {
      cwd, signal, killSignal: "SIGKILL",
      stdin: prompt === undefined ? "ignore" : Buffer.from(prompt), stdout: "pipe", stderr: "pipe",
    });
  } catch (err) {
    throw new Error(`cannot start omp in ${cwd}: ${err instanceof Error ? err.message : err}`);
  }
  // A descendant can still hold the pipes after the direct child is killed.
  const readPipe = (pipe: ReadableStream<Uint8Array>) =>
    new Response(pipe.pipeThrough(new TransformStream<Uint8Array, Uint8Array>(), { signal }));
  const [output, stderr, code] = await Promise.all([
    readPipe(proc.stdout).bytes(), readPipe(proc.stderr).text(), proc.exited,
  ]).finally(() => signal.throwIfAborted());
  if (code !== 0 || proc.signalCode !== null) {
    const exit = proc.signalCode === null ? `exit ${code}` : `signal ${proc.signalCode}`;
    const diagnostic = stderr.trim();
    throw new Error(`omp ${args[0]} failed (${exit})${diagnostic ? `: ${diagnostic}` : ""}`);
  }
  return output;
}
