import { signalCodex, spawnCodex } from "../utils/codex-process.ts";
import {
  DEFAULT_MODEL_PRESET,
  MODEL_PRESETS,
  type ModelPresetId,
} from "../model-presets.ts";
import { err, ok, Result } from "neverthrow";
import { TextLineStream } from "std/streams/text_line_stream.ts";
import { CODEX, PROCESS } from "../constants.ts";
import type {
  CodexExecutorError,
  ExecutionStage,
  PendingQuestion,
  QuestionAnswer,
} from "./types.ts";

export interface CodexExecutionOptions {
  prompt: string;
  cwd: string;
  modelPreset?: ModelPresetId;
  sessionId?: string | null;
  imagePaths?: readonly string[];
  developerInstructions?: string;
  questionAnswer?: QuestionAnswer;
}

type ExecutionResult = Result<
  { code: number; stderr: Uint8Array; interrupted?: boolean },
  CodexExecutorError
>;

export interface CodexCommandExecutor {
  executeStreaming(
    options: CodexExecutionOptions,
    onData: (data: Uint8Array) => void,
    abortSignal?: AbortSignal,
    onProcessStart?: (childProcess: Deno.ChildProcess) => void,
  ): Promise<ExecutionResult>;
  // false means the turn ended before this input could be accepted.
  sendInput(options: CodexExecutionOptions): Promise<boolean>;
  getPendingQuestion?(): string | null;
  getPendingQuestions?(): readonly PendingQuestion[];
}

type Packet = Record<string, unknown>;
type RequestId = string | number;
interface Question {
  id: string;
  header: string;
  question: string;
  isSecret?: boolean;
  options?: { label: string; description: string }[] | null;
}
interface InputRequest {
  id: RequestId;
  key: string;
  questions: Question[];
  answers: Record<string, { answers: string[] }>;
  index: number;
}

function failure(
  error: unknown,
  stage: ExecutionStage = "stream",
): ExecutionResult {
  return err({
    type: "STREAM_PROCESSING_ERROR",
    stage,
    error: error instanceof Error ? error.message : String(error),
  });
}

/** JSONL RPC over one app-server process for the lifetime of a turn. */
export class AppServerConnection {
  private nextId = 0;
  private readonly pending = new Map<number, {
    resolve: (value: Packet) => void;
    reject: (error: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }>();
  private readonly writer: WritableStreamDefaultWriter<Uint8Array>;
  private readonly readerTask: Promise<void>;
  private readonly stderrTask: Promise<void>;
  private readonly encoder = new TextEncoder();
  private closed = false;
  private exitTimer?: ReturnType<typeof setTimeout>;
  private readonly streamsAbort = new AbortController();

  constructor(
    readonly process: Deno.ChildProcess,
    private readonly onPacket: (packet: Packet) => void,
    private readonly onClose: (error: Error) => void,
    private readonly requestTimeoutMs = 30_000,
  ) {
    this.writer = process.stdin.getWriter();
    this.stderrTask = process.stderr.pipeTo(
      new WritableStream({ write() {} }),
      { signal: this.streamsAbort.signal },
    ).catch(() => {});
    this.readerTask = this.read();
    // A descendant can hold stdout open after the app-server has exited.
    // Allow buffered notifications to drain, then break the read loop.
    void process.status.then(() => {
      if (!this.closed) {
        this.exitTimer = setTimeout(() => this.streamsAbort.abort(), 500);
      }
    });
  }

  async write(packet: Packet): Promise<void> {
    if (this.closed) throw new Error("Codex接続は終了しています。");
    await this.writer.write(this.encoder.encode(JSON.stringify(packet) + "\n"));
  }

  async request(method: string, params: Packet): Promise<Packet> {
    const id = ++this.nextId;
    const response = new Promise<Packet>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Codex RPC timed out: ${method}`));
      }, this.requestTimeoutMs);
      this.pending.set(id, { resolve, reject, timer });
    });
    void this.write({ id, method, params }).catch((error) => {
      const request = this.pending.get(id);
      if (request) {
        clearTimeout(request.timer);
        this.pending.delete(id);
        request.reject(error);
      }
    });
    return await response;
  }

  private async read(): Promise<void> {
    let closeError = new Error("Codex App Serverとの接続が終了しました。");
    try {
      const lines = this.process.stdout.pipeThrough(
        new TextDecoderStream(),
        { signal: this.streamsAbort.signal },
      )
        .pipeThrough(new TextLineStream());
      for await (const line of lines) {
        if (!line.trim()) continue;
        const packet = JSON.parse(line) as Packet;
        if (packet.method === undefined && typeof packet.id === "number") {
          const request = this.pending.get(packet.id);
          if (!request) continue;
          this.pending.delete(packet.id);
          clearTimeout(request.timer);
          if (packet.error) {
            const error = packet.error as Packet;
            request.reject(new Error(String(error.message ?? packet.error)));
          } else {
            request.resolve((packet.result ?? {}) as Packet);
          }
        } else {
          this.onPacket(packet);
        }
      }
    } catch (error) {
      closeError = error instanceof Error ? error : new Error(String(error));
    } finally {
      this.closed = true;
      clearTimeout(this.exitTimer);
      for (const request of this.pending.values()) {
        clearTimeout(request.timer);
        request.reject(closeError);
      }
      this.pending.clear();
      this.onClose(closeError);
    }
  }

  async dispose(): Promise<void> {
    const timeout = setTimeout(() => {
      signalCodex(this.process, "SIGKILL");
      this.streamsAbort.abort();
    }, PROCESS.TERMINATION_TIMEOUT_MS);
    try {
      const close = this.writer.close().catch(() => {});
      signalCodex(this.process, "SIGTERM");
      await Promise.all([
        this.process.status,
        this.readerTask,
        this.stderrTask,
        close,
      ]);
    } finally {
      clearTimeout(timeout);
      clearTimeout(this.exitTimer);
      signalCodex(this.process, "SIGKILL");
      this.writer.releaseLock();
    }
  }
}

export class DefaultCodexCommandExecutor implements CodexCommandExecutor {
  private active?: {
    connection: AppServerConnection;
    threadId: string;
    turnId: string;
    requests: InputRequest[];
    lastError?: Packet;
    emit: (packet: Packet) => void;
  };
  private ready: Promise<void> = Promise.resolve();
  private inputTail: Promise<unknown> = Promise.resolve();
  private asyncQuestions: PendingQuestion[] = [];

  constructor(
    private readonly spawnProcess = (cwd: string) =>
      spawnCodex(["app-server"], cwd, CODEX.COMMAND),
  ) {}

  async executeStreaming(
    options: CodexExecutionOptions,
    onData: (data: Uint8Array) => void,
    abortSignal?: AbortSignal,
    onProcessStart?: (childProcess: Deno.ChildProcess) => void,
  ): Promise<ExecutionResult> {
    let markReady!: () => void;
    this.ready = new Promise((resolve) => markReady = resolve);
    let connection: AppServerConnection | undefined;
    let finish!: (result: ExecutionResult) => void;
    let ended = false;
    const completed = new Promise<ExecutionResult>((resolve) => {
      finish = (result) => {
        ended = true;
        resolve(result);
      };
    });
    const emit = (packet: Packet) =>
      onData(new TextEncoder().encode(JSON.stringify(packet) + "\n"));
    let abortTimer: ReturnType<typeof setTimeout> | undefined;
    const stopped = () =>
      ok({ code: 0, stderr: new Uint8Array(), interrupted: true });
    let stage: ExecutionStage = "input";
    let early: Packet[] | undefined;
    const abort = () => {
      const active = this.active;
      if (active?.turnId) {
        void active.connection.request("turn/interrupt", {
          threadId: active.threadId,
          turnId: active.turnId,
        }).catch(() => finish(stopped()));
        abortTimer = setTimeout(
          () => finish(stopped()),
          PROCESS.TERMINATION_TIMEOUT_MS,
        );
      } else {
        finish(stopped());
        if (connection) {
          const child = connection.process;
          signalCodex(child, "SIGTERM");
          abortTimer = setTimeout(
            () => signalCodex(child, "SIGKILL"),
            PROCESS.TERMINATION_TIMEOUT_MS,
          );
        }
      }
    };
    try {
      if (abortSignal?.aborted) return stopped();
      const preparedInput = this.withAsyncAnswer(options);
      const priorQuestions = this.asyncQuestions;
      stage = "spawn";
      connection = new AppServerConnection(
        this.spawnProcess(options.cwd),
        (packet) => {
          emit(packet);
          if (ended) return;
          // Notifications can precede the turn/start response. Only that
          // response identifies our turn, especially on a resumed thread.
          if (early) early.push(packet);
          else this.handlePacket(packet, finish);
        },
        (error) =>
          finish(
            abortSignal?.aborted ? stopped() : failure(error, "disconnect"),
          ),
      );
      abortSignal?.addEventListener("abort", abort, { once: true });
      onProcessStart?.(connection.process);
      if (abortSignal?.aborted) return stopped();
      stage = "initialize";
      await connection.request("initialize", {
        clientInfo: { name: "discord_codex_bot", version: "1.0.0" },
        capabilities: { experimentalApi: true },
      });
      if (abortSignal?.aborted) return stopped();
      await connection.write({ method: "initialized", params: {} });
      const { model, effort } =
        MODEL_PRESETS[options.modelPreset ?? DEFAULT_MODEL_PRESET];
      stage = options.sessionId ? "thread/resume" : "thread/start";
      const thread = await connection.request(
        stage,
        {
          ...(options.sessionId ? { threadId: options.sessionId } : {}),
          cwd: options.cwd,
          approvalPolicy: "never",
          sandbox: "danger-full-access",
          model,
          config: { web_search: "live", model_reasoning_effort: effort },
          ...(options.developerInstructions
            ? { developerInstructions: options.developerInstructions }
            : {}),
        },
      );
      if (abortSignal?.aborted) return stopped();
      const threadId = (thread.thread as Packet).id as string;
      emit({ type: "thread.started", thread_id: threadId });
      this.active = { connection, threadId, turnId: "", requests: [], emit };
      stage = "turn/start";
      early = [];
      const result = await connection.request("turn/start", {
        threadId,
        model,
        effort,
        input: this.buildInput(preparedInput),
      });
      this.consumeAsyncAnswer(options, priorQuestions);
      this.active.turnId = (result.turn as Packet).id as string;
      if (!this.active.turnId) throw new Error("Missing turn id");
      for (const packet of early) {
        if (ended) break;
        this.handlePacket(packet, finish);
      }
      early = undefined;
      markReady();
      return await completed;
    } catch (error) {
      return abortSignal?.aborted ? stopped() : failure(error, stage);
    } finally {
      clearTimeout(abortTimer);
      abortSignal?.removeEventListener("abort", abort);
      this.active = undefined;
      markReady();
      await connection?.dispose();
      if (abortSignal?.aborted) {
        this.asyncQuestions = [];
        emit({ type: "result", result: "⛔ Codex実行を中断しました。" });
      }
    }
  }

  sendInput(options: CodexExecutionOptions): Promise<boolean> {
    // Serialize answers so rapid messages cannot answer the same question twice.
    const task = this.inputTail.then(() => this.deliverInput(options));
    this.inputTail = task.catch(() => {});
    return task;
  }

  private async deliverInput(options: CodexExecutionOptions): Promise<boolean> {
    await this.ready;
    const active = this.active;
    if (!active?.turnId) return false;
    const request = active.requests[0];
    if (options.questionAnswer) {
      const selected = this.selectedAnswer(options.questionAnswer);
      options = { ...options, prompt: selected.label };
    }
    if (request) {
      const question = request.questions[request.index];
      // A numeric button label is already the selected answer.
      const numbered = !options.questionAnswer &&
        /^\d+$/.test(options.prompt.trim());
      const choice = numbered
        ? question.options?.[Number(options.prompt.trim()) - 1]?.label
        : undefined;
      if (
        numbered && question.options?.length &&
        !choice
      ) {
        throw new Error(
          `1〜${question.options.length}の番号、または自由文で回答してください。`,
        );
      }
      const answer = choice ?? options.prompt;
      const answers = {
        ...request.answers,
        [question.id]: { answers: [answer] },
      };
      if (request.index + 1 < request.questions.length) {
        request.answers = answers;
        request.index++;
        this.showQuestion(request);
      } else {
        await active.connection.write({ id: request.id, result: { answers } });
        // serverRequest/resolved may already have removed it while writing.
        if (active.requests[0] === request) {
          active.requests.shift();
          if (active.requests[0]) this.showQuestion(active.requests[0]);
        }
      }
      // Attachments on an answer are also delivered to the model as input.
      if (!options.imagePaths?.length) return true;
    }
    try {
      const priorQuestions = this.asyncQuestions;
      await active.connection.request("turn/steer", {
        threadId: active.threadId,
        expectedTurnId: active.turnId,
        input: this.buildInput(this.withAsyncAnswer(options)),
      });
      this.consumeAsyncAnswer(options, priorQuestions);
      return true;
    } catch (error) {
      // A completion notification may race the steer request. The Worker will
      // wait for cleanup and start a new turn with the original input.
      if (
        this.active !== active || !active.turnId ||
        (error instanceof Error &&
          /no active turn|expected.*turn.*(?:match|mismatch)/i.test(
            error.message,
          ))
      ) return false;
      throw error;
    }
  }

  getPendingQuestion(): string | null {
    return this.getPendingQuestions()[0]?.title ?? null;
  }

  getPendingQuestions(): readonly PendingQuestion[] {
    const request = this.active?.requests[0];
    if (request) {
      const question = request.questions[request.index];
      return [{
        id: `${request.key}:${request.index}`,
        title: question.question,
        options: (question.options ?? []).map((option) => option.label),
        position: request.index + 1,
        total: request.questions.length,
      }];
    }
    return this.asyncQuestions;
  }

  private selectedAnswer(answer: QuestionAnswer) {
    const question = this.getPendingQuestions().find((q) =>
      q.id === answer.questionId
    );
    const label = question?.options[answer.optionIndex];
    if (
      !question || !Number.isInteger(answer.optionIndex) || label === undefined
    ) {
      throw new Error(
        "この質問は回答済み、取り消し済み、または期限切れです。必要ならスレッドに自由文で返信してください。",
      );
    }
    return { question, label };
  }

  private withAsyncAnswer(
    options: CodexExecutionOptions,
  ): CodexExecutionOptions {
    if (options.questionAnswer) {
      const { question, label } = this.selectedAnswer(options.questionAnswer);
      if (!this.asyncQuestions.some((q) => q.id === question.id)) {
        throw new Error(
          "この質問は終了しています。スレッドに自由文で返信してください。",
        );
      }
      return {
        ...options,
        prompt: `質問「${question.title}」への回答: ${label}`,
      };
    }
    if (this.asyncQuestions.length !== 1) return options;
    const question = this.asyncQuestions[0];
    const number = /^\d+$/.test(options.prompt.trim())
      ? Number(options.prompt.trim())
      : null;
    if (number === null || !question.options.length) return options;
    const choice = question.options[number - 1];
    if (!choice) {
      throw new Error(
        `1〜${question.options.length}の番号、または自由文で回答してください。`,
      );
    }
    return {
      ...options,
      prompt: `質問「${question.title}」への回答: ${choice}`,
    };
  }

  private consumeAsyncAnswer(
    options: CodexExecutionOptions,
    priorQuestions: readonly PendingQuestion[],
  ) {
    const answered = new Set(
      options.questionAnswer
        ? [options.questionAnswer.questionId]
        : priorQuestions.map((question) => question.id),
    );
    this.asyncQuestions = this.asyncQuestions.filter((question) =>
      !answered.has(question.id)
    );
  }

  private buildInput(options: CodexExecutionOptions): Packet[] {
    return [
      { type: "text", text: options.prompt, text_elements: [] },
      ...(options.imagePaths ?? []).map((path) => ({
        type: "localImage",
        path,
      })),
    ];
  }

  private showQuestion(request: InputRequest): void {
    const question = request.questions[request.index];
    this.active?.emit({
      type: "progress",
      questions: this.getPendingQuestions(),
      item: {
        text: [
          `❓ ${question.header}: ${question.question}`,
          ...(question.options ?? []).map((option, index) =>
            `${index + 1}. ${option.label} — ${option.description}`
          ),
          (question.options?.length
            ? "ボタンで選択するか、このスレッドに番号または自由文で回答してください。"
            : "このスレッドに自由文で回答してください。") +
          (request.questions.length > 1
            ? `（${request.index + 1}/${request.questions.length}問目）`
            : ""),
        ].join("\n"),
      },
    });
  }

  private handlePacket(
    packet: Packet,
    finish: (result: ExecutionResult) => void,
  ) {
    const active = this.active;
    if (!active) return;
    const params = (packet.params ?? {}) as Packet;
    if (
      params.threadId && params.threadId !== active.threadId ||
      params.turnId && params.turnId !== active.turnId
    ) {
      if (packet.id !== undefined) {
        void active.connection.write({
          id: packet.id,
          error: { code: -32602, message: "Inactive thread or turn" },
        }).catch((error) => finish(failure(error)));
      }
      return;
    }
    if (packet.method === "error" && params.willRetry === false) {
      active.lastError = params.error as Packet;
    } else if (
      packet.method === "thread/closed" || packet.method === "thread/deleted"
    ) {
      finish(failure("Thread closed", "disconnect"));
    } else if (packet.method === "turn/completed") {
      if ((params.turn as Packet).id !== active.turnId) return;
      active.turnId = "";
      active.requests = [];
      const turn = params.turn as Packet;
      const error = (turn.error as Packet | null) ?? active.lastError;
      if (turn.status === "interrupted") {
        this.asyncQuestions = [];
        active.emit({ type: "result", result: "⛔ Codex実行を中断しました。" });
        finish(ok({ code: 0, stderr: new Uint8Array(), interrupted: true }));
      } else if (
        turn.status === "failed" &&
        ["usageLimitExceeded", "rateLimitExceeded"].includes(
          String(error?.codexErrorInfo),
        )
      ) {
        finish(err({ type: "RATE_LIMIT" }));
      } else if (turn.status !== "completed") {
        finish(
          failure(error?.message ?? "Codex turn failed", "turn/completed"),
        );
      } else {
        finish(ok({ code: 0, stderr: new Uint8Array() }));
      }
    } else if (packet.method === "serverRequest/resolved") {
      const wasFirst = active.requests[0]?.id === params.requestId;
      active.requests = active.requests.filter((r) =>
        r.id !== params.requestId
      );
      if (wasFirst && active.requests[0]) this.showQuestion(active.requests[0]);
    } else if (packet.method === "item/completed") {
      const item = params.item as Packet;
      if (item.type === "agentMessage") {
        const moderation = item.moderation as Packet | null;
        const mode = (moderation?.display as Packet | null)?.mode;
        if (
          mode === "hide" || mode === "block" ||
          (moderation?.moderated && mode !== "show")
        ) {
          active.emit({ type: "result", result: "この回答は表示できません。" });
          return;
        }
        const questions = (item.questions ?? []) as {
          title: string;
          options?: string[] | null;
        }[];
        // request_user_input_async is delivered as a final_answer item while
        // the turn is still running. Publishing it only at turn end deadlocks
        // users who cannot see the question Codex is waiting for.
        if (!questions.length && item.delivery === "async") {
          active.emit({ type: "progress", item: { text: item.text } });
          return;
        }
        if (questions.length) {
          this.asyncQuestions = questions.map((question, index) => ({
            id: `${crypto.randomUUID()}:0`,
            title: question.title,
            options: question.options ?? [],
            position: index + 1,
            total: questions.length,
          }));
          active.emit({
            type: "progress",
            questions: this.asyncQuestions,
            item: {
              text: [
                ...questions.map((question, index) =>
                  [
                    `❓ ${
                      questions.length > 1
                        ? `（${index + 1}/${questions.length}）`
                        : ""
                    }${question.title}`,
                    ...(question.options ?? []).map((option, i) =>
                      `${i + 1}. ${option}`
                    ),
                  ].join("\n")
                ),
                questions.length === 1
                  ? questions[0].options?.length
                    ? "ボタンで選択するか、このスレッドに番号または自由文で回答してください。回答を受けて作業を続けます。"
                    : "このスレッドに自由文で回答してください。回答を受けて作業を続けます。"
                  : "このスレッドに各質問への回答を送ってください。回答を受けて作業を続けます。",
              ].join("\n\n"),
            },
          });
          return;
        }
        active.emit({
          type: "item.completed",
          item: {
            type: "agent_message",
            phase: item.phase,
            text: item.text,
          },
        });
      } else if (item.type === "plan" || item.type === "contextCompaction") {
        active.emit({
          type: "item.completed",
          item: item.type === "contextCompaction"
            ? { ...item, type: "context.compaction.completed" }
            : item,
        });
      }
    } else if (packet.id !== undefined && packet.method) {
      if (packet.method === "item/tool/requestUserInput") {
        const request: InputRequest = {
          id: packet.id as RequestId,
          key: crypto.randomUUID(),
          questions: params.questions as Question[],
          answers: {},
          index: 0,
        };
        if (request.questions.some((q) => q.isSecret)) {
          void active.connection.write({
            id: request.id,
            error: {
              code: -32602,
              message: "Secret input is unavailable over Discord",
            },
          }).catch((error) => finish(failure(error)));
        } else if (request.questions.length === 0) {
          void active.connection.write({
            id: request.id,
            result: { answers: {} },
          })
            .catch((error) => finish(failure(error)));
        } else {
          active.requests.push(request);
          if (active.requests.length === 1) this.showQuestion(request);
        }
      } else {
        // Never leave an unsupported server request hanging indefinitely.
        void active.connection.write({
          id: packet.id,
          error: {
            code: -32601,
            message: `Unsupported server request: ${packet.method}`,
          },
        }).catch((error) => finish(failure(error)));
      }
    }
  }
}
