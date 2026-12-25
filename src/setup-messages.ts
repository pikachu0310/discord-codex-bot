// 初めて動かす人が最初につまずく所で、次にすることを伝える文。
// README は日本語と英語があるため、起動時の文も両方を出す。

/** README と同じ権限。スレッドの作成・投稿・終了に使う。 */
const INVITE_PERMISSIONS = [
  6n, // Add Reactions
  10n, // View Channels
  11n, // Send Messages
  16n, // Read Message History
  34n, // Manage Threads
  35n, // Create Public Threads
  38n, // Send Messages in Threads
].reduce((bits, bit) => bits | (1n << bit), 0n);

export function buildInviteUrl(applicationId: string): string {
  return "https://discord.com/oauth2/authorize?client_id=" + applicationId +
    "&scope=bot+applications.commands&permissions=" + INVITE_PERMISSIONS;
}

/** 設定で直せるログインの失敗だけを説明する。それ以外は null。 */
export function explainLoginError(error: unknown): string | null {
  if (!(error instanceof Error)) return null;
  if ("code" in error && error.code === "TokenInvalid") {
    return [
      "❌ Discord にログインできません。.env の DISCORD_TOKEN が正しくありません。",
      "   https://discord.com/developers/applications → Bot → Reset Token で取り直してください。",
      "   Discord rejected DISCORD_TOKEN. Reset it on the Bot page and update .env.",
    ].join("\n");
  }
  if (/disallowed intents/i.test(error.message)) {
    return [
      "❌ Discord の Message Content Intent が無効です。",
      "   https://discord.com/developers/applications → Bot → Message Content Intent をオンにして保存し、もう一度起動してください。",
      "   Turn on Message Content Intent on the Bot page, save, and start again.",
    ].join("\n");
  }
  return null;
}

export const CODEX_LOGIN_WARNING = [
  "⚠️ Codex CLI のログインを確認できませんでした。このままだと依頼が失敗します。",
  "   Bot を動かすユーザーで codex login を実行してください（別の認証方法を設定済みなら、このままで構いません）。",
  "   Codex CLI is not logged in. Run: codex login",
].join("\n");
