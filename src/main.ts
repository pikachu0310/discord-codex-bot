import { canUseBot, isOwnInteraction } from "./utils/discord-access.ts";
import { SerialQueue } from "./utils/serial.ts";
import { isModelPreset, MODEL_PRESETS } from "./model-presets.ts";
import {
  ActivityType,
  AutocompleteInteraction,
  ButtonInteraction,
  ChatInputCommandInteraction,
  Client,
  Events,
  GatewayIntentBits,
  MessageFlags,
  Partials,
  REST,
  Routes,
  SlashCommandBuilder,
  ThreadAutoArchiveDuration,
  ThreadChannel,
} from "discord.js";
import type { Message, MessageReplyOptions } from "discord.js";
import type { PendingQuestion } from "./worker/types.ts";
import {
  buildQuestionButtons,
  parseQuestionButton,
} from "./utils/discord-question.ts";
import type {
  AttachmentDownloadInput,
  SavedAttachment,
} from "./attachments.ts";
import { Admin } from "./admin/admin.ts";
import type { AdminError } from "./admin/types.ts";
import { botOwnedTempDir, OrphanBrowserReaper } from "./browser-reaper.ts";
import {
  type CodexStatusWithAutoUpdateError,
  getCodexStatusWithAutoUpdate,
} from "./codex-status-auto-update.ts";
import {
  CodexStatusProvider,
  type CodexUsageStatus,
  formatCodexStatus,
  formatCodexStatusDelta,
  formatCodexStatusPresence,
} from "./codex-status.ts";
import { updateCodexCli } from "./codex-update.ts";
import { MESSAGES } from "./constants.ts";
import { getEnv } from "./env.ts";
import {
  ensureRepository,
  parseRepository,
  renameInitialBranch,
} from "./git-utils.ts";
import {
  checkSystemRequirements,
  formatSystemCheckResults,
  isCodexLoggedIn,
} from "./system-check.ts";
import {
  buildInviteUrl,
  CODEX_LOGIN_WARNING,
  explainLoginError,
} from "./setup-messages.ts";
import {
  fallbackThreadName,
  generateConversationNamesWithCodex,
} from "./thread-namer.ts";
import { formatDiscordSendLog } from "./utils/discord-log.ts";
import {
  buildDiscordMessages,
  splitIntoDiscordChunks,
} from "./utils/discord-message.ts";
import { WorkspaceManager } from "./workspace/workspace.ts";

function chunkDiscordContent(content: string): string[] {
  return splitIntoDiscordChunks(content).filter((chunk) =>
    chunk.trim().length > 0
  );
}

function formatAdminErrorForDiscord(error: AdminError): string {
  switch (error.type) {
    case "WORKER_NOT_FOUND":
      return [
        "エラー: WORKER_NOT_FOUND",
        `スレッドID: ${error.threadId}`,
      ].join("\n");
    case "WORKER_CREATE_FAILED":
      return [
        "エラー: WORKER_CREATE_FAILED",
        `スレッドID: ${error.threadId}`,
      ].join("\n");
    case "CODEX_EXECUTION_FAILED":
      return [
        "エラー: CODEX_EXECUTION_FAILED",
        `スレッドID: ${error.threadId}`,
        "もう一度送っても続く場合は、Bot を動かしているマシンで `codex login status` を確認し、/model で別のモデルも試してください。",
      ].join("\n");
    case "WORKSPACE_ERROR":
      return [
        "エラー: WORKSPACE_ERROR",
        `操作: ${error.operation}`,
      ].join("\n");
    case "RATE_LIMIT":
      return [
        "エラー: RATE_LIMIT",
      ].join("\n");
  }
}

function getAttachmentDownloadInputs(
  message: Message,
): AttachmentDownloadInput[] {
  return Array.from(message.attachments.values()).map((attachment) => ({
    id: attachment.id,
    name: attachment.name,
    url: attachment.url,
    contentType: attachment.contentType,
    size: attachment.size,
  }));
}

function getThreadSendContent(payload: Parameters<ThreadChannel["send"]>[0]) {
  if (typeof payload === "string") {
    return payload;
  }
  if (
    payload && typeof payload === "object" && "content" in payload &&
    typeof payload.content === "string"
  ) {
    return payload.content;
  }
  return "";
}

function logThreadSend(thread: ThreadChannel, content: string) {
  console.log(formatDiscordSendLog(thread.id, content.length));
}

async function sendThreadMessage(
  thread: ThreadChannel,
  payload: Parameters<ThreadChannel["send"]>[0],
) {
  const sent = await thread.send(payload);
  logThreadSend(thread, getThreadSendContent(payload));
  return sent;
}

async function replyToThreadMessage(
  message: Message,
  payload: MessageReplyOptions,
) {
  const sent = await message.reply(payload);
  if (message.channel.isThread()) {
    logThreadSend(message.channel as ThreadChannel, payload.content ?? "");
  }
  return sent;
}

const questionMessages = new Map<
  string,
  Map<string, {
    question: PendingQuestion;
    message: Message;
  }>
>();

async function refreshQuestionButtons(threadId: string) {
  const messages = questionMessages.get(threadId);
  if (!messages) return;
  const worker = admin.getWorker(threadId);
  const pending = new Set(
    worker.isOk()
      ? worker.value.getPendingQuestions?.().map((question) => question.id) ??
        []
      : [],
  );
  for (const [id, entry] of [...messages]) {
    if (pending.has(id)) continue;
    messages.delete(id);
    await entry.message.edit({
      components: buildQuestionButtons(entry.question, true),
    }).catch((_error) => console.error("[QuestionButtons] disable failed"));
  }
  if (!messages.size && questionMessages.get(threadId) === messages) {
    questionMessages.delete(threadId);
  }
}

async function postProgress(
  thread: ThreadChannel,
  content: string,
  senderId: string,
  questions?: readonly PendingQuestion[],
): Promise<string | null> {
  let lastUrl: string | null = null;
  const entries = questions?.length
    ? questions.map((question) => ({
      question,
      content: questions.length === 1 ? content : [
        `❓ （${question.position}/${question.total}）${question.title}`,
        ...question.options.map((option, index) => `${index + 1}. ${option}`),
        "ボタンで選択するか、このスレッドに自由文で回答してください。",
      ].join("\n"),
    }))
    : [{ question: undefined, content }];
  for (const entry of entries) {
    const chunks = buildDiscordMessages(
      entry.content,
      senderId,
      entry.question || content.startsWith("❓") ? "question" : undefined,
    );
    for (let index = 0; index < chunks.length; index++) {
      const components = entry.question && index === chunks.length - 1
        ? buildQuestionButtons(entry.question)
        : [];
      const sent = await sendThreadMessage(thread, {
        ...chunks[index],
        components,
      });
      lastUrl = sent.url;
      if (entry.question && components.length) {
        const messages = questionMessages.get(thread.id) ?? new Map();
        messages.set(entry.question.id, {
          question: entry.question,
          message: sent,
        });
        questionMessages.set(thread.id, messages);
      }
    }
  }
  await refreshQuestionButtons(thread.id);
  return lastUrl;
}

async function handleQuestionButton(interaction: ButtonInteraction) {
  const answer = parseQuestionButton(interaction.customId);
  if (!answer) return;
  const thread = interaction.channel;
  const worker = thread?.isThread() ? admin.getWorker(thread.id) : null;
  const question = worker?.isOk()
    ? worker.value.getPendingQuestions?.().find((q) =>
      q.id === answer.questionId
    )
    : undefined;
  const label = question?.options[answer.optionIndex];
  if (!thread?.isThread() || label === undefined) {
    await interaction.reply({
      content:
        "この質問は回答済み、取り消し済み、またはBot再起動前のものです。必要なら同じスレッドに自由文で返信してください。",
      flags: MessageFlags.Ephemeral,
    });
    await interaction.message.edit({ components: [] }).catch(() => {});
    return;
  }
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  let started = false;
  let questionSent = false;
  try {
    // The executor checks the question ID again inside its serialized input
    // queue so a click racing another click or a text reply cannot answer twice.
    const result = await admin.routeMessage(
      thread.id,
      label,
      [],
      async (content, questions) => {
        started = true;
        await postProgress(thread, content, interaction.user.id, questions);
        if (questions?.length) questionSent = true;
      },
      undefined,
      answer,
    ).finally(() => void browserReaper.sweep());
    if (admin.getWorker(thread.id).isErr()) {
      await interaction.editReply("スレッドは終了しました。");
      return;
    }
    if (result.isErr()) {
      await interaction.editReply(
        "この回答は送信できませんでした。先に別の回答が受け付けられたか、質問が終了した可能性があります。スレッドの最新の質問を確認してください。",
      );
      return;
    }
    for (
      const chunk of buildDiscordMessages(
        `✅ 回答「${label}」を受け付けました。`,
        interaction.user.id,
      )
    ) await sendThreadMessage(thread, chunk);
    if (started) {
      const content = typeof result.value === "string"
        ? result.value
        : result.value.content;
      for (
        const chunk of buildDiscordMessages(
          content,
          interaction.user.id,
          worker?.isOk() && worker.value.getPendingQuestion?.()
            ? questionSent ? undefined : "question"
            : content.startsWith("⛔")
            ? undefined
            : "complete",
        )
      ) {
        await sendThreadMessage(thread, chunk);
      }
    }
    await interaction.editReply(
      "回答を送りました。続きはこのスレッドに表示されます。",
    );
  } catch (error) {
    logUnexpectedError("QuestionButton", error);
    await interaction.editReply(
      "回答の送信に失敗しました。同じスレッドに自由文で返信してください。",
    ).catch(() => {});
  } finally {
    await refreshQuestionButtons(thread.id);
  }
}

function logUnexpectedError(context: string, error: unknown) {
  console.error(
    "[" + context + "] unexpected error",
    error instanceof Error ? error.name : "unknown",
  );
}

async function runSafely(
  context: string,
  action: () => Promise<void>,
): Promise<void> {
  try {
    await action();
  } catch (error) {
    logUnexpectedError(context, error);
  }
}

globalThis.addEventListener("unhandledrejection", (event) => {
  logUnexpectedError("UnhandledRejection", event.reason);
  event.preventDefault();
});

globalThis.addEventListener("error", (event) => {
  logUnexpectedError("UncaughtError", event.error ?? event.message);
  event.preventDefault();
});

const DEFAULT_THREAD_NAME_PATTERN = /^[\w.-]+\/[\w.-]+-\d+$/;

const envResult = getEnv();
if (envResult.isErr()) {
  console.error(`❌ ${envResult.error.message}`);
  Deno.exit(1);
}
const env = envResult.value;

// Keep the login token out of Git, Codex and their descendants.
Deno.env.delete("DISCORD_TOKEN");
console.log("システム要件をチェックしています...");
const systemCheckResult = await checkSystemRequirements();
if (systemCheckResult.isErr()) {
  console.error(
    systemCheckResult.error.type === "REQUIRED_COMMAND_MISSING"
      ? formatSystemCheckResults(
        systemCheckResult.error.results,
        systemCheckResult.error.missingCommands,
      )
      : systemCheckResult.error,
  );
  Deno.exit(1);
}
console.log(formatSystemCheckResults(
  systemCheckResult.value.results,
  systemCheckResult.value.missingRequired,
));
if (!await isCodexLoggedIn()) console.warn(CODEX_LOGIN_WARNING);

const workspaceManager = new WorkspaceManager(env.WORK_BASE_DIR);
try {
  await workspaceManager.initialize();
} catch (error) {
  console.error(
    [
      `❌ WORK_BASE_DIR を使えません: ${workspaceManager.getBaseDir()}`,
      `   ${error instanceof Error ? error.message : error}`,
      "   Bot を動かすユーザーが書き込める場所を .env に指定してください。",
      "   WORK_BASE_DIR must be a directory the bot can write to.",
    ].join("\n"),
  );
  Deno.exit(1);
}

const adminState = await workspaceManager.loadAdminState();
const admin = Admin.fromState(
  adminState,
  workspaceManager,
  env.CODEX_APPEND_SYSTEM_PROMPT,
);
// Stops headless browsers that Codex's commands left behind once their
// thread's turn has ended, and removes unused puppeteer profiles from the
// bot's TMPDIR (at startup, after each turn, and every 5 minutes).
const browserReaper = new OrphanBrowserReaper({
  worktreesDir: workspaceManager.getWorktreesDir(),
  isThreadRunning: (threadId) => admin.isThreadRunning(threadId),
  profileRoot: botOwnedTempDir(),
});
// Finish restoring before accepting any Discord events.
await admin.restoreActiveThreads();
browserReaper.start();
const codexStatusProvider = new CodexStatusProvider({
  timeZone: env.CODEX_STATUS_TIME_ZONE,
});

const client = new Client({
  allowedMentions: { parse: [], repliedUser: false },
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
    GatewayIntentBits.GuildMessageReactions,
  ],
  partials: [Partials.Message, Partials.Channel, Partials.Reaction],
});

const commands = [
  new SlashCommandBuilder()
    .setName("start")
    .setDescription("新しいチャットスレッドを開始します")
    .addStringOption((option) =>
      option.setName("repository")
        .setDescription("対象のGitHubリポジトリ（例: owner/repo）")
        .setRequired(true)
        .setAutocomplete(true)
    )
    .toJSON(),
  new SlashCommandBuilder()
    .setName("stop")
    .setDescription("実行中のCodexを中断します")
    .toJSON(),
  new SlashCommandBuilder()
    .setName("plan")
    .setDescription("プランモードを有効にします")
    .toJSON(),
  new SlashCommandBuilder()
    .setName("model")
    .setDescription("このスレッドのモデルを確認・変更します")
    .addStringOption((option) =>
      option.setName("preset").setDescription(
        "次のターンから使うモデルと推論の強さ",
      )
        .addChoices(
          ...Object.entries(MODEL_PRESETS).map(([value, preset]) => ({
            name: preset.label,
            value,
          })),
        )
    )
    .toJSON(),
  new SlashCommandBuilder()
    .setName("status")
    .setDescription("Codexの利用制限を確認します")
    .toJSON(),
  new SlashCommandBuilder()
    .setName("active-threads")
    .setDescription("現在アクティブな作業スレッドを確認します")
    .toJSON(),
  new SlashCommandBuilder()
    .setName("close")
    .setDescription("現在のスレッドをクローズします")
    .setDefaultMemberPermissions(null)
    .toJSON(),
];

const OWN_COMMAND_NAMES: ReadonlySet<string> = new Set(
  commands.map((command) => command.name),
);

client.on("error", (error) => {
  logUnexpectedError("DiscordClient", error);
});

client.once(Events.ClientReady, (readyClient) => {
  void runSafely("ClientReady", async () => {
    console.log(`ログイン完了: ${readyClient.user.tag}`);

    const rest = new REST({ version: "10" }).setToken(env.DISCORD_TOKEN);
    // 同じアプリで相棒の Bot（通話など）も自分のコマンドを登録するので、一括の上書き（PUT）はせず、
    // 自分のコマンドだけを名前ごとに作る・更新する（POST は同名を上書きする）。
    for (const command of commands) {
      await rest.post(Routes.applicationCommands(readyClient.user.id), {
        body: command,
      });
    }
    console.log("スラッシュコマンド登録完了");
    console.log(
      readyClient.guilds.cache.size === 0
        ? "Bot はまだどのサーバーにもいません。次の URL から招待してください (invite the bot):\n" +
          buildInviteUrl(readyClient.user.id)
        : "準備完了。Discord のチャンネルで /start repository:owner/repo を実行できます (ready)。",
    );
  });
});

client.on(Events.InteractionCreate, (interaction) => {
  void runSafely("InteractionCreate", async () => {
    // 同じアプリのほかのプロセス（相棒の Bot）宛ての操作には触れない
    if (!isOwnInteraction(OWN_COMMAND_NAMES, interaction)) return;
    if (!canUseBot(env.DISCORD_ALLOWED_USER_IDS, interaction)) {
      if (interaction.isAutocomplete()) await interaction.respond([]);
      else if (interaction.isRepliable()) {
        await interaction.reply({
          content: "このBotを利用する権限がありません。",
          flags: MessageFlags.Ephemeral,
        });
      }
      return;
    }
    if (interaction.isButton()) {
      await handleQuestionButton(interaction);
      return;
    }
    if (interaction.isAutocomplete()) {
      await handleAutocomplete(interaction);
      return;
    }
    if (interaction.isChatInputCommand()) {
      await handleSlashCommand(interaction);
    }
  });
});

async function handleAutocomplete(interaction: AutocompleteInteraction) {
  if (interaction.commandName !== "start") {
    await interaction.respond([]);
    return;
  }

  const focusedOption = interaction.options.getFocused(true);
  if (focusedOption.name !== "repository") {
    await interaction.respond([]);
    return;
  }

  const localRepositories = await workspaceManager.getLocalRepositories();
  const input = focusedOption.value.toLowerCase();
  const filtered = localRepositories.filter((repo) =>
    repo.length <= 100 && repo.toLowerCase().includes(input)
  );
  const choices = filtered.slice(0, 25).map((repo) => ({
    name: repo,
    value: repo,
  }));
  await interaction.respond(choices);
}

async function handleSlashCommand(interaction: ChatInputCommandInteraction) {
  const { commandName } = interaction;

  if (commandName === "start") {
    await handleStart(interaction);
    return;
  }

  if (commandName === "stop") {
    if (!interaction.channel || !interaction.channel.isThread()) {
      await interaction.reply("このコマンドはスレッド内でのみ使用できます。");
      return;
    }
    await interaction.deferReply();
    const worker = admin.getWorker(interaction.channel.id);
    if (worker.isOk() && !worker.value.isRunning?.()) {
      await interaction.editReply("現在、実行中の作業はありません。");
      return;
    }
    const result = await admin.stopExecution(interaction.channel.id);
    if (result.isErr()) {
      await interaction.editReply("中断対象が見つかりませんでした。");
      return;
    }
    await refreshQuestionButtons(interaction.channel.id);
    await interaction.editReply("⛔ 実行を中断しました。");
    return;
  }

  if (commandName === "plan") {
    if (!interaction.channel || !interaction.channel.isThread()) {
      await interaction.reply("このコマンドはスレッド内でのみ使用できます。");
      return;
    }
    await interaction.deferReply();
    const worker = admin.getWorker(interaction.channel.id);
    const enabled = worker.isOk() ? !worker.value.isPlanMode() : true;
    const result = await admin.setPlanMode(interaction.channel.id, enabled);
    if (result.isErr()) {
      await interaction.editReply("プランモード設定に失敗しました。");
      return;
    }
    await interaction.editReply(
      enabled
        ? "✅ プランモードを有効化しました。次の依頼では実装前に計画を作ります。もう一度 /plan で通常モードに戻せます。"
        : "✅ 通常モードに戻しました。次の依頼から適用します。",
    );
    return;
  }

  if (commandName === "model") {
    const result = interaction.channel?.isThread()
      ? admin.getWorker(interaction.channel.id)
      : null;
    if (!result?.isOk()) {
      await interaction.reply({
        content: "Botの作業スレッド内で使ってください。",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    const worker = result.value;
    const value = interaction.options.getString("preset");
    if (value === null || !isModelPreset(value)) {
      await interaction.reply({
        content: value === null
          ? `次のターンのモデルは **${
            MODEL_PRESETS[worker.getModelPreset()].label
          }** です。`
          : "一覧からモデルを選んでください。",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    await interaction.deferReply();
    const saved = await worker.setModelPreset(value);
    await interaction.editReply(
      saved.isOk()
        ? `次のターンから **${MODEL_PRESETS[value].label}** を使います。`
        : "モデル設定を保存できませんでした。/model で現在の設定を確認できます。",
    );
    return;
  }

  if (commandName === "status") {
    await handleStatus(interaction);
    return;
  }

  if (commandName === "active-threads") {
    await handleActiveThreads(interaction);
    return;
  }

  if (commandName === "close") {
    if (!interaction.channel || !interaction.channel.isThread()) {
      await interaction.reply("このコマンドはスレッド内でのみ使用できます。");
      return;
    }
    const thread = interaction.channel;
    await interaction.deferReply();
    if (admin.getWorker(thread.id).isErr()) {
      await interaction.editReply("Botの作業スレッド内で使ってください。");
      return;
    }
    const result = await threadLifecycle.run(
      thread.id,
      () => admin.closeThread(thread.id),
    );
    if (result.isErr()) {
      await interaction.editReply("クローズに失敗しました。");
      return;
    }
    await refreshQuestionButtons(thread.id);
    try {
      if (!thread.archived) {
        await thread.setArchived(true, "/close command");
      }
    } catch (error) {
      await interaction.editReply(
        "内部クローズは完了しましたが、Discordスレッドのクローズに失敗しました。",
      );
      return;
    }
    await interaction.editReply("✅ スレッドをクローズしました。");
    return;
  }
}

async function handleStatus(interaction: ChatInputCommandInteraction) {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const worker = interaction.channel?.isThread()
    ? admin.getWorker(interaction.channel.id)
    : null;
  const current = worker?.isOk() ? worker.value : null;
  const question = current?.getPendingQuestion?.();
  const state = current
    ? [
      question
        ? `❓ 回答待ち: ${question}`
        : current.isRunning?.()
        ? "⚙️ 作業中（/stop で中断できます）"
        : "✅ 次の依頼を待っています。",
      `次のターンのモデル: ${MODEL_PRESETS[current.getModelPreset()].label}`,
      `モード: ${current.isPlanMode() ? "プラン" : "通常"}`,
    ].join("\n")
    : "";

  const result = await getAndApplyCodexStatus(Deno.cwd());
  if (result.isErr()) {
    await interaction.editReply(
      [state, formatCodexStatusError(result.error)].filter(Boolean).join("\n"),
    );
    return;
  }
  await interaction.editReply(
    [state, `\`\`\`kotlin\n${formatCodexStatus(result.value)}\n\`\`\``].filter(
      Boolean,
    ).join("\n"),
  );
}

async function getAndApplyCodexStatus(cwd: string) {
  const result = await getCodexStatusWithAutoUpdate(
    cwd,
    codexStatusProvider,
    updateCodexCli,
  );
  if (result.isErr()) {
    console.error(
      "[CodexStatus] failed",
      result.error.type,
    );
    return result;
  }
  updateDiscordPresence(result.value);
  return result;
}

function formatCodexStatusError(
  error: CodexStatusWithAutoUpdateError,
): string {
  if (error.type === "AUTO_UPDATE_FAILED") {
    return "Codex status の取得に失敗しました。Codex CLI の自動更新も失敗しました。";
  }
  if (error.type === "UPDATE_REQUIRED") {
    return [
      "Codex CLI の update 通知で status を取得できませんでした。",
      "Codex CLI の自動更新を試しましたが、再取得できませんでした。",
    ].join("\n");
  }
  return "Codex status の取得に失敗しました。";
}

function formatCodexStatusUnavailableNote(
  error?: CodexStatusWithAutoUpdateError,
): string {
  if (
    error?.type !== "UPDATE_REQUIRED" &&
    error?.type !== "AUTO_UPDATE_FAILED"
  ) {
    return "";
  }
  return error.type === "AUTO_UPDATE_FAILED"
    ? "Codex limit の取得に失敗し、Codex CLI の自動更新も失敗しました。"
    : "Codex limit の取得に失敗しました。Codex CLI の自動更新後も再取得できませんでした。";
}

function updateDiscordPresence(status: CodexUsageStatus): void {
  client.user?.setPresence({
    status: "online",
    activities: [{
      type: ActivityType.Watching,
      name: formatCodexStatusPresence(status),
    }],
  });
}

async function handleActiveThreads(interaction: ChatInputCommandInteraction) {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  const threadIds = admin.getActiveThreadIds();
  if (threadIds.length === 0) {
    await interaction.editReply("アクティブな作業スレッドはありません。");
    return;
  }

  const sentThreads: string[] = [];
  const failedThreads: string[] = [];
  const mention = interaction.user.toString();

  for (const threadId of threadIds) {
    try {
      const channel = await interaction.client.channels.fetch(threadId);
      if (!channel || !channel.isThread()) {
        failedThreads.push("スレッドを取得できませんでした");
        continue;
      }
      if (channel.guildId !== interaction.guildId) continue;
      if (channel.archived) {
        failedThreads.push(`${channel.name}: アーカイブ済みです`);
        continue;
      }

      await sendThreadMessage(channel, {
        content: `${mention} active thread check`,
        allowedMentions: {
          parse: [],
          users: [interaction.user.id],
          repliedUser: false,
        },
        flags: MessageFlags.SuppressNotifications,
      });
      sentThreads.push(channel.name);
    } catch (error) {
      failedThreads.push("スレッドへの送信に失敗しました");
    }
  }

  const lines = [
    `アクティブな作業スレッド: ${sentThreads.length + failedThreads.length} 件`,
    `silent mention 送信済み: ${sentThreads.length} 件`,
  ];
  if (failedThreads.length > 0) {
    lines.push(`送信失敗: ${failedThreads.length} 件`);
    lines.push(...failedThreads.slice(0, 10));
    if (failedThreads.length > 10) {
      lines.push(`...他 ${failedThreads.length - 10} 件`);
    }
  }

  await interaction.editReply(lines.join("\n"));
}

const repositoryStarts = new SerialQueue();
const threadLifecycle = new SerialQueue();
async function handleStart(interaction: ChatInputCommandInteraction) {
  if (!interaction.channel || !("threads" in interaction.channel)) {
    await interaction.reply("このチャンネルではスレッドを作成できません。");
    return;
  }

  const repositorySpec = interaction.options.getString("repository", true);
  const parsed = parseRepository(repositorySpec);
  if (parsed.isErr()) {
    const message = parsed.error.type === "INVALID_REPOSITORY_NAME"
      ? parsed.error.message
      : parsed.error.type;
    await interaction.reply(message);
    return;
  }
  const repository = parsed.value;

  await interaction.deferReply();
  const channel = interaction.channel;
  await repositoryStarts.run(repository.fullName, async () => {
    const ensured = await ensureRepository(repository, workspaceManager);
    if (ensured.isErr()) {
      await interaction.editReply(
        [
          `リポジトリ準備に失敗しました: ${ensured.error.type}`,
          `${repository.fullName} の名前が正しいか確認してください。非公開リポジトリは、Bot を動かしているマシンで git の認証が必要です。`,
        ].join("\n"),
      );
      return;
    }

    const thread = await channel.threads.create({
      name: `${repository.fullName.slice(0, 86)}-${Date.now()}`,
      autoArchiveDuration: ThreadAutoArchiveDuration.OneWeek,
      reason: `${repository.fullName}の作業スレッド`,
    });

    await threadLifecycle.run(thread.id, async () => {
      const workerResult = await admin.createWorker(thread.id);
      if (workerResult.isErr()) {
        await interaction.editReply("Workerの初期化に失敗しました。");
        return;
      }

      const setRepoResult = await workerResult.value.setRepository(
        repository,
        ensured.value.path,
      );
      if (setRepoResult.isErr()) {
        await admin.closeThread(thread.id);
        await interaction.editReply("リポジトリ設定に失敗しました。");
        return;
      }

      const message = ensured.value.wasUpdated
        ? `${repository.fullName}を最新化しました。`
        : `${repository.fullName}を新規取得しました。`;

      await interaction.editReply(`${message}\nスレッド: ${thread.toString()}`);
      await sendThreadMessage(
        thread,
        `${repository.fullName} の作業を始められます。依頼や添付ファイルをこのスレッドに送ってください。\nモデルは ${
          MODEL_PRESETS[workerResult.value.getModelPreset()].label
        } です。/model で変更できます。\n作業中の追記・質問への回答もここへ送れます。中断は /stop、計画から始める場合は /plan。人同士の会話は先頭に ! を付けるとBotは反応しません。`,
      );
    });
  });
}

// Discord archive events do not identify the actor and can be automatic.
// Only an authorized /close may stop the worker and remove its worktree.
client.on(Events.MessageCreate, (message) => {
  void runSafely("MessageCreate", async () => {
    if (!canUseBot(env.DISCORD_ALLOWED_USER_IDS, message)) return;
    if (!message.channel.isThread()) return;
    if (message.content.startsWith("!")) return;

    const thread = message.channel as ThreadChannel;
    const threadId = thread.id;
    const workerResult = await threadLifecycle.run(
      threadId,
      async () => admin.getWorker(threadId),
    );
    if (workerResult.isErr()) {
      const threadInfo = await workspaceManager.loadThreadInfo(threadId);
      if (threadInfo) {
        await sendThreadMessage(
          thread,
          "このスレッドはアクティブではありません。/start で新規に開始してください。",
        );
      }
      return;
    }

    let lastProgressMessageUrl: string | null = null;
    let questionSent = false;
    const onProgress = async (
      content: string,
      questions?: readonly PendingQuestion[],
    ) => {
      if (content.startsWith("❓")) await onReaction("❓");
      else if (
        workerResult.value.isRunning?.() &&
        !workerResult.value.getPendingQuestion?.()
      ) {
        await onReaction("⚙️");
      }
      lastProgressMessageUrl = await postProgress(
        thread,
        content,
        message.author.id,
        questions,
      ) ?? lastProgressMessageUrl;
      if (questions?.length) questionSent = true;
    };

    const onReaction = async (emoji: string) => {
      for (const previous of ["👀", "⚙️", "❓"]) {
        if (previous === emoji) continue;
        const reaction = message.reactions.cache.find((r) =>
          r.emoji.name === previous
        );
        if (reaction?.me && client.user) {
          await reaction.users.remove(client.user.id).catch(() => {});
        }
      }
      await message.react(emoji).catch(() => {});
    };

    const attachmentInputs = getAttachmentDownloadInputs(message);
    let savedAttachments: SavedAttachment[] = [];
    if (attachmentInputs.length > 0) {
      await onProgress(
        `📎 添付ファイル ${attachmentInputs.length} 件を保存しています...`,
      );
      try {
        savedAttachments = await workspaceManager.saveMessageAttachments(
          threadId,
          message.id,
          attachmentInputs,
        );
        await onReaction("📎");
      } catch (error) {
        await sendThreadMessage(
          thread,
          "添付ファイルの保存に失敗しました。",
        );
        return;
      }
    }

    let startStatusPromise:
      | ReturnType<typeof getAndApplyCodexStatus>
      | undefined;
    let typingTimer: ReturnType<typeof setInterval> | undefined;
    let started = false;
    let isFirstUserMessage = false;
    const startTurn = async () => {
      started = true;
      if (message.content.trim()) {
        try {
          isFirstUserMessage = await workspaceManager.claimFirstMessage(
            threadId,
          );
        } catch (error) {
          console.error("[ThreadRename] first-message tracking failed");
        }
      }
      startStatusPromise = getAndApplyCodexStatus(Deno.cwd());
      const typing = () => {
        if (!workerResult.value.getPendingQuestion?.()) {
          void thread.sendTyping().catch(() => {});
        }
      };
      typing();
      typingTimer = setInterval(typing, 7000);
    };
    const result = await admin.routeMessage(
      threadId,
      message.content,
      savedAttachments,
      async (content, questions) => {
        if (!started) await startTurn();
        await onProgress(content, questions);
      },
      onReaction,
    ).finally(async () => {
      clearInterval(typingTimer);
      void browserReaper.sweep();
      await refreshQuestionButtons(threadId);
    });

    if (admin.getWorker(threadId).isErr()) return;
    if (result.isErr()) {
      await onReaction("❌");
      if (result.error.type === "RATE_LIMIT") {
        await sendThreadMessage(thread, admin.createRateLimitMessage());
        return;
      }
      for (
        const chunk of chunkDiscordContent(
          formatAdminErrorForDiscord(result.error),
        )
      ) {
        await sendThreadMessage(thread, {
          content: chunk,
          flags: MessageFlags.SuppressNotifications,
        });
      }
      return;
    }

    const pending = workerResult.value.getPendingQuestion?.();
    const startStatusResult = await startStatusPromise;
    const startStatus = startStatusResult?.isOk()
      ? startStatusResult.value
      : null;
    const reply = result.value;
    const replyContent = typeof reply === "string" ? reply : reply.content;
    const endStatusResult = !started
      ? null
      : await getAndApplyCodexStatus(Deno.cwd());
    const endStatus = endStatusResult?.isOk() ? endStatusResult.value : null;
    if (admin.getWorker(threadId).isErr()) return;
    if (started) {
      await onReaction(
        replyContent.startsWith("⛔") ? "⛔" : pending ? "❓" : "✅",
      );
    }
    const finalReply = replyContent.trim() === MESSAGES.NO_FINAL_RESPONSE &&
        pending
      ? "❓ 質問への回答を待っています。このスレッドに返信してください。"
      : replyContent.trim() === MESSAGES.NO_FINAL_RESPONSE &&
          lastProgressMessageUrl
      ? `Codexの最終テキストを取得できなかったため、直近の出力を参照してください。\n> ${lastProgressMessageUrl}`
      : replyContent;
    const statusUnavailableNote = formatCodexStatusUnavailableNote(
      endStatusResult?.isErr()
        ? endStatusResult.error
        : startStatusResult?.isErr()
        ? startStatusResult.error
        : undefined,
    );
    const replyWithStatus = startStatus && endStatus
      ? `${finalReply}\n\`\`\`kotlin\n${
        formatCodexStatusDelta(startStatus, endStatus)
      }\n\`\`\``
      : statusUnavailableNote
      ? `${finalReply}\n${statusUnavailableNote}`
      : finalReply;
    const chunks = buildDiscordMessages(
      replyWithStatus,
      message.author.id,
      !started || finalReply.startsWith("⛔") || (pending && questionSent)
        ? undefined
        : pending
        ? "question"
        : "complete",
    );
    if (chunks.length === 0) return;
    await replyToThreadMessage(message, chunks[0]);
    for (const chunk of chunks.slice(1)) {
      await sendThreadMessage(thread, chunk);
    }

    if (
      started && isFirstUserMessage && message.content.trim() &&
      !finalReply.startsWith("⛔")
    ) {
      try {
        const threadInfo = await workspaceManager.loadThreadInfo(threadId);
        const workerState = await workspaceManager.loadWorkerState(threadId);
        if (
          threadInfo?.status === "active" && workerState?.worktreePath &&
          !workerResult.value.isRunning?.()
        ) {
          const canAutoRename = DEFAULT_THREAD_NAME_PATTERN.test(thread.name);
          let fallbackName = "";
          const names = await generateConversationNamesWithCodex(
            message.content,
            replyContent,
            threadInfo.repositoryFullName ?? undefined,
            workerState.worktreePath,
            workerResult.value.getModelPreset(),
            env.CODEX_THREAD_NAMING_INSTRUCTIONS,
            async (_error, attempt) => {
              console.error(
                `[ThreadRename] metadata generation failed (attempt ${attempt})`,
              );

              if (attempt === 1 && canAutoRename) {
                fallbackName = fallbackThreadName(message.content);
                if (fallbackName) {
                  await thread.setName(fallbackName).then(() => {
                    threadInfo.autoRenamedByFirstMessage = true;
                  }).catch((_error) =>
                    console.error(
                      "[ThreadRename] fallback rename failed",
                    )
                  );
                }
              }
            },
          );

          if (
            names.isOk() && admin.getWorker(threadId).isOk() &&
            !workerResult.value.isRunning?.()
          ) {
            if (
              canAutoRename &&
              (DEFAULT_THREAD_NAME_PATTERN.test(thread.name) ||
                thread.name === fallbackName)
            ) {
              await thread.setName(names.value.threadName).catch((_error) =>
                console.error("[ThreadRename] Discord rename failed")
              );
            }
            const branch = await renameInitialBranch(
              workerState.worktreePath,
              workerState.workerName,
              names.value.branchName,
              threadId,
            );
            if (branch.isErr()) {
              console.error(
                "[ThreadRename] Git rename failed",
                branch.error.type,
              );
            }
            threadInfo.autoRenamedByFirstMessage = true;
          }
          if (threadInfo.autoRenamedByFirstMessage) {
            await workspaceManager.updateThread(threadId, (info) => {
              info.autoRenamedByFirstMessage = true;
            });
          }
        }
      } catch (error) {
        console.error("[ThreadRename] post-response rename failed");
      }
    }
  });
});

void client.login(env.DISCORD_TOKEN).catch((error) => {
  const explanation = explainLoginError(error);
  if (explanation) console.error(explanation);
  else logUnexpectedError("DiscordLogin", error);
  Deno.exit(1);
});
