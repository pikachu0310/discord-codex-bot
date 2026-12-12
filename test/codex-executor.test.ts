import { fromFileUrl } from "std/path/mod.ts";
import { spawnCodex } from "../src/utils/codex-process.ts";
import { isModelPreset, MODEL_PRESETS } from "../src/model-presets.ts";
import type { CodexExecutionOptions } from "../src/worker/codex-executor.ts";
import { assertEquals, assertRejects } from "std/assert/mod.ts";
import { DefaultCodexCommandExecutor } from "../src/worker/codex-executor.ts";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => resolve = r);
  return { promise, resolve };
}

function setup(scenario: string) {
  const packets: Record<string, unknown>[] = [];
  const notifications = new Map<string, ReturnType<typeof deferred<void>>>();
  const executor = new DefaultCodexCommandExecutor((cwd) =>
    spawnCodex(
      [
        "run",
        "--quiet",
        "--allow-run",
        "--allow-read",
        fromFileUrl(new URL("./fake-app-server.ts", import.meta.url)),
        scenario,
      ],
      cwd,
      Deno.execPath(),
    )
  );
  return {
    executor,
    packets,
    wait(method: string) {
      if (packets.some((p) => p.method === method)) return Promise.resolve();
      const pending = notifications.get(method) ?? deferred<void>();
      notifications.set(method, pending);
      return pending.promise;
    },
    run(signal?: AbortSignal, overrides: Partial<CodexExecutionOptions> = {}) {
      return executor.executeStreaming({
        prompt: "依頼",
        cwd: Deno.cwd(),
        sessionId: "previous-session",
        imagePaths: ["/tmp/image.png"],
        developerInstructions: "日本語で回答",
        ...overrides,
      }, (data) => {
        const packet = JSON.parse(new TextDecoder().decode(data));
        packets.push(packet);
        notifications.get(packet.method)?.resolve();
        if (packet.type === "progress") {
          notifications.get("question")?.resolve();
        }
      }, signal);
    },
    params(method: string) {
      return packets.find((p) => p.method === method)?.params;
    },
  };
}

Deno.test("App Server: 初期化・resume・画像・追加入力・最終応答", async () => {
  const test = setup("steer");
  const run = test.run();
  try {
    await test.wait("test/ready");
    assertEquals(
      await test.executor.sendInput({
        prompt: "追加",
        cwd: Deno.cwd(),
        imagePaths: ["/tmp/next.png"],
      }),
      true,
    );
    assertEquals((await run).isOk(), true);
    const thread = test.params("test/thread") as Record<string, unknown>;
    assertEquals(thread.threadId, "previous-session");
    assertEquals(thread.developerInstructions, "日本語で回答");
    assertEquals(thread.model, "gpt-6.2-sol");
    assertEquals(test.params("test/steer"), {
      threadId: "thread-1",
      expectedTurnId: "turn-1",
      input: [
        { type: "text", text: "追加", text_elements: [] },
        { type: "localImage", path: "/tmp/next.png" },
      ],
    });
    assertEquals(test.packets.some((p) => p.type === "item.completed"), true);
    assertEquals(
      await test.executor.sendInput({ prompt: "終了後", cwd: Deno.cwd() }),
      false,
    );
  } finally {
    await run;
  }
});

Deno.test("App Server: 質問の番号と自由文を順に回答する", async () => {
  const test = setup("questions");
  const question = test.wait("question");
  const run = test.run();
  await question;
  const answers = await Promise.all([
    test.executor.sendInput({ prompt: "2", cwd: Deno.cwd() }),
    test.executor.sendInput({ prompt: "補足です", cwd: Deno.cwd() }),
  ]);
  assertEquals(answers, [true, true]);
  assertEquals((await run).isOk(), true);
  assertEquals(test.params("test/answer"), {
    answers: {
      language: { answers: ["英語"] },
      details: { answers: ["補足です"] },
    },
  });
  assertEquals(test.params("test/steer"), undefined);
});

Deno.test("App Server: 取り消された質問への返信は通常入力として渡す", async () => {
  const test = setup("resolved");
  const run = test.run();
  await test.wait("test/resolved");
  assertEquals(
    await test.executor.sendInput({ prompt: "追加", cwd: Deno.cwd() }),
    true,
  );
  assertEquals((await run).isOk(), true);
  assertEquals(test.params("test/answer"), undefined);
  assertEquals(test.params("test/steer") !== undefined, true);
});

Deno.test("App Server: 終了と追加入力の競合で入力を次のturnに返す", async () => {
  const test = setup("race");
  const run = test.run();
  await test.wait("test/ready");
  assertEquals(
    await test.executor.sendInput({ prompt: "追加", cwd: Deno.cwd() }),
    false,
  );
  assertEquals((await run).isOk(), true);
});

Deno.test("App Server: 入力拒否を報告し、実行中のturnを維持する", async () => {
  const test = setup("steer-error");
  const abort = new AbortController();
  const run = test.run(abort.signal);
  await test.wait("test/ready");
  await assertRejects(
    () => test.executor.sendInput({ prompt: "追加", cwd: Deno.cwd() }),
    Error,
    "Rejected input",
  );
  abort.abort();
  await run;
});

for (
  const scenario of ["complete", "wrapper", "failed", "exit", "disconnect"]
) {
  Deno.test(`App Server: ${scenario}でも接続とプロセスを解放する`, async () => {
    if (scenario === "wrapper" && Deno.build.os === "windows") return;
    const test = setup(scenario);
    const result = await test.run();
    assertEquals(
      result.isOk(),
      ["complete", "wrapper"].includes(scenario),
      JSON.stringify(test.packets.slice(-3)),
    );
  });
}

Deno.test("App Server: 初期化完了前の入力も同じturnに渡す", async () => {
  const test = setup("early-input");
  const run = test.run();
  assertEquals(
    await test.executor.sendInput({ prompt: "すぐ追加", cwd: Deno.cwd() }),
    true,
  );
  assertEquals((await run).isOk(), true);
});

Deno.test("App Server: 質問待機中のstopをturn/interruptで処理する", async () => {
  const test = setup("questions");
  const abort = new AbortController();
  const question = test.wait("question");
  const run = test.run(abort.signal);
  await question;
  abort.abort();
  assertEquals((await run).isOk(), true);
  assertEquals(test.params("test/interrupted") !== undefined, true);
  assertEquals(
    await test.executor.sendInput({ prompt: "回答", cwd: Deno.cwd() }),
    false,
  );
});

Deno.test("App Server: 非同期の質問を終了前に一度表示し、番号回答で継続する", async () => {
  const test = setup("async-questions");
  const question = test.wait("question");
  const run = test.run();
  await question;
  assertEquals(test.executor.getPendingQuestion(), "確認用の色は？");
  const progress = test.packets.filter((p) => p.type === "progress");
  assertEquals(progress.length, 1);
  assertEquals(
    (progress[0].item as { text: string }).text.match(/確認用の色は？/g)
      ?.length,
    1,
  );
  await assertRejects(
    () => test.executor.sendInput({ prompt: "9", cwd: Deno.cwd() }),
    Error,
    "1〜2",
  );
  assertEquals(test.executor.getPendingQuestion(), "確認用の色は？");
  assertEquals(
    await test.executor.sendInput({ prompt: "2", cwd: Deno.cwd() }),
    true,
  );
  assertEquals((await run).isOk(), true);
  const steer = test.params("test/steer") as { input: { text: string }[] };
  assertEquals(steer.input[0].text, "質問「確認用の色は？」への回答: 緑");
  assertEquals(test.executor.getPendingQuestion(), null);
});

Deno.test("App Server: 非同期の質問はturn完了後も番号回答で同じ会話を再開できる", async () => {
  const test = setup("async-idle");
  assertEquals((await test.run()).isOk(), true);
  assertEquals(test.executor.getPendingQuestion(), "確認用の色は？");
  const result = await test.executor.executeStreaming({
    prompt: "2",
    cwd: Deno.cwd(),
    sessionId: "thread-1",
  }, (data) => test.packets.push(JSON.parse(new TextDecoder().decode(data))));
  assertEquals(result.isOk(), true);
  assertEquals(test.params("test/answer-input"), {
    text: "質問「確認用の色は？」への回答: 緑",
  });
  assertEquals(test.executor.getPendingQuestion(), null);
});

Deno.test("App Server: 選択ボタンと自由文を併用し、前の質問への再回答を拒否する", async () => {
  const test = setup("questions");
  const shown = test.wait("question");
  const run = test.run();
  await shown;
  const first = test.executor.getPendingQuestions()[0];
  assertEquals(first.options, ["日本語", "英語"]);
  const answer = { questionId: first.id, optionIndex: 1 };
  assertEquals(
    await test.executor.sendInput({
      prompt: "",
      cwd: Deno.cwd(),
      questionAnswer: answer,
    }),
    true,
  );
  assertEquals(test.executor.getPendingQuestions()[0].id === first.id, false);
  await assertRejects(
    () =>
      test.executor.sendInput({
        prompt: "",
        cwd: Deno.cwd(),
        questionAnswer: answer,
      }),
    Error,
    "回答済み",
  );
  assertEquals(
    await test.executor.sendInput({ prompt: "自由な補足", cwd: Deno.cwd() }),
    true,
  );
  assertEquals((await run).isOk(), true);
  assertEquals(test.params("test/answer"), {
    answers: {
      language: { answers: ["英語"] },
      details: { answers: ["自由な補足"] },
    },
  });
});

Deno.test("App Server: 同じボタンの連続クリックを一度だけ届ける", async () => {
  const test = setup("async-questions");
  const shown = test.wait("question");
  const run = test.run();
  await shown;
  const question = test.executor.getPendingQuestions()[0];
  const options = {
    prompt: "",
    cwd: Deno.cwd(),
    questionAnswer: { questionId: question.id, optionIndex: 1 },
  };
  const results = await Promise.allSettled([
    test.executor.sendInput(options),
    test.executor.sendInput(options),
  ]);
  assertEquals(
    results.filter((result) => result.status === "fulfilled" && result.value)
      .length,
    1,
  );
  assertEquals((await run).isOk(), true);
  assertEquals(
    test.packets.filter((packet) => packet.method === "test/steer").length,
    1,
  );
  assertEquals(
    (test.params("test/steer") as { input: { text: string }[] }).input[0].text,
    "質問「確認用の色は？」への回答: 緑",
  );
});

Deno.test("App Server: turn終了後のボタンで再開し、回答済みボタンは新規実行しない", async () => {
  const test = setup("async-idle");
  assertEquals((await test.run()).isOk(), true);
  const question = test.executor.getPendingQuestions()[0];
  const options = {
    prompt: "",
    cwd: Deno.cwd(),
    sessionId: "thread-1",
    questionAnswer: { questionId: question.id, optionIndex: 1 },
  };
  const collect = (data: Uint8Array) =>
    test.packets.push(JSON.parse(new TextDecoder().decode(data)));
  assertEquals(
    (await test.executor.executeStreaming(options, collect)).isOk(),
    true,
  );
  const count = test.packets.length;
  assertEquals(
    (await test.executor.executeStreaming(options, collect)).isErr(),
    true,
  );
  assertEquals(test.packets.length, count);
});

Deno.test("App Server: stopで質問ボタンも取り消す", async () => {
  const test = setup("async-questions");
  const abort = new AbortController();
  const shown = test.wait("question");
  const run = test.run(abort.signal);
  await shown;
  assertEquals(test.executor.getPendingQuestions().length, 1);
  abort.abort();
  await run;
  assertEquals(test.executor.getPendingQuestions(), []);
});

Deno.test("モデル4種: start・resumeとturn/startの両方でモデル・effortが一致する", async () => {
  for (const [id, preset] of Object.entries(MODEL_PRESETS)) {
    if (!isModelPreset(id)) throw Error(id);
    for (const sessionId of [undefined, "previous-session"]) {
      const test = setup("complete");
      assertEquals(
        (await test.run(undefined, { modelPreset: id, sessionId })).isOk(),
        true,
      );
      const thread = test.params("test/thread") as {
        threadId?: string;
        model: string;
        config: { model_reasoning_effort: string };
      };
      const turn = test.params("test/input") as {
        model: string;
        effort: string;
      };
      assertEquals([
        thread.threadId,
        thread.model,
        thread.config.model_reasoning_effort,
      ], [sessionId, preset.model, preset.effort]);
      assertEquals([turn.model, turn.effort], [preset.model, preset.effort]);
    }
  }
});

Deno.test("利用制限を構造化エラーで判定する", async () => {
  assertEquals(
    (await setup("limit").run())._unsafeUnwrapErr().type,
    "RATE_LIMIT",
  );
});
Deno.test("非同期メッセージは進捗として扱い、機密入力は質問にしない", async () => {
  for (const scenario of ["secret", "async-message"]) {
    const t = setup(scenario);
    assertEquals((await t.run()).isOk(), true);
    assertEquals(
      t.packets.filter((p) => p.type === "progress").length,
      scenario === "secret" ? 0 : 1,
    );
    assertEquals(
      t.packets.filter((p) => p.type === "item.completed").length,
      1,
    );
  }
});

Deno.test("App Server: 起動コールバック内の中断で初期化を進めない", async () => {
  const controller = new AbortController();
  const packets: Uint8Array[] = [];
  const executor = new DefaultCodexCommandExecutor(() =>
    new Deno.Command(Deno.execPath(), {
      args: [
        "run",
        "--quiet",
        fromFileUrl(new URL("./fake-app-server.ts", import.meta.url)),
        "complete",
      ],
      stdin: "piped",
      stdout: "piped",
      stderr: "piped",
    }).spawn()
  );
  await executor.executeStreaming(
    { cwd: Deno.cwd(), prompt: "test" },
    (data) => packets.push(data),
    controller.signal,
    () => controller.abort(),
  );
  assertEquals(
    packets.map((data) => JSON.parse(new TextDecoder().decode(data)).type),
    ["result"],
  );
});

Deno.test("同じスレッドの別ターンの通知で回答が混ざったり終了したりしない", async () => {
  const t = setup("other-turn");
  assertEquals((await t.run()).isOk(), true);
  assertEquals(
    t.packets.filter((p) => p.type === "item.completed" || p.type === "result")
      .map((p) => p.item),
    [{ type: "agent_message", phase: "final_answer", text: "最終返信です。" }],
  );
});

Deno.test("表示を禁止された回答と質問をDiscord向けに変換しない", async () => {
  const t = setup("moderation");
  assertEquals((await t.run()).isOk(), true);
  assertEquals(t.executor.getPendingQuestions(), []);
  assertEquals(
    JSON.stringify(t.packets.filter((p) => p.type)).includes("非表示"),
    false,
  );
});

Deno.test("再試行と利用制限、サーバー側の中断を区別する", async () => {
  assertEquals((await setup("retry").run()).isOk(), true);
  assertEquals(
    (await setup("error-limit").run())._unsafeUnwrapErr().type,
    "RATE_LIMIT",
  );
  assertEquals(
    (await setup("server-interrupt").run())._unsafeUnwrap().interrupted,
    true,
  );
});

Deno.test("数字のボタンラベルを選択肢番号として再解釈しない", async () => {
  const t = setup("numeric");
  const run = t.run();
  await t.wait("question");
  const [question] = t.executor.getPendingQuestions();
  await t.executor.sendInput({
    cwd: Deno.cwd(),
    prompt: "",
    questionAnswer: { questionId: question.id, optionIndex: 0 },
  });
  await run;
  assertEquals(t.params("test/answer"), {
    answers: { count: { answers: ["2"] } },
  });
});

Deno.test("並行する別プロセスのターンを中断せず入力を受け付ける", async () => {
  const first = setup("steer");
  const second = setup("steer");
  const stop = new AbortController();
  const cleanup = new AbortController();
  const a = first.run(stop.signal);
  const b = second.run(cleanup.signal);
  try {
    await Promise.all([first.wait("test/ready"), second.wait("test/ready")]);
    stop.abort();
    assertEquals((await a)._unsafeUnwrap().interrupted, true);
    assertEquals(
      await second.executor.sendInput({ prompt: "続行", cwd: Deno.cwd() }),
      true,
    );
    assertEquals((await b).isOk(), true);
  } finally {
    stop.abort();
    cleanup.abort();
    await Promise.all([a, b]);
  }
});
