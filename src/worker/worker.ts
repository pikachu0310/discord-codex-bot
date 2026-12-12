import {
  DEFAULT_MODEL_PRESET,
  isModelPreset,
  type ModelPresetId,
} from "../model-presets.ts";
import { err, ok, Result } from "neverthrow";
import {
  formatPromptWithAttachments,
  getCodexImagePaths,
  type SavedAttachment,
} from "../attachments.ts";
import { GitRepository } from "../git-utils.ts";
import { MESSAGES } from "../constants.ts";
import { splitIntoDiscordChunks } from "../utils/discord-message.ts";
import { WorkerState, WorkspaceManager } from "../workspace/workspace.ts";
import {
  type CodexCommandExecutor,
  type CodexExecutionOptions,
  DefaultCodexCommandExecutor,
} from "./codex-executor.ts";
import {
  CodexStreamProcessor,
  extractRateLimitTimestamp,
} from "./codex-stream-processor.ts";
import { MessageFormatter } from "./message-formatter.ts";
import { SessionLogger } from "./session-logger.ts";
import { WorkerConfiguration } from "./worker-configuration.ts";
import type {
  ExecutionStage,
  IWorker,
  PendingQuestion,
  ProgressCallback,
  QuestionAnswer,
  WorkerError,
} from "./types.ts";

export class Worker implements IWorker {
  private readonly configuration: WorkerConfiguration;
  private readonly sessionLogger: SessionLogger;
  private readonly streamProcessor: CodexStreamProcessor;
  private readonly formatter = new MessageFormatter();

  private codexExecutor: CodexCommandExecutor;
  private codexProcess: Deno.ChildProcess | null = null;
  private abortController: AbortController | null = null;
  private isExecuting = false;
  private closed = false;
  private stateWrite = Promise.resolve();
  private activeExecution: Promise<Result<string, WorkerError>> | null = null;
  private executionReady: Promise<void> = Promise.resolve();

  constructor(
    private state: WorkerState,
    private readonly workspaceManager: WorkspaceManager,
    codexExecutor?: CodexCommandExecutor,
    appendSystemPrompt?: string,
  ) {
    this.configuration = new WorkerConfiguration(appendSystemPrompt);
    this.codexExecutor = codexExecutor ??
      new DefaultCodexCommandExecutor();
    this.sessionLogger = new SessionLogger(workspaceManager);
    this.streamProcessor = new CodexStreamProcessor();
  }

  async processMessage(
    message: string,
    attachments: readonly SavedAttachment[] = [],
    onProgress: ProgressCallback = async () => {},
    onReaction?: (emoji: string) => Promise<void>,
    questionAnswer?: QuestionAnswer,
  ): Promise<Result<string, WorkerError>> {
    if (this.closed) {
      return err({
        type: "CODEX_EXECUTION_FAILED",
        error: "スレッドは終了しています。",
      });
    }
    const active = this.activeExecution;
    if (active) {
      const signal = this.abortController?.signal;
      await this.executionReady;
      if (this.closed || signal?.aborted) {
        return ok("⛔ Codex実行を中断しました。");
      }
      try {
        const answering = !!this.getPendingQuestion();
        const accepted = await this.codexExecutor.sendInput(
          this.buildExecutionOptions(
            message,
            attachments,
            false,
            questionAnswer,
          ),
        );
        if (accepted) {
          await onReaction?.(answering ? "✅" : "📨").catch(() => {});
          return ok(
            answering
              ? "✅ 回答を受け付けました。作業を続けます。"
              : "📨 実行中のCodexにメッセージを届けました。",
          );
        }
      } catch (error) {
        return err({
          type: "CODEX_EXECUTION_FAILED",
          error:
            "追加入力を送信できませんでした。質問と回答を確認してください。",
        });
      }
      // The active turn completed while the input was being prepared.
      await active;
      if (this.closed || signal?.aborted) {
        return ok("⛔ Codex実行を中断しました。");
      }
      return await this.processMessage(
        message,
        attachments,
        onProgress,
        onReaction,
        questionAnswer,
      );
    }

    let ready!: () => void;
    this.executionReady = new Promise((resolve) => ready = resolve);
    const execution = this.executeMessage(
      message,
      attachments,
      onProgress,
      onReaction,
      ready,
      questionAnswer,
    );
    this.activeExecution = execution;
    try {
      return await execution;
    } finally {
      ready();
      this.activeExecution = null;
    }
  }

  private async executeMessage(
    message: string,
    attachments: readonly SavedAttachment[],
    onProgress: ProgressCallback,
    onReaction: ((emoji: string) => Promise<void>) | undefined,
    ready: () => void,
    questionAnswer?: QuestionAnswer,
  ): Promise<Result<string, WorkerError>> {
    if (!this.state.repository || !this.state.worktreePath) {
      return err({ type: "REPOSITORY_NOT_SET" });
    }

    const options = this.buildExecutionOptions(
      message,
      attachments,
      true,
      questionAnswer,
    );
    this.isExecuting = true;
    this.abortController = new AbortController();
    this.codexProcess = null;

    let newSessionId: string | null = null;
    let receivedBytes = 0;
    let finalResult = "";
    let pendingBuffer = "";
    let progressTail = Promise.resolve();
    let rateLimitTimestamp: number | undefined;
    let sessionSave: Promise<Result<void, WorkerError>> = Promise.resolve(
      ok(undefined),
    );
    const decoder = new TextDecoder();

    const onData = (chunk: Uint8Array) => {
      const text = decoder.decode(chunk, { stream: true });
      receivedBytes += chunk.byteLength;
      pendingBuffer += text;
      const lines = pendingBuffer.split("\n");
      pendingBuffer = lines.pop() ?? "";

      for (const line of lines) {
        const parsed = this.streamProcessor.parseLine(line);

        if (parsed.rateLimitTimestamp !== undefined) {
          rateLimitTimestamp = parsed.rateLimitTimestamp;
        }

        if (parsed.sessionId) {
          newSessionId = parsed.sessionId;
          this.state.sessionId = parsed.sessionId;
          sessionSave = this.save();
        }

        if (parsed.finalText) {
          finalResult = parsed.finalText;
        }

        if (parsed.text && parsed.questions?.length) {
          progressTail = progressTail.then(() =>
            this.reportProgress(onProgress, parsed.text!, parsed.questions)
          );
        } else if (parsed.text) {
          const formatted = this.formatter.formatResponse(parsed.text);
          for (const chunkText of splitIntoDiscordChunks(formatted)) {
            if (!chunkText.trim()) continue;
            progressTail = progressTail.then(() =>
              this.reportProgress(onProgress, chunkText)
            );
          }
        }
      }
    };

    try {
      if (onReaction) await onReaction("⚙️").catch(() => {});
      await this.reportProgress(onProgress, "🤖 Codexが処理を開始しました...");
      if (this.abortController.signal.aborted) {
        return ok("⛔ Codex実行を中断しました。");
      }
      const execution = this.codexExecutor.executeStreaming(
        options,
        onData,
        this.abortController.signal,
        (process) => {
          this.codexProcess = process;
        },
      );

      ready();
      const execResult = await execution;

      if (pendingBuffer.trim()) {
        const parsed = this.streamProcessor.parseLine(pendingBuffer.trim());
        if (parsed.finalText) {
          finalResult = parsed.finalText;
        } else if (parsed.text && !finalResult) {
          finalResult = parsed.text;
        }
        if (parsed.sessionId) {
          newSessionId = parsed.sessionId;
        }
        if (parsed.rateLimitTimestamp !== undefined) {
          rateLimitTimestamp = parsed.rateLimitTimestamp;
        }
      }

      if (execResult.isErr() || execResult.value.code !== 0) {
        const failure = execResult.isErr() ? execResult.error : null;
        const reason = failure
          ? (failure.type === "COMMAND_EXECUTION_FAILED"
            ? failure.stderr
            : failure.type === "STREAM_PROCESSING_ERROR"
            ? failure.error
            : "")
          : "";
        const code = execResult.isOk()
          ? execResult.value.code
          : failure?.type === "COMMAND_EXECUTION_FAILED"
          ? failure.code
          : undefined;
        const stage = failure?.type === "STREAM_PROCESSING_ERROR"
          ? failure.stage
          : undefined;
        const stderr = execResult.isOk()
          ? new TextDecoder().decode(execResult.value.stderr)
          : "";
        const retryAt = rateLimitTimestamp ??
          extractRateLimitTimestamp(reason + "\n" + stderr);
        if (failure?.type === "RATE_LIMIT" || retryAt !== undefined) {
          await this.logTurn(receivedBytes, "rate_limited", code, stage);
          return err({
            type: "RATE_LIMIT",
            timestamp: retryAt,
            retryAt,
            message: MESSAGES.RATE_LIMIT,
          });
        }
        await this.logTurn(receivedBytes, "failed", code, stage);
        return err({
          type: "CODEX_EXECUTION_FAILED",
          error: code === undefined
            ? "Codex実行失敗"
            : "Codex実行失敗 (終了コード: " + code + ")",
        });
      }

      if (newSessionId && newSessionId !== this.state.sessionId) {
        this.state.sessionId = newSessionId;
      }

      await this.logTurn(
        receivedBytes,
        this.abortController.signal.aborted || execResult.value.interrupted
          ? "interrupted"
          : "completed",
      );
      if (this.closed) return ok("⛔ Codex実行を中断しました。");
      const saved = await this.save();
      if (saved.isErr()) return err(saved.error);

      return ok(
        this.formatter.formatResponse(
          finalResult.trim() || MESSAGES.NO_FINAL_RESPONSE,
        ),
      );
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") {
        return ok("⛔ Codex実行を中断しました。");
      }
      await this.logTurn(receivedBytes, "failed");
      return err({ type: "CODEX_EXECUTION_FAILED", error: "Codex実行失敗" });
    } finally {
      this.isExecuting = false;
      this.abortController = null;
      this.codexProcess = null;
      ready();
      await sessionSave;
      await progressTail;
    }
  }

  private async reportProgress(
    onProgress: ProgressCallback,
    content: string,
    questions?: readonly PendingQuestion[],
  ): Promise<void> {
    try {
      await onProgress(content, questions);
    } catch (error) {
      console.error("[Worker] progress callback failed");
    }
  }

  private buildExecutionOptions(
    prompt: string,
    attachments: readonly SavedAttachment[] = [],
    includeModeInstructions = true,
    questionAnswer?: QuestionAnswer,
  ): CodexExecutionOptions {
    const promptWithAttachments = formatPromptWithAttachments(
      prompt,
      attachments,
    );
    return {
      ...this.configuration.buildExecutionOptions(
        includeModeInstructions && this.isPlanMode()
          ? [
            "You are in plan mode.",
            "Return an implementation plan before coding.",
            "If coding is needed, include clear ordered steps.",
            "",
            promptWithAttachments,
          ].join("\n")
          : promptWithAttachments,
        this.state.worktreePath!,
        this.state.sessionId,
        getCodexImagePaths(attachments),
      ),
      modelPreset: this.getModelPreset(),
      ...(questionAnswer ? { questionAnswer } : {}),
    };
  }

  private async logTurn(
    receivedBytes: number,
    status: "failed" | "completed" | "interrupted" | "rate_limited",
    exitCode?: number,
    stage?: ExecutionStage,
  ) {
    const result = await this.sessionLogger.saveRawJsonlOutput(
      this.state.repository?.fullName,
      this.state.sessionId ?? "thread-" + this.state.threadId,
      JSON.stringify({ status, receivedBytes, exitCode, stage }) + "\n",
    );
    if (result.isErr()) {
      console.error("[SessionLogger] failed to save turn metadata");
    }
  }

  isRunning(): boolean {
    return this.activeExecution !== null;
  }

  getPendingQuestion(): string | null {
    return this.codexExecutor.getPendingQuestion?.() ?? null;
  }

  getPendingQuestions(): readonly PendingQuestion[] {
    return this.codexExecutor.getPendingQuestions?.() ?? [];
  }

  getName(): string {
    return this.state.workerName;
  }

  getRepository(): GitRepository | null {
    if (!this.state.repository) return null;
    return {
      ...this.state.repository,
      localPath: this.state.repositoryLocalPath ??
        this.state.repository.fullName,
    };
  }

  async setRepository(
    repository: GitRepository,
    localPath: string,
  ): Promise<Result<void, WorkerError>> {
    this.state.repository = {
      fullName: repository.fullName,
      org: repository.org,
      repo: repository.repo,
    };
    this.state.repositoryLocalPath = localPath;

    try {
      this.state.worktreePath = await this.workspaceManager.ensureWorktree(
        this.state.threadId,
        localPath,
      );
    } catch (error) {
      return err({
        type: "WORKSPACE_ERROR",
        operation: "ensureWorktree",
        error: (error as Error).message,
      });
    }

    await this.workspaceManager.updateThread(this.state.threadId, (info) => {
      info.repositoryFullName = repository.fullName;
      info.repositoryLocalPath = localPath;
      info.worktreePath = this.state.worktreePath ?? null;
    });
    this.state.sessionId = null;
    return await this.save();
  }

  getModelPreset(): ModelPresetId {
    return isModelPreset(this.state.modelPreset)
      ? this.state.modelPreset
      : DEFAULT_MODEL_PRESET;
  }

  setModelPreset(preset: ModelPresetId): Promise<Result<void, WorkerError>> {
    return this.save(preset);
  }

  save(preset?: ModelPresetId): Promise<Result<void, WorkerError>> {
    if (this.closed) {
      return Promise.resolve(
        err({
          type: "WORKSPACE_ERROR",
          operation: "saveWorkerState",
          error: "Worker closed",
        }),
      );
    }
    const result = this.stateWrite.then(() => this.persist(preset));
    this.stateWrite = result.then(() => {});
    return result;
  }

  private async persist(
    preset?: ModelPresetId,
  ): Promise<Result<void, WorkerError>> {
    try {
      const snapshot = {
        ...this.state,
        modelPreset: preset ?? this.getModelPreset(),
      };
      await this.workspaceManager.saveWorkerState(snapshot);
      this.state.modelPreset = snapshot.modelPreset;
      this.state.lastActiveAt = snapshot.lastActiveAt;
      return ok(undefined);
    } catch (error) {
      return err({
        type: "WORKSPACE_ERROR",
        operation: "saveWorkerState",
        error: (error as Error).message,
      });
    }
  }

  async shutdown(): Promise<void> {
    this.closed = true;
    this.abortController?.abort();
    await this.activeExecution;
    await this.stateWrite;
  }

  async stopExecution(
    onProgress?: (content: string) => Promise<void>,
  ): Promise<boolean> {
    if (!this.isExecuting || !this.abortController) {
      return false;
    }

    this.abortController.abort();
    const process = this.codexProcess;
    // The executor owns interrupt, graceful termination and forced cleanup.
    if (process) await this.activeExecution;

    if (onProgress) {
      await onProgress("⛔ Codex実行を中断しました。");
    }
    return true;
  }

  isPlanMode(): boolean {
    return this.state.isPlanMode ?? false;
  }

  setPlanMode(planMode: boolean): void {
    this.state.isPlanMode = planMode;
  }

  static async fromState(
    workerState: WorkerState,
    workspaceManager: WorkspaceManager,
    appendSystemPrompt?: string,
  ): Promise<Worker> {
    return new Worker(
      workerState,
      workspaceManager,
      undefined,
      appendSystemPrompt,
    );
  }
}
