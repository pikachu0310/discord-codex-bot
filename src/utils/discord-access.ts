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
  return !actor.bot && allowed.has(actor.id);
}
