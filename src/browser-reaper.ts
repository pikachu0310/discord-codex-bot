import { basename, isAbsolute, join, relative, resolve } from "std/path/mod.ts";

/**
 * Puppeteer starts Chromium in its own session (`detached: true`) and stops it
 * from Node's exit or signal handlers. When Codex terminates a command, Node
 * can die before that cleanup finishes; Chromium is then adopted by init and
 * keeps rendering with nobody connected. This finds such headless browsers in
 * thread worktrees whose Codex turn has ended and stops them.
 *
 * Puppeteer also deletes its temporary profile only when the script awaits
 * `browser.close()`. Scripts that just exit leave hundreds of MB behind, so
 * unused old profiles in the bot's own TMPDIR are removed as well.
 */

export interface ProcessEntry {
  pid: number;
  ppid: number;
  pgid: number;
  elapsedSec: number;
  args: string;
  /** Working directory; null when it could not be read. */
  cwd?: string | null;
}

export interface BrowserReapTarget {
  process: ProcessEntry;
  threadId: string;
  /** Negative for a process group led by the browser. */
  killId: number;
}

export interface BrowserReaperOptions {
  worktreesDir: string;
  isThreadRunning: (threadId: string) => boolean;
  /**
   * Where Codex's puppeteer creates profiles: the bot's TMPDIR, which Codex
   * inherits. Null (the default) leaves unused profiles alone.
   */
  profileRoot?: string | null;
  minAgeSec?: number;
  profileMinAgeMs?: number;
  graceMs?: number;
  intervalMs?: number;
  listProcesses?: () => Promise<ProcessEntry[]>;
  readCwd?: (pid: number) => Promise<string | null>;
  kill?: (id: number, signal: Deno.Signal) => void;
  removeDir?: (path: string) => Promise<void>;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  log?: (message: string) => void;
}

const BROWSERS = new Set([
  "chromium",
  "chromium-browser",
  "chrome",
  "google-chrome",
  "google-chrome-stable",
  "headless_shell",
  "chrome-headless-shell",
]);
const HEADLESS_ONLY = new Set(["headless_shell", "chrome-headless-shell"]);
const CRASHPAD = "chrome_crashpad_handler";
const INIT = new Set(["init", "systemd"]);
const PROFILE_PREFIX = "puppeteer_dev_chrome_profile-";
const SHARED_TEMP_DIRS = new Set(["/", "/tmp", "/var/tmp"]);

const PS_LINE = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/;

export function parsePsOutput(text: string): ProcessEntry[] {
  return text.split("\n").flatMap((line) => {
    const match = PS_LINE.exec(line);
    if (!match) return [];
    const [, pid, ppid, pgid, elapsed, args] = match;
    return [{
      pid: Number(pid),
      ppid: Number(ppid),
      pgid: Number(pgid),
      elapsedSec: Number(elapsed),
      args,
    }];
  });
}

/**
 * The bot's TMPDIR when only the bot uses it (`nix develop` gives each shell
 * its own). A shared /tmp also holds other programs' profiles.
 */
export function botOwnedTempDir(
  tmpdir: string | undefined = Deno.env.get("TMPDIR"),
): string | null {
  if (!tmpdir || !isAbsolute(tmpdir)) return null;
  const dir = resolve(tmpdir);
  return SHARED_TEMP_DIRS.has(dir) ? null : dir;
}

function executableName(entry: ProcessEntry): string {
  return basename(entry.args.split(" ")[0] ?? "");
}

function isMainBrowser(entry: ProcessEntry): boolean {
  return BROWSERS.has(executableName(entry)) &&
    !entry.args.includes("--type=");
}

function isCrashpad(entry: ProcessEntry): boolean {
  return executableName(entry) === CRASHPAD;
}

/** The temporary profile puppeteer created for this browser, if any. */
export function puppeteerProfileDir(entry: ProcessEntry): string | null {
  const dir = /--user-data-dir=(\S+)/.exec(entry.args)?.[1];
  return dir && isAbsolute(dir) && basename(dir).startsWith(PROFILE_PREFIX)
    ? dir
    : null;
}

/** Thread whose worktree contains `cwd`, also after `/close` deleted it. */
export function threadIdForCwd(
  cwd: string | null | undefined,
  worktreesDir: string,
): string | null {
  if (!cwd) return null;
  const path = cwd.replace(/ \(deleted\)$/, "");
  const rel = relative(worktreesDir, path);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) return null;
  return rel.split("/")[0];
}

/** Picks the processes to stop from one process table snapshot. */
export function selectBrowserReapTargets(
  processes: readonly ProcessEntry[],
  options: Pick<BrowserReaperOptions, "worktreesDir" | "isThreadRunning"> & {
    minAgeSec: number;
  },
): BrowserReapTarget[] {
  const byPid = new Map(processes.map((entry) => [entry.pid, entry]));
  const isOrphan = (entry: ProcessEntry) => {
    const parent = byPid.get(entry.ppid);
    // A partial process table does not prove that a parent exited.
    return entry.ppid === 1 ||
      (parent !== undefined && INIT.has(executableName(parent)));
  };
  const idle = (entry: ProcessEntry) => {
    const threadId = threadIdForCwd(entry.cwd, options.worktreesDir);
    return threadId !== null && !options.isThreadRunning(threadId) &&
        isOrphan(entry) && entry.elapsedSec >= options.minAgeSec
      ? threadId
      : null;
  };

  const targets: BrowserReapTarget[] = [];
  const browsersLeft = new Set<string>();
  for (const entry of processes.filter(isMainBrowser)) {
    const headless = entry.args.includes("--headless") ||
      HEADLESS_ONLY.has(executableName(entry));
    const threadId = headless ? idle(entry) : null;
    if (threadId) {
      targets.push({
        process: entry,
        threadId,
        killId: entry.pgid === entry.pid ? -entry.pid : entry.pid,
      });
    } else {
      const owner = threadIdForCwd(entry.cwd, options.worktreesDir);
      if (owner) browsersLeft.add(owner);
    }
  }
  // Crash handlers outlive their browser only rarely; keep those still serving
  // a browser of the same thread.
  for (const entry of processes.filter(isCrashpad)) {
    const threadId = idle(entry);
    if (threadId && !browsersLeft.has(threadId)) {
      targets.push({ process: entry, threadId, killId: entry.pid });
    }
  }
  return targets;
}

async function listProcessesWithPs(): Promise<ProcessEntry[]> {
  const output = await new Deno.Command("ps", {
    args: ["-ww", "-eo", "pid=,ppid=,pgid=,etimes=,args="],
    stdout: "piped",
    stderr: "null",
  }).output();
  if (!output.success) throw new Error(`ps exited with ${output.code}`);
  return parsePsOutput(new TextDecoder().decode(output.stdout));
}

async function readCwdFromProc(pid: number): Promise<string | null> {
  try {
    return await Deno.readLink(`/proc/${pid}/cwd`);
  } catch {
    return null;
  }
}

function formatAge(seconds: number): string {
  if (seconds >= 86400) return `${Math.floor(seconds / 86400)}d`;
  if (seconds >= 3600) return `${Math.floor(seconds / 3600)}h`;
  return `${Math.floor(seconds / 60)}m`;
}

export class OrphanBrowserReaper {
  private readonly minAgeSec: number;
  private readonly profileMinAgeMs: number;
  private readonly graceMs: number;
  private readonly intervalMs: number;
  private readonly listProcesses: () => Promise<ProcessEntry[]>;
  private readonly readCwd: (pid: number) => Promise<string | null>;
  private readonly kill: (id: number, signal: Deno.Signal) => void;
  private readonly removeDir: (path: string) => Promise<void>;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;
  private readonly log: (message: string) => void;
  private running: Promise<BrowserReapTarget[]> | null = null;
  private timer?: ReturnType<typeof setInterval>;

  constructor(private readonly options: BrowserReaperOptions) {
    this.minAgeSec = options.minAgeSec ?? 60;
    this.profileMinAgeMs = options.profileMinAgeMs ?? 60 * 60_000;
    this.graceMs = options.graceMs ?? 5000;
    this.intervalMs = options.intervalMs ?? 5 * 60_000;
    this.listProcesses = options.listProcesses ?? listProcessesWithPs;
    this.readCwd = options.readCwd ?? readCwdFromProc;
    this.kill = options.kill ?? Deno.kill;
    this.removeDir = options.removeDir ??
      ((path) => Deno.remove(path, { recursive: true }));
    this.sleep = options.sleep ??
      ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.now = options.now ?? Date.now;
    this.log = options.log ?? console.log;
  }

  /** Sweeps now and then periodically. Linux only. */
  start(): void {
    if (Deno.build.os !== "linux" || this.timer !== undefined) return;
    void this.sweep();
    this.timer = setInterval(() => void this.sweep(), this.intervalMs);
  }

  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  /** Returns what was signalled. Concurrent calls share one sweep. */
  sweep(): Promise<BrowserReapTarget[]> {
    if (Deno.build.os !== "linux" && !this.options.listProcesses) {
      return Promise.resolve([]);
    }
    this.running ??= this.reap().catch((error) => {
      this.log(`[BrowserReaper] sweep failed: ${error}`);
      return [];
    }).finally(() => this.running = null);
    return this.running;
  }

  private async snapshot(): Promise<ProcessEntry[]> {
    const processes = await this.listProcesses();
    await Promise.all(
      processes
        .filter((entry) => isMainBrowser(entry) || isCrashpad(entry))
        .map(async (entry) => entry.cwd = await this.readCwd(entry.pid)),
    );
    return processes;
  }

  private async reap(): Promise<BrowserReapTarget[]> {
    let processes = await this.snapshot();
    const targets = selectBrowserReapTargets(processes, {
      worktreesDir: this.options.worktreesDir,
      isThreadRunning: this.options.isThreadRunning,
      minAgeSec: this.minAgeSec,
    });

    if (targets.length > 0) {
      for (const target of targets) {
        const { process } = target;
        this.log(
          `[BrowserReaper] thread ${target.threadId}: SIGTERM ${
            target.killId < 0 ? "process group" : "pid"
          } ${process.pid} (${executableName(process)}, started ${
            formatAge(process.elapsedSec)
          } ago, parent gone)`,
        );
        this.signal(target, "SIGTERM");
      }

      await this.sleep(this.graceMs);
      processes = await this.snapshot();
      const stillOrphaned = selectBrowserReapTargets(processes, {
        worktreesDir: this.options.worktreesDir,
        isThreadRunning: this.options.isThreadRunning,
        minAgeSec: this.minAgeSec,
      });
      const alive = new Map(
        stillOrphaned.map(({ process }) => [process.pid, process]),
      );
      for (const target of targets) {
        const now = alive.get(target.process.pid);
        if (
          now?.args === target.process.args &&
          now.pgid === target.process.pgid &&
          now.elapsedSec >= target.process.elapsedSec &&
          threadIdForCwd(now.cwd, this.options.worktreesDir) ===
            target.threadId &&
          !this.options.isThreadRunning(target.threadId)
        ) {
          this.log(
            `[BrowserReaper] pid ${target.process.pid} ignored SIGTERM; SIGKILL`,
          );
          this.signal(target, "SIGKILL");
        }
      }
    }

    // Never take deletion paths from command lines. Profiles can be shared
    // or still in use if termination failed.
    await this.removeUnusedProfiles(processes);
    return targets;
  }

  /** Old puppeteer profiles in the bot's TMPDIR that no process refers to. */
  private async removeUnusedProfiles(
    processes: readonly ProcessEntry[],
  ): Promise<void> {
    const root = this.options.profileRoot;
    if (!root || botOwnedTempDir(root) !== root) return;
    if (await Deno.realPath(root).catch(() => null) !== root) return;
    const inUse = processes.map((entry) => entry.args).join("\n");
    let entries: Deno.DirEntry[];
    try {
      entries = await Array.fromAsync(Deno.readDir(root));
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory || !entry.name.startsWith(PROFILE_PREFIX)) {
        continue;
      }
      const dir = join(root, entry.name);
      if (inUse.includes(dir)) continue;
      const modified = (await Deno.lstat(dir).catch(() => null))?.mtime;
      if (!modified) continue;
      const ageMs = this.now() - modified.getTime();
      if (ageMs < this.profileMinAgeMs) continue;
      await this.removeProfile(
        dir,
        `unused, last changed ${formatAge(ageMs / 1000)} ago`,
      );
    }
  }

  private async removeProfile(dir: string, reason: string): Promise<void> {
    try {
      await this.removeDir(dir);
      this.log(`[BrowserReaper] removed ${dir} (${reason})`);
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) {
        this.log(`[BrowserReaper] could not remove ${dir}: ${error}`);
      }
    }
  }

  private signal(target: BrowserReapTarget, signal: Deno.Signal): void {
    try {
      this.kill(target.killId, signal);
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) {
        this.log(
          `[BrowserReaper] ${signal} ${target.killId} failed: ${error}`,
        );
      }
    }
  }
}
