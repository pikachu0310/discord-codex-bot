import { SerialQueue } from "../utils/serial.ts";
import type { ModelPresetId } from "../model-presets.ts";
import { ensureDir } from "std/fs/mod.ts";
import { dirname, join, resolve } from "std/path/mod.ts";
import {
  type AttachmentDownloadInput,
  isCodexImageAttachment,
  sanitizeAttachmentFileName,
  type SavedAttachment,
} from "../attachments.ts";
import { createWorktreeCopy, isWorktreeCopyExists } from "../git-utils.ts";

export interface ThreadInfo {
  threadId: string;
  repositoryFullName: string | null;
  repositoryLocalPath: string | null;
  worktreePath: string | null;
  firstUserMessageReceivedAt?: string | null;
  autoRenamedByFirstMessage?: boolean;
  createdAt: string;
  lastActiveAt: string;
  status: "active" | "inactive" | "archived";
}

export interface AuditEntry {
  timestamp: string;
  threadId: string;
  action: string;
  details: Record<string, unknown>;
}

export interface AdminState {
  activeThreadIds: string[];
  lastUpdated: string;
}

export interface WorkerState {
  workerName: string;
  threadId: string;
  repository?: {
    fullName: string;
    org: string;
    repo: string;
  };
  repositoryLocalPath?: string;
  worktreePath?: string | null;
  sessionId?: string | null;
  status: "active" | "inactive" | "archived";
  createdAt: string;
  lastActiveAt: string;
  isPlanMode?: boolean;
  modelPreset?: ModelPresetId;
}

interface WorkspaceConfig {
  baseDir: string;
  repositoriesDir: string;
  worktreesDir: string;
  threadsDir: string;
  workersDir: string;
  adminDir: string;
  sessionsDir: string;
  auditDir: string;
  attachmentsDir: string;
  tempDir: string;
}

function safeId(value: string) {
  if (!/^[a-zA-Z0-9_-]+$/.test(value)) throw new Error("Invalid workspace ID");
  return value;
}

async function ensureDirectory(dir: string) {
  await ensureDir(dir);
  if (!(await Deno.lstat(dir)).isDirectory) {
    throw new Error("Expected a directory");
  }
}

async function writeJson(path: string, value: unknown) {
  const tmp = await Deno.makeTempFile({ dir: dirname(path), suffix: ".tmp" });
  try {
    await Deno.writeTextFile(tmp, JSON.stringify(value, null, 2));
    await Deno.rename(tmp, path);
  } catch (error) {
    await Deno.remove(tmp).catch(() => {});
    throw error;
  }
}

export class WorkspaceManager {
  private readonly config: WorkspaceConfig;
  private readonly writes = new SerialQueue();

  async updateThread(
    threadId: string,
    change: (info: ThreadInfo) => void,
  ): Promise<void> {
    await this.writes.run("thread:" + threadId, async () => {
      const info = await this.loadThreadInfo(threadId);
      if (!info || info.status === "archived") return;
      change(info);
      await this.saveThreadInfo(info);
    });
  }

  async claimFirstMessage(threadId: string): Promise<boolean> {
    let claimed = false;
    await this.updateThread(threadId, (info) => {
      if (info.firstUserMessageReceivedAt) return;
      info.firstUserMessageReceivedAt = new Date().toISOString();
      info.autoRenamedByFirstMessage = false;
      claimed = true;
    });
    return claimed;
  }

  constructor(baseDir: string) {
    const resolvedBaseDir = resolve(baseDir);
    this.config = {
      baseDir: resolvedBaseDir,
      repositoriesDir: join(resolvedBaseDir, "repositories"),
      worktreesDir: join(resolvedBaseDir, "worktrees"),
      threadsDir: join(resolvedBaseDir, "threads"),
      workersDir: join(resolvedBaseDir, "workers"),
      adminDir: join(resolvedBaseDir, "admin"),
      sessionsDir: join(resolvedBaseDir, "sessions"),
      auditDir: join(resolvedBaseDir, "audit"),
      attachmentsDir: join(resolvedBaseDir, "attachments"),
      tempDir: join(resolvedBaseDir, "temp"),
    };
  }

  async initialize(): Promise<void> {
    await ensureDirectory(this.config.repositoriesDir);
    await ensureDirectory(this.config.worktreesDir);
    await ensureDirectory(this.config.threadsDir);
    await ensureDirectory(this.config.workersDir);
    await ensureDirectory(this.config.adminDir);
    await ensureDirectory(this.config.sessionsDir);
    await ensureDirectory(this.config.auditDir);
    await ensureDirectory(this.config.attachmentsDir);
    await ensureDirectory(this.config.tempDir);
  }

  getBaseDir(): string {
    return this.config.baseDir;
  }

  getRepositoriesDir(): string {
    return this.config.repositoriesDir;
  }

  getRepositoryPath(org: string, repo: string): string {
    if (
      !/^[a-zA-Z0-9_-]+$/.test(org) || !/^[a-zA-Z0-9_.-]+$/.test(repo) ||
      repo === "." || repo === ".."
    ) throw new Error("Invalid repository");
    return join(this.config.repositoriesDir, org, repo);
  }

  getWorktreesDir(): string {
    return this.config.worktreesDir;
  }

  getWorktreePath(threadId: string): string {
    return join(this.config.worktreesDir, safeId(threadId));
  }

  getAttachmentsDir(): string {
    return this.config.attachmentsDir;
  }

  getTempDir(): string {
    return this.config.tempDir;
  }

  async createTempFile(options: {
    prefix?: string;
    suffix?: string;
  } = {}): Promise<string> {
    await ensureDirectory(this.config.tempDir);
    return await Deno.makeTempFile({
      dir: this.config.tempDir,
      prefix: options.prefix,
      suffix: options.suffix,
    });
  }

  getMessageAttachmentsDir(threadId: string, messageId: string): string {
    return join(
      this.config.attachmentsDir,
      safeId(threadId),
      safeId(messageId),
    );
  }

  async saveMessageAttachments(
    threadId: string,
    messageId: string,
    attachments: readonly AttachmentDownloadInput[],
  ): Promise<SavedAttachment[]> {
    if (attachments.length === 0) {
      return [];
    }

    const dir = this.getMessageAttachmentsDir(threadId, messageId);
    await ensureDirectory(this.config.attachmentsDir);
    await ensureDirectory(dirname(dir));
    await ensureDirectory(dir);

    const savedAttachments: SavedAttachment[] = [];
    for (let index = 0; index < attachments.length; index++) {
      const attachment = attachments[index];
      const originalName = attachment.name ?? `attachment-${index + 1}`;
      const safeName = sanitizeAttachmentFileName(originalName);
      const attachmentId = safeId(attachment.id);
      const savedName = `${
        String(index + 1).padStart(3, "0")
      }_${attachmentId}_${safeName}`;
      const path = join(dir, savedName);

      const url = new URL(attachment.url);
      if (
        !["https://cdn.discordapp.com", "https://media.discordapp.net"]
          .includes(url.origin) ||
        url.username || url.password ||
        !url.pathname.startsWith("/attachments/")
      ) {
        throw new Error("Invalid Discord attachment URL");
      }
      const temporaryPath = await Deno.makeTempFile({
        dir,
        prefix: ".attachment-",
        suffix: ".tmp",
      });
      let response: Response | undefined;
      try {
        response = await fetch(url, {
          redirect: "error",
          signal: AbortSignal.timeout(60000),
        });
        if (!response.ok || !response.body) {
          throw new Error(
            "Attachment download failed (" + response.status + ")",
          );
        }
        await Deno.writeFile(temporaryPath, response.body);
        await Deno.rename(temporaryPath, path);
      } catch (error) {
        await response?.body?.cancel().catch(() => {});
        try {
          await Deno.remove(temporaryPath);
        } catch (cleanupError) {
          if (!(cleanupError instanceof Deno.errors.NotFound)) {
            throw new AggregateError(
              [error, cleanupError],
              "Attachment download and temporary file cleanup failed",
            );
          }
        }
        throw error;
      }

      savedAttachments.push({
        id: attachment.id,
        originalName,
        savedName,
        path,
        contentType: attachment.contentType,
        size: attachment.size,
        url: url.origin + url.pathname,
        isImage: isCodexImageAttachment(originalName, attachment.contentType),
      });
    }

    await writeJson(join(dir, "attachments.json"), savedAttachments);
    return savedAttachments;
  }

  async ensureWorktree(
    threadId: string,
    repositoryPath: string,
  ): Promise<string> {
    const worktreePath = this.getWorktreePath(threadId);
    if (await isWorktreeCopyExists(worktreePath)) {
      return worktreePath;
    }
    const workerState = await this.loadWorkerState(threadId);
    const workerName = workerState?.workerName ?? threadId;
    const temp = await Deno.makeTempDir({
      dir: this.config.worktreesDir,
      prefix: ".copy-",
    });
    try {
      const result = await createWorktreeCopy(repositoryPath, workerName, temp);
      if (result.isErr()) throw new Error(result.error.type);
      await Deno.rename(temp, worktreePath);
      return worktreePath;
    } catch (error) {
      await Deno.remove(temp, { recursive: true }).catch(() => {});
      throw error;
    }
  }

  async removeWorktree(threadId: string): Promise<void> {
    try {
      await Deno.remove(this.getWorktreePath(threadId), { recursive: true });
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) {
        throw error;
      }
    }
  }

  async saveThreadInfo(threadInfo: ThreadInfo): Promise<void> {
    await writeJson(
      join(this.config.threadsDir, safeId(threadInfo.threadId) + ".json"),
      threadInfo,
    );
  }

  async loadThreadInfo(threadId: string): Promise<ThreadInfo | null> {
    try {
      const raw = await Deno.readTextFile(
        join(this.config.threadsDir, `${safeId(threadId)}.json`),
      );
      const parsed = JSON.parse(raw) as ThreadInfo;
      if (parsed.firstUserMessageReceivedAt === undefined) {
        parsed.firstUserMessageReceivedAt = null;
      }
      if (parsed.autoRenamedByFirstMessage === undefined) {
        parsed.autoRenamedByFirstMessage = false;
      }
      return parsed;
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) {
        return null;
      }
      throw error;
    }
  }

  async updateThreadLastActive(threadId: string): Promise<void> {
    await this.updateThread(threadId, (info) => {
      info.lastActiveAt = new Date().toISOString();
    });
  }

  async getAllThreadInfos(): Promise<ThreadInfo[]> {
    const infos: ThreadInfo[] = [];
    for await (const entry of Deno.readDir(this.config.threadsDir)) {
      if (!entry.isFile || !entry.name.endsWith(".json")) continue;
      const threadId = entry.name.replace(/\.json$/, "");
      const info = await this.loadThreadInfo(threadId);
      if (info) infos.push(info);
    }
    return infos.sort((a, b) => b.lastActiveAt.localeCompare(a.lastActiveAt));
  }

  async saveWorkerState(workerState: WorkerState): Promise<void> {
    workerState.lastActiveAt = new Date().toISOString();
    await writeJson(
      join(this.config.workersDir, safeId(workerState.threadId) + ".json"),
      workerState,
    );
  }

  async loadWorkerState(threadId: string): Promise<WorkerState | null> {
    try {
      const raw = await Deno.readTextFile(
        join(this.config.workersDir, `${safeId(threadId)}.json`),
      );
      const parsed = JSON.parse(raw) as WorkerState;
      if (!parsed.status) parsed.status = "active";
      return parsed;
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) {
        return null;
      }
      throw error;
    }
  }

  async getAllWorkerStates(): Promise<WorkerState[]> {
    const states: WorkerState[] = [];
    for await (const entry of Deno.readDir(this.config.workersDir)) {
      if (!entry.isFile || !entry.name.endsWith(".json")) continue;
      const threadId = entry.name.replace(/\.json$/, "");
      const state = await this.loadWorkerState(threadId);
      if (state) states.push(state);
    }
    return states.sort((a, b) => b.lastActiveAt.localeCompare(a.lastActiveAt));
  }

  async loadAdminState(): Promise<AdminState | null> {
    try {
      const raw = await Deno.readTextFile(
        join(this.config.adminDir, "active_threads.json"),
      );
      return JSON.parse(raw) as AdminState;
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) {
        return null;
      }
      throw error;
    }
  }

  async saveAdminState(adminState: AdminState): Promise<void> {
    adminState.lastUpdated = new Date().toISOString();
    const snapshot = structuredClone(adminState);
    await this.writes.run("admin", () => this.writeAdminState(snapshot));
  }

  // All access that changes membership uses the same queue as full snapshots.
  // Never re-enter the queue while holding it.
  private writeAdminState(state: AdminState) {
    return writeJson(join(this.config.adminDir, "active_threads.json"), state);
  }

  async addActiveThread(threadId: string): Promise<void> {
    await this.writes.run("admin", async () => {
      const admin = await this.loadAdminState() ??
        { activeThreadIds: [] as string[], lastUpdated: "" };
      if (!admin.activeThreadIds.includes(threadId)) {
        admin.activeThreadIds.push(threadId);
      }
      admin.lastUpdated = new Date().toISOString();
      await this.writeAdminState(admin);
    });
  }

  async removeActiveThread(threadId: string): Promise<void> {
    await this.writes.run("admin", async () => {
      const admin = await this.loadAdminState();
      if (!admin) return;
      admin.activeThreadIds = admin.activeThreadIds.filter((id) =>
        id !== threadId
      );
      admin.lastUpdated = new Date().toISOString();
      await this.writeAdminState(admin);
    });
  }

  async appendAuditLog(auditEntry: AuditEntry): Promise<void> {
    const date = auditEntry.timestamp.slice(0, 10);
    const dir = join(this.config.auditDir, date);
    await ensureDir(dir);
    await Deno.writeTextFile(
      join(dir, "activity.jsonl"),
      `${JSON.stringify(auditEntry)}\n`,
      { append: true },
    );
  }

  async saveRawSessionJsonl(
    repositoryFullName: string,
    sessionId: string,
    rawJsonlContent: string,
  ): Promise<string> {
    const [org, repo] = repositoryFullName.split("/");
    this.getRepositoryPath(org, repo);
    safeId(sessionId);
    const dir = join(this.config.sessionsDir, org, repo);
    await ensureDirectory(dirname(dir));
    await ensureDirectory(dir);
    const ts = new Date().toISOString().replace(/[:.]/g, "-");
    const path = join(dir, `${ts}_${crypto.randomUUID()}_${sessionId}.jsonl`);
    await Deno.writeTextFile(path, rawJsonlContent, {
      mode: 0o600,
      createNew: true,
    });
    return path;
  }

  async getLocalRepositories(): Promise<string[]> {
    const repositories: string[] = [];
    try {
      for await (const orgEntry of Deno.readDir(this.config.repositoriesDir)) {
        if (!orgEntry.isDirectory) continue;
        const orgPath = join(this.config.repositoriesDir, orgEntry.name);
        for await (const repoEntry of Deno.readDir(orgPath)) {
          if (repoEntry.isDirectory) {
            repositories.push(`${orgEntry.name}/${repoEntry.name}`);
          }
        }
      }
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) {
        throw error;
      }
    }
    return repositories.sort();
  }
}
