# README のデモの作り方

`docs/images/demo.ja.gif` と `demo.en.gif` は、本物の Discord や Codex
の録画ではなく**再現**です。

1. `record.ts` が、本物の Bot（`src/main.ts`）を、手元だけで動く Discord
   の代わり（`server.ts`）と Codex の代わり（`codex.ts`）につなぎます。Bot
   が送った文を、そのまま `transcript.json` に記録します。
2. `render.cjs` が、記録を説明用の画面（`player.html`）で再生し、GIF にします。

依頼と AI の返事は `record.ts` と `codex.ts` に書いた例です。英語版の緑の訳は
`player.html` にあります。外部には接続しません（Deno の依存の取得を除く）。

```bash
deno run -A scripts/demo/record.ts
```

GIF にするには、Playwright（Chromium）、ffmpeg、gifsicle、Noto CJK と Noto Color
Emoji のフォントが必要です。

```bash
node scripts/demo/render.cjs
```
