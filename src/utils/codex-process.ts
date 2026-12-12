const groups = new WeakSet<Deno.ChildProcess>();

// The npm launcher and native binary share a private group on Linux.
export function spawnCodex(args: string[], cwd?: string, command = "codex") {
  const grouped = Deno.build.os === "linux";
  const child = new Deno.Command(grouped ? "setsid" : command, {
    args: grouped ? ["--", command, ...args] : args,
    cwd,
    stdin: "piped",
    stdout: "piped",
    stderr: "piped",
  }).spawn();
  if (grouped) groups.add(child);
  return child;
}

export function signalCodex(child: Deno.ChildProcess, signal: Deno.Signal) {
  if (groups.has(child)) {
    try {
      Deno.kill(-child.pid, signal);
      return;
    } catch { /* setsid may not have run yet. */ }
  }
  try {
    child.kill(signal);
  } catch { /* Already exited. */ }
}

export async function runCodex(
  args: string[],
  timeoutMs: number,
  cwd?: string,
  input = "",
) {
  const child = spawnCodex(args, cwd);
  const abort = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    signalCodex(child, "SIGKILL");
    abort.abort();
  }, timeoutMs);
  const drain = (stream: ReadableStream<Uint8Array>) =>
    new Response(
      stream.pipeThrough(new TransformStream(), { signal: abort.signal }),
    ).text().catch(() => "");
  const writer = child.stdin.getWriter();
  try {
    const [status, stdout, stderr] = await Promise.all([
      child.status,
      drain(child.stdout),
      drain(child.stderr),
      (async () => {
        try {
          if (input) await writer.write(new TextEncoder().encode(input));
        } finally {
          await writer.close();
        }
      })().catch(() => {}),
    ]);
    return { code: status.code, stdout, stderr, timedOut };
  } finally {
    clearTimeout(timer);
    writer.releaseLock();
  }
}
