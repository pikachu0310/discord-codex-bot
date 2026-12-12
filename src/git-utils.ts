import { join } from "std/path/mod.ts";
import { err, ok, Result } from "neverthrow";
import { exec } from "./utils/exec.ts";
import { WorkspaceManager } from "./workspace/workspace.ts";

export type GitUtilsError =
  | { type: "INVALID_REPOSITORY_NAME"; message: string }
  | { type: "CLONE_FAILED"; error: string }
  | { type: "UPDATE_FAILED"; error: string }
  | { type: "WORKTREE_CREATE_FAILED"; error: string }
  | { type: "COMMAND_EXECUTION_FAILED"; command: string; error: string };

export interface GitRepository {
  org: string;
  repo: string;
  fullName: string;
  localPath: string;
}

export interface RepoSetupResult {
  path: string;
  wasUpdated: boolean;
}

export function parseRepository(
  repoSpec: string,
): Result<GitRepository, GitUtilsError> {
  const match = repoSpec.match(/^([a-zA-Z0-9_-]+)\/([a-zA-Z0-9_.-]+)$/);
  if (!match || match[2] === "." || match[2] === "..") {
    return err({
      type: "INVALID_REPOSITORY_NAME",
      message: "リポジトリ名は <org>/<repo> 形式で指定してください",
    });
  }

  const [, org, repo] = match;
  return ok({
    org,
    repo,
    fullName: `${org}/${repo}`,
    localPath: join(org, repo),
  });
}

export async function ensureRepository(
  repository: GitRepository,
  workspaceManager: WorkspaceManager,
): Promise<Result<RepoSetupResult, GitUtilsError>> {
  const fullPath = workspaceManager.getRepositoryPath(
    repository.org,
    repository.repo,
  );

  try {
    const orgDir = join(workspaceManager.getRepositoriesDir(), repository.org);
    await Deno.mkdir(orgDir, { recursive: true });
    if (!(await directoryExists(orgDir))) {
      throw new Error("Invalid owner directory");
    }
    if (await directoryExists(fullPath)) {
      if (!(await directoryExists(join(fullPath, ".git")))) {
        return err({ type: "UPDATE_FAILED", error: "Missing Git directory" });
      }
      const updateResult = await updateRepository(fullPath);
      if (updateResult.isErr()) return err(updateResult.error);
      return ok({ path: fullPath, wasUpdated: true });
    }
  } catch {
    return err({ type: "CLONE_FAILED", error: "Invalid repository directory" });
  }
  const cloneResult = await exec("git", [
    "clone",
    "--",
    "https://github.com/" + repository.fullName + ".git",
    fullPath,
  ]);
  if (cloneResult.isErr()) {
    return err({
      type: "CLONE_FAILED",
      error: cloneResult.error.error || cloneResult.error.message,
    });
  }

  return ok({ path: fullPath, wasUpdated: false });
}

async function updateRepository(
  repoPath: string,
): Promise<Result<void, GitUtilsError>> {
  const git = (...args: string[]) => exec("git", args, repoPath);
  const fetch = await git("fetch", "origin", "--prune");
  if (fetch.isErr()) {
    return err({ type: "UPDATE_FAILED", error: fetch.error.message });
  }
  const head = await git("symbolic-ref", "refs/remotes/origin/HEAD");
  const prefix = "refs/remotes/origin/";
  const ref = head.isOk() ? head.value.output.trim() : prefix + "main";
  const branch = ref.slice(prefix.length);
  if (
    !ref.startsWith(prefix) || branch.startsWith("-") ||
    (await git("check-ref-format", "--branch", branch)).isErr()
  ) {
    return err({ type: "UPDATE_FAILED", error: "Invalid origin HEAD" });
  }
  const checkout = await git("checkout", "-B", branch, ref, "--");
  if (checkout.isErr()) {
    return err({ type: "UPDATE_FAILED", error: checkout.error.message });
  }
  return ok(undefined);
}

export async function isWorktreeCopyExists(
  worktreePath: string,
): Promise<boolean> {
  return await directoryExists(worktreePath);
}

export function generateBranchName(workerName: string): string {
  const now = new Date();
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  const date = `${year}-${month}-${day}`;
  const hh = String(now.getHours()).padStart(2, "0");
  const mm = String(now.getMinutes()).padStart(2, "0");
  const ss = String(now.getSeconds()).padStart(2, "0");
  return `worker/${date}/worker-${hh}${mm}${ss}-${workerName}`;
}

async function runGit(
  cwd: string,
  args: string[],
): Promise<{ code: number; stdout: string; stderr: string }> {
  const result = await new Deno.Command("git", {
    args,
    cwd,
    stdout: "piped",
    stderr: "piped",
  }).output();
  const decoder = new TextDecoder();
  return {
    code: result.code,
    stdout: decoder.decode(result.stdout).trim(),
    stderr: decoder.decode(result.stderr).trim(),
  };
}

export async function renameInitialBranch(
  worktreePath: string,
  workerName: string,
  desiredBranch: string,
  collisionSuffix: string,
): Promise<Result<string | null, GitUtilsError>> {
  const current = await runGit(worktreePath, ["branch", "--show-current"]);
  if (current.code !== 0) {
    return err({
      type: "COMMAND_EXECUTION_FAILED",
      command: "git branch --show-current",
      error: current.stderr,
    });
  }
  if (
    !new RegExp(
      `^worker/\\d{4}-\\d{2}-\\d{2}/worker-\\d{6}-${workerName}$`,
    ).test(current.stdout)
  ) {
    return ok(null);
  }

  const valid = await runGit(worktreePath, [
    "check-ref-format",
    "--branch",
    desiredBranch,
  ]);
  if (valid.code !== 0) {
    return err({
      type: "COMMAND_EXECUTION_FAILED",
      command: "git check-ref-format --branch",
      error: valid.stderr,
    });
  }

  const exists = await runGit(worktreePath, [
    "show-ref",
    "--verify",
    "--quiet",
    `refs/heads/${desiredBranch}`,
  ]);
  const branchName = exists.code === 0
    ? `${desiredBranch}-${collisionSuffix.slice(0, 8)}`
    : desiredBranch;
  const renamed = await runGit(worktreePath, ["branch", "-m", branchName]);
  if (renamed.code !== 0) {
    return err({
      type: "COMMAND_EXECUTION_FAILED",
      command: "git branch -m",
      error: renamed.stderr,
    });
  }
  return ok(branchName);
}

export async function createWorktreeCopy(
  repositoryPath: string,
  workerName: string,
  worktreePath: string,
): Promise<Result<void, GitUtilsError>> {
  await Deno.mkdir(worktreePath, { recursive: true });
  const copy = await exec("rsync", [
    "-a",
    "--",
    repositoryPath + "/",
    worktreePath + "/",
  ]);
  if (copy.isErr()) {
    return err({ type: "WORKTREE_CREATE_FAILED", error: copy.error.message });
  }
  if (!(await directoryExists(join(worktreePath, ".git")))) {
    return err({
      type: "WORKTREE_CREATE_FAILED",
      error: "Missing Git directory",
    });
  }
  const branch = await exec("git", [
    "checkout",
    "-b",
    generateBranchName(workerName),
  ], worktreePath);
  if (branch.isErr()) {
    return err({ type: "WORKTREE_CREATE_FAILED", error: branch.error.message });
  }
  return ok(undefined);
}

async function directoryExists(path: string): Promise<boolean> {
  try {
    const stat = await Deno.lstat(path);
    if (!stat.isDirectory) throw new Error("Expected a directory");
    return true;
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return false;
    throw error;
  }
}
