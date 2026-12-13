import { ALLOW_EVERYONE } from "../env.ts";
import { parseQuestionButton } from "./discord-question.ts";
type Actor = { id: string; bot: boolean };
type Source =
  & { inGuild(): boolean }
  & (
    | { user: Actor }
    | { author: Actor; webhookId: string | null; system: boolean }
  );

export function canUseBot(
  allowed: ReadonlySet<string>,
  source: Source,
): boolean {
  if (!source.inGuild()) return false;
  if ("author" in source && (source.system || source.webhookId !== null)) {
    return false;
  }
  const actor = "author" in source ? source.author : source.user;
  return !actor.bot && (allowed.has(ALLOW_EVERYONE) || allowed.has(actor.id));
}

type InteractionLike = {
  isButton(): boolean;
  isAutocomplete(): boolean;
  isChatInputCommand(): boolean;
} & { commandName?: string; customId?: string };

/** この Bot（Codex）が受け持つ操作か。同じアプリの相棒の Bot 宛ての操作は false。 */
export function isOwnInteraction(
  ownCommands: ReadonlySet<string>,
  interaction: InteractionLike,
): boolean {
  if (interaction.isButton()) {
    return parseQuestionButton(interaction.customId ?? "") !== null;
  }
  if (interaction.isAutocomplete() || interaction.isChatInputCommand()) {
    return ownCommands.has(interaction.commandName ?? "");
  }
  return false;
}
