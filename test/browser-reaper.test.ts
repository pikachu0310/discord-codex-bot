import { assertEquals } from "std/assert/mod.ts";
import { join } from "std/path/mod.ts";
import {
  botOwnedTempDir,
  OrphanBrowserReaper,
  parsePsOutput,
  type ProcessEntry,
  puppeteerProfileDir,
  selectBrowserReapTargets,
  threadIdForCwd,
} from "../src/browser-reaper.ts";

const WORKTREES = "/work/worktrees";
const CHROMIUM = "/nix/store/abc-chromium/libexec/chromium/chromium";
const CRASHPAD = "/nix/store/abc-chromium/libexec/chromium/" +
  "chrome_crashpad_handler --monitor-self";
const profile = (pid: number) =>
  `/tmp/nix-shell.1/puppeteer_dev_chrome_profile-${pid}`;
const headless = (pid: number) =>
  `${CHROMIUM} --headless=new --remote-debugging-port=0 ` +
  `--user-data-dir=${profile(pid)} about:blank`;
const DAY = 86400;

function proc(
  pid: number,
  ppid: number,
  args: string,
  cwd: string | null,
  extra: Partial<ProcessEntry> = {},
): ProcessEntry {
  return { pid, ppid, pgid: pid, elapsedSec: 5 * DAY, args, cwd, ...extra };
}

// Modeled on the OCI processes found on 2026-12-02.
const table: ProcessEntry[] = [
  proc(1, 0, "/sbin/init", null),
  proc(100, 1, "bash -lc deno task start", "/home/ubuntu/github/bot"),
  proc(200, 100, "node /tmp/ft26/quick.mjs", `${WORKTREES}/live-node`),
  // Puppeteer's Node was killed; the browser group kept running.
  proc(300, 1, headless(300), `${WORKTREES}/1574874912701812848`),
  proc(301, 300, `${CHROMIUM} --type=gpu-process`, null, { pgid: 300 }),
  proc(310, 1, CRASHPAD, `${WORKTREES}/1574874912701812848`),
  // `/close` removed this worktree 60 days ago.
  proc(400, 1, headless(400), `${WORKTREES}/1555233356898115684 (deleted)`, {
    elapsedSec: 60 * DAY,
  }),
  // Still driven by its Node process.
  proc(500, 200, headless(500), `${WORKTREES}/live-node`),
  proc(510, 1, CRASHPAD, `${WORKTREES}/live-node`),
  // The thread's Codex turn is running.
  proc(600, 1, headless(600), `${WORKTREES}/running`),
  // Not started from a thread worktree.
  proc(610, 1, headless(610), "/home/ubuntu/github/fint-trade"),
  // Too young to judge.
  proc(620, 1, headless(620), `${WORKTREES}/young`, { elapsedSec: 30 }),
  // A browser with a window is not something puppeteer left behind.
  proc(630, 1, `${CHROMIUM} --no-sandbox`, `${WORKTREES}/headful`),
  // WSL adopts orphans with a per-session /init instead of PID 1.
  proc(650, 1, "/init", null),
  proc(700, 650, headless(700), `${WORKTREES}/wsl`),
  // Launched without its own process group.
  proc(801, 1, `/opt/chrome-headless-shell about:blank`, `${WORKTREES}/shell`, {
    pgid: 800,
  }),
];

const select = (processes = table) =>
  selectBrowserReapTargets(processes, {
    worktreesDir: WORKTREES,
    isThreadRunning: (threadId) => threadId === "running",
    minAgeSec: 60,
  }).map(({ process, threadId, killId }) => ({
    pid: process.pid,
    threadId,
    killId,
  }));

Deno.test("parsePsOutput: psの行をpid・親・グループ・経過秒・引数に分ける", () => {
  assertEquals(
    parsePsOutput(
      " 508713       1  508713 5184000 /nix/store/x/chromium --headless=new a b\n" +
        "garbage\n",
    ),
    [{
      pid: 508713,
      ppid: 1,
      pgid: 508713,
      elapsedSec: 5184000,
      args: "/nix/store/x/chromium --headless=new a b",
    }],
  );
});

Deno.test("threadIdForCwd: 作業コピー配下のcwdだけをスレッドに対応付ける", () => {
  assertEquals(threadIdForCwd(`${WORKTREES}/123`, WORKTREES), "123");
  assertEquals(threadIdForCwd(`${WORKTREES}/123/web/dist`, WORKTREES), "123");
  assertEquals(
    threadIdForCwd(`${WORKTREES}/123 (deleted)`, WORKTREES),
    "123",
  );
  assertEquals(threadIdForCwd(WORKTREES, WORKTREES), null);
  assertEquals(threadIdForCwd("/work/worktrees-old/1", WORKTREES), null);
  assertEquals(threadIdForCwd("/tmp", WORKTREES), null);
  assertEquals(threadIdForCwd(null, WORKTREES), null);
});

Deno.test("selectBrowserReapTargets: 親を失った終了済みスレッドのヘッドレスブラウザだけを選ぶ", () => {
  assertEquals(select(), [
    { pid: 300, threadId: "1574874912701812848", killId: -300 },
    { pid: 400, threadId: "1555233356898115684", killId: -400 },
    { pid: 700, threadId: "wsl", killId: -700 },
    { pid: 801, threadId: "shell", killId: 801 },
    // Its browser is stopped in the same sweep.
    { pid: 310, threadId: "1574874912701812848", killId: 310 },
  ]);
});

Deno.test("selectBrowserReapTargets: 同じスレッドで動くブラウザがある間はcrashpadを残す", () => {
  const targets = select().map((target) => target.pid);
  assertEquals(targets.includes(510), false);
  const withoutBrowser = table.filter((entry) => entry.pid !== 500);
  assertEquals(
    select(withoutBrowser).some((target) => target.pid === 510),
    true,
  );
});

Deno.test("puppeteerProfileDir: puppeteerが作った一時プロファイルだけを返す", () => {
  assertEquals(puppeteerProfileDir(table[3]), profile(300));
  assertEquals(
    puppeteerProfileDir(
      proc(1, 1, `${CHROMIUM} --user-data-dir=/home/u/.config/chromium`, null),
    ),
    null,
  );
  assertEquals(
    puppeteerProfileDir(
      proc(
        1,
        1,
        `${CHROMIUM} --user-data-dir=puppeteer_dev_chrome_profile-1`,
        null,
      ),
    ),
    null,
  );
});

Deno.test("OrphanBrowserReaper: SIGTERMで残ったものだけをSIGKILLし、引数にあるパスは消さない", async () => {
  const signals: [number, Deno.Signal][] = [];
  const removed: string[] = [];
  const logs: string[] = [];
  let listed = 0;
  const reaper = new OrphanBrowserReaper({
    worktreesDir: WORKTREES,
    isThreadRunning: () => false,
    listProcesses: () => {
      listed++;
      const rows = listed === 1
        ? table
        // 300 ignored SIGTERM; 400 exited; a new process reused pid 700.
        : table.filter((entry) => [1, 300, 301].includes(entry.pid))
          .concat(proc(700, 1, "sleep 1", null));
      return Promise.resolve(rows.map(({ cwd: _, ...entry }) => entry));
    },
    readCwd: (pid) =>
      Promise.resolve(table.find((entry) => entry.pid === pid)?.cwd ?? null),
    kill: (id, signal) => {
      signals.push([id, signal]);
    },
    removeDir: (path) => {
      removed.push(path);
      return path === profile(400)
        ? Promise.reject(new Deno.errors.NotFound())
        : Promise.resolve();
    },
    sleep: () => Promise.resolve(),
    log: (message) => logs.push(message),
  });

  const [first, second] = await Promise.all([reaper.sweep(), reaper.sweep()]);

  assertEquals(first, second);
  assertEquals(listed, 2);
  assertEquals(signals, [
    [-300, "SIGTERM"],
    [-400, "SIGTERM"],
    [-600, "SIGTERM"],
    [-700, "SIGTERM"],
    [801, "SIGTERM"],
    [310, "SIGTERM"],
    [-300, "SIGKILL"],
  ]);
  assertEquals(removed, []);
  // 6 SIGTERM, 1 SIGKILL.
  assertEquals(logs.length, 7);
});

Deno.test("OrphanBrowserReaper: 対象がなければ何も送らない", async () => {
  const signals: number[] = [];
  const reaper = new OrphanBrowserReaper({
    worktreesDir: WORKTREES,
    isThreadRunning: () => true,
    listProcesses: () => Promise.resolve(table.map((entry) => ({ ...entry }))),
    readCwd: (pid) =>
      Promise.resolve(table.find((entry) => entry.pid === pid)?.cwd ?? null),
    kill: (id) => {
      signals.push(id);
    },
    removeDir: () => Promise.reject(new Error("must not remove")),
    sleep: () => Promise.resolve(),
    log: () => {},
  });
  assertEquals(await reaper.sweep(), []);
  assertEquals(signals, []);
});

Deno.test("botOwnedTempDir: Botだけが使うTMPDIRだけを返す", () => {
  assertEquals(
    botOwnedTempDir("/tmp/nix-shell.5SNZ0A/"),
    "/tmp/nix-shell.5SNZ0A",
  );
  assertEquals(botOwnedTempDir("/tmp"), null);
  assertEquals(botOwnedTempDir("/tmp/"), null);
  assertEquals(botOwnedTempDir("/var/tmp"), null);
  assertEquals(botOwnedTempDir("relative/tmp"), null);
  assertEquals(botOwnedTempDir(""), null);
});

Deno.test("OrphanBrowserReaper: Botの一時ディレクトリにある古い未使用プロファイルだけを消す", async () => {
  const root = await Deno.makeTempDir({ prefix: "reaper_profiles_" });
  try {
    const old = new Date(Date.now() - 2 * 3600_000);
    const make = async (name: string, isOld: boolean) => {
      const dir = join(root, name);
      await Deno.mkdir(join(dir, "Default"), { recursive: true });
      if (isOld) await Deno.utime(dir, old, old);
      return dir;
    };
    await make("puppeteer_dev_chrome_profile-old", true);
    const inUse = await make("puppeteer_dev_chrome_profile-inuse", true);
    await make("puppeteer_dev_chrome_profile-new", false);
    await make("playwright_chromiumdev_profile-old", true);
    const file = join(root, "puppeteer_dev_chrome_profile-file");
    await Deno.writeTextFile(file, "");
    await Deno.utime(file, old, old);

    const logs: string[] = [];
    const options = {
      worktreesDir: WORKTREES,
      isThreadRunning: () => false,
      // A live browser outside the worktrees still uses this profile.
      listProcesses: () =>
        Promise.resolve([
          proc(
            900,
            1,
            `${CHROMIUM} --headless=new --user-data-dir=${inUse}`,
            null,
          ),
        ]),
      readCwd: () => Promise.resolve(null),
      kill: () => {
        throw new Error("must not signal");
      },
      sleep: () => Promise.resolve(),
      log: (message: string) => logs.push(message),
    };
    assertEquals(
      await new OrphanBrowserReaper({ ...options, profileRoot: root }).sweep(),
      [],
    );
    assertEquals(
      (await Array.fromAsync(Deno.readDir(root))).map((e) => e.name).sort(),
      [
        "playwright_chromiumdev_profile-old",
        "puppeteer_dev_chrome_profile-file",
        "puppeteer_dev_chrome_profile-inuse",
        "puppeteer_dev_chrome_profile-new",
      ],
    );
    assertEquals(logs.length, 1);

    // A TMPDIR that does not exist (yet) is not an error.
    await new OrphanBrowserReaper({
      ...options,
      profileRoot: join(root, "missing"),
    }).sweep();
    assertEquals(logs.length, 1);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("停止猶予中にスレッドが再開した場合は強制終了しない", async () => {
  let running = false;
  const signals: Deno.Signal[] = [];
  await new OrphanBrowserReaper({
    worktreesDir: WORKTREES,
    isThreadRunning: () => running,
    listProcesses: async () => [proc(200, 1, headless(200), null)],
    readCwd: async () => WORKTREES + "/thread",
    kill: (_id, signal) => signals.push(signal),
    sleep: async () => {
      running = true;
    },
    log: () => {},
  }).sweep();
  assertEquals(signals, ["SIGTERM"]);
});

Deno.test("親を確認できないブラウザを孤児とみなさず、強制終了前にも親を確認する", async () => {
  const cwd = WORKTREES + "/thread";
  assertEquals(select([proc(300, 210, headless(300), cwd)]), []);
  const signals: Deno.Signal[] = [];
  let first = true;
  await new OrphanBrowserReaper({
    worktreesDir: WORKTREES,
    isThreadRunning: () => false,
    listProcesses: async () =>
      first
        ? [proc(300, 1, headless(300), cwd)]
        : [proc(210, 1, "node", cwd), proc(300, 210, headless(300), cwd)],
    readCwd: async () => cwd,
    kill: (_id, signal) => signals.push(signal),
    sleep: async () => {
      first = false;
    },
    log: () => {},
  }).sweep();
  assertEquals(signals, ["SIGTERM"]);
});
