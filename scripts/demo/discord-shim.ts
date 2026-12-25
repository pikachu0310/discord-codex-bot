// Re-exports discord.js, but talks to the local stand-in server (server.ts).
// Loaded instead of "discord.js" by record.ts; src/ itself is not modified.
import * as discord from "npm:discord.js@^14.28.1";
export * from "npm:discord.js@^14.28.1";

const api = Deno.env.get("DEMO_DISCORD_API");
if (!api?.startsWith("http://127.0.0.1:")) {
  throw new Error("DEMO_DISCORD_API must point at the local demo server");
}

export class Client extends discord.Client {
  constructor(options: discord.ClientOptions) {
    super({ ...options, rest: { ...options.rest, api } });
  }
}

export class REST extends discord.REST {
  constructor(options: Partial<discord.RESTOptions> = {}) {
    super({ ...options, api });
  }
}
