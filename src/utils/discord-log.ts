export function formatDiscordSendLog(threadId: string, length: number): string {
  return "[Discord] thread=" + threadId + " sent=" + length;
}
