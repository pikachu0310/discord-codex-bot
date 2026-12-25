import { err, ok, Result } from "neverthrow";
import { exec } from "./utils/exec.ts";

// エラー型の定義
export type SystemCheckError = {
  type: "COMMAND_NOT_FOUND";
  command: string;
  error: string;
} | {
  type: "VERSION_CHECK_FAILED";
  command: string;
  error: string;
} | {
  type: "REQUIRED_COMMAND_MISSING";
  missingCommands: string[];
  results: CommandStatus[];
} | {
  type: "UNEXPECTED_ERROR";
  message: string;
};

export interface SystemRequirement {
  command: string;
  description: string;
}

export interface CommandStatus {
  command: string;
  available: boolean;
  version?: string;
  error?: string;
}

export interface SystemCheckResult {
  success: boolean;
  results: CommandStatus[];
  missingRequired: string[];
}

const REQUIRED_COMMANDS: SystemRequirement[] = [
  ...(Deno.build.os === "linux"
    ? [{ command: "setsid", description: "Isolate Codex process groups" }]
    : []),
  {
    command: "git",
    description: "Git version control system",
  },
  {
    command: "codex",
    description: "Codex CLI tool",
  },
  {
    command: "rsync",
    description: "Copy repositories to thread worktrees",
  },
];

const INSTALL_HINTS: Record<string, string> = {
  git: "https://git-scm.com/downloads",
  codex: "npm install -g @openai/codex → codex login",
  rsync: "sudo apt install rsync / brew install rsync",
  setsid: "sudo apt install util-linux",
};

export async function checkSystemRequirements(): Promise<
  Result<SystemCheckResult, SystemCheckError>
> {
  const results: CommandStatus[] = [];
  const missingRequired: string[] = [];

  // 必須コマンドのチェック
  for (const requirement of REQUIRED_COMMANDS) {
    const commandResult = await checkCommand(requirement.command);

    if (commandResult.isErr()) {
      // エラーが発生した場合でも、利用不可として記録する
      const errorMessage = commandResult.error.type === "COMMAND_NOT_FOUND" ||
          commandResult.error.type === "VERSION_CHECK_FAILED"
        ? commandResult.error.error
        : "Unknown error";
      const status: CommandStatus = {
        command: requirement.command,
        available: false,
        error: errorMessage,
      };
      results.push(status);
      missingRequired.push(requirement.command);
    } else {
      const status = commandResult.value;
      results.push(status);

      if (!status.available) {
        missingRequired.push(requirement.command);
      }
    }
  }

  // 必須コマンドが不足している場合はエラーを返す
  if (missingRequired.length > 0) {
    return err({
      type: "REQUIRED_COMMAND_MISSING",
      missingCommands: missingRequired,
      results,
    });
  }

  return ok({
    success: true,
    results,
    missingRequired,
  });
}

async function checkCommand(
  command: string,
): Promise<Result<CommandStatus, SystemCheckError>> {
  const result = await exec(command, ["--version"]);

  if (result.isOk()) {
    return ok({
      command,
      available: true,
      // rsync などは --version で何十行も出すので、先頭の 1 行だけ使う
      version: result.value.output.trim().split(/\r?\n/)[0],
    });
  } else {
    // コマンドが実行できなかった場合
    if (result.error.type === "EXECUTION_ERROR") {
      return ok({
        command,
        available: false,
        error: result.error.message,
      });
    }
    // コマンドが失敗した場合
    return ok({
      command,
      available: false,
      error: result.error.error || result.error.message,
    });
  }
}

/** ログインの確認ができたか。確認に失敗しても起動は止めない。 */
export async function isCodexLoggedIn(): Promise<boolean> {
  return (await exec("codex", ["login", "status"])).isOk();
}

export function formatSystemCheckResults(
  results: CommandStatus[],
  missingRequired: string[],
): string {
  const lines: string[] = [];

  lines.push("システム要件チェック結果:");
  lines.push("");

  // 必須コマンド
  lines.push("【必須コマンド】");
  for (const requirement of REQUIRED_COMMANDS) {
    const result = results.find((r) => r.command === requirement.command);
    if (result) {
      const status = result.available ? "✅" : "❌";
      const versionInfo = result.version ? ` (${result.version})` : "";
      lines.push(`  ${status} ${requirement.command}${versionInfo}`);
      if (!result.available && result.error) {
        lines.push(`      エラー: ${result.error}`);
      }
    }
  }

  if (missingRequired.length > 0) {
    lines.push("");
    lines.push("次のものを入れて、もう一度起動してください (install these):");
    for (const command of missingRequired) {
      lines.push(`   - ${command}: ${INSTALL_HINTS[command]}`);
    }
  }

  return lines.join("\n");
}
