> 過去のメモです。今の実装とは違う所があります。今の説明は
> [内部のしくみ](internals.md) を見てください。

# Discord.js Integration

## 概要

Discord.js v14を使用してDiscord Botを実装する。

## 主要な機能

1. スラッシュコマンド `/start` でスレッドを作成
2. スレッド内でのメッセージ処理
3. WorkerからのメッセージをDiscordに送信

## 実装方針

- Discord.jsの型定義を活用
- テスト可能な設計（インターフェースの分離）
- エラーハンドリングの徹底
