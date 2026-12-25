// A minimal local stand-in for the parts of the Discord API the bot uses.
// It never contacts Discord. record.ts uses it to capture what the bot sends.

export type Json = Record<string, unknown>;
export interface Sent {
  kind:
    | "reply"
    | "message"
    | "edit"
    | "react"
    | "unreact"
    | "channel"
    | "thread"
    | "command";
  /** Channel, message or interaction the request was about. */
  target: string;
  body: Json;
  /** Milliseconds since the server started. */
  at: number;
}

export const IDS = {
  app: "100000000000000001",
  guild: "200000000000000001",
  channel: "300000000000000001",
  user: "400000000000000001",
};

export interface DemoServerOptions {
  /** Behave like Discord does for a wrong token or a missing intent. */
  failure?: "token" | "intents";
  /** The bot has not been invited to any server yet. */
  noGuild?: boolean;
}

export class DemoServer {
  readonly sent: Sent[] = [];
  private readonly started = Date.now();
  private readonly server: Deno.HttpServer<Deno.NetAddr>;
  private socket?: WebSocket;
  private sequence = 0;
  private lastId = 500000000000000000n;
  private waiters: (() => void)[] = [];
  private readonly messages = new Map<string, Json>();
  private readonly channels = new Map<string, Json>();

  constructor(private readonly options: DemoServerOptions = {}) {
    this.channels.set(IDS.channel, {
      id: IDS.channel,
      type: 0,
      guild_id: IDS.guild,
      name: "dev",
      position: 0,
      permission_overwrites: [],
    });
    this.server = Deno.serve(
      { hostname: "127.0.0.1", port: 0, onListen() {} },
      (request) => this.handle(request),
    );
  }

  get api(): string {
    return `http://127.0.0.1:${this.server.addr.port}/api`;
  }

  id(): string {
    return String(++this.lastId);
  }

  async close(): Promise<void> {
    this.socket?.close();
    await this.server.shutdown();
  }

  /** Resolves with the first request, at or after `from`, that matches. */
  async waitFor(
    matches: (sent: Sent) => boolean,
    from = 0,
    timeoutMs = 20_000,
  ): Promise<Sent> {
    const deadline = Date.now() + timeoutMs;
    while (true) {
      const found = this.sent.slice(from).find(matches);
      if (found) return found;
      const left = deadline - Date.now();
      if (left <= 0) throw new Error("Timed out waiting for the bot");
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        new Promise<void>((resolve) => this.waiters.push(resolve)),
        new Promise<void>((resolve) => timer = setTimeout(resolve, left)),
      ]);
      clearTimeout(timer);
    }
  }

  private member(): Json {
    return {
      user: { id: IDS.user, username: "you", discriminator: "0", avatar: null },
      roles: [],
      joined_at: new Date().toISOString(),
      deaf: false,
      mute: false,
      flags: 0,
      permissions: "0",
    };
  }

  private interaction(channelId: string, extra: Json): string {
    const id = this.id();
    this.dispatch("INTERACTION_CREATE", {
      id,
      token: `demo-${id}`,
      application_id: IDS.app,
      version: 1,
      guild_id: IDS.guild,
      channel_id: channelId,
      channel: this.channels.get(channelId),
      member: this.member(),
      locale: "ja",
      entitlements: [],
      authorizing_integration_owners: {},
      attachment_size_limit: 10_000_000,
      ...extra,
    });
    return id;
  }

  command(channelId: string, name: string, options: Json[] = []): string {
    return this.interaction(channelId, {
      type: 2,
      data: { id: this.id(), name, type: 1, options },
    });
  }

  click(channelId: string, messageId: string, customId: string): string {
    return this.interaction(channelId, {
      type: 3,
      message: this.messages.get(messageId),
      data: { custom_id: customId, component_type: 2 },
    });
  }

  say(channelId: string, content: string): string {
    const message = this.message(channelId, { content }, {
      id: IDS.user,
      username: "you",
      discriminator: "0",
      avatar: null,
    });
    const { user: _user, ...member } = this.member();
    this.dispatch("MESSAGE_CREATE", {
      ...message,
      guild_id: IDS.guild,
      member,
    });
    return message.id as string;
  }

  private message(channelId: string, body: Json, author?: Json): Json {
    const message = {
      id: this.id(),
      channel_id: channelId,
      type: 0,
      content: "",
      timestamp: new Date().toISOString(),
      edited_timestamp: null,
      tts: false,
      mention_everyone: false,
      mentions: [],
      mention_roles: [],
      attachments: [],
      embeds: [],
      pinned: false,
      components: [],
      ...body,
      author: author ?? {
        id: IDS.app,
        username: "codex",
        discriminator: "0",
        avatar: null,
        bot: true,
      },
    };
    this.messages.set(message.id, message);
    return message;
  }

  private dispatch(t: string, d: Json) {
    this.socket?.send(JSON.stringify({ op: 0, t, s: ++this.sequence, d }));
  }

  private gateway(request: Request): Response {
    const { socket, response } = Deno.upgradeWebSocket(request);
    this.socket = socket;
    socket.onopen = () =>
      socket.send(JSON.stringify({ op: 10, d: { heartbeat_interval: 41250 } }));
    socket.onmessage = ({ data }) => {
      const packet = JSON.parse(
        typeof data === "string" ? data : new TextDecoder().decode(data),
      );
      if (packet.op === 1) socket.send(JSON.stringify({ op: 11 }));
      if (packet.op !== 2) return;
      if (this.options.failure === "intents") {
        socket.close(4014, "Disallowed intent(s).");
        return;
      }
      const guilds = this.options.noGuild ? [] : [IDS.guild];
      this.dispatch("READY", {
        v: 10,
        user: {
          id: IDS.app,
          username: "codex",
          discriminator: "0",
          avatar: null,
          bot: true,
        },
        guilds: guilds.map((id) => ({ id, unavailable: true })),
        session_id: "demo",
        resume_gateway_url: this.api.replace("http", "ws"),
        application: { id: IDS.app, flags: 0 },
      });
      for (const id of guilds) {
        this.dispatch("GUILD_CREATE", {
          id,
          name: "demo",
          owner_id: IDS.user,
          roles: [{
            id,
            name: "@everyone",
            permissions: "0",
            position: 0,
            color: 0,
            colors: { primary_color: 0 },
          }],
          emojis: [],
          stickers: [],
          features: [],
          channels: [...this.channels.values()],
          threads: [],
          members: [],
          presences: [],
          voice_states: [],
          stage_instances: [],
          guild_scheduled_events: [],
          soundboard_sounds: [],
          member_count: 2,
          joined_at: new Date().toISOString(),
        });
      }
    };
    return response;
  }

  private record(kind: Sent["kind"], target: string, body: Json) {
    this.sent.push({ kind, target, body, at: Date.now() - this.started });
    for (const resolve of this.waiters.splice(0)) resolve();
  }

  private async body(request: Request): Promise<Json> {
    const text = await request.text();
    return text ? JSON.parse(text) : {};
  }

  private async handle(request: Request): Promise<Response> {
    if (request.headers.get("upgrade") === "websocket") {
      return this.gateway(request);
    }
    const path = decodeURIComponent(new URL(request.url).pathname)
      .replace(/^\/api(\/v\d+)?/, "");
    const route = `${request.method} ${path}`;
    const body = await this.body(request);
    let match: RegExpMatchArray | null;

    if (route === "GET /gateway/bot") {
      if (this.options.failure === "token") {
        return Response.json({ message: "401: Unauthorized", code: 0 }, {
          status: 401,
        });
      }
      return Response.json({
        url: this.api.replace("http", "ws"),
        shards: 1,
        session_start_limit: {
          total: 1000,
          remaining: 1000,
          reset_after: 0,
          max_concurrency: 1,
        },
      });
    }
    if (/^POST \/applications\/\d+\/commands$/.test(route)) {
      this.record("command", IDS.app, body);
      return Response.json({ ...body, id: this.id() });
    }
    if (
      (match = route.match(/^POST \/interactions\/(\d+)\/[^/]+\/callback$/))
    ) {
      // Type 5 only says "thinking…"; the text follows as an edit.
      if (body.type !== 5) this.record("reply", match[1], body.data as Json);
      return new Response(null, { status: 204 });
    }
    if (
      (match = route.match(
        /^PATCH \/webhooks\/\d+\/demo-(\d+)\/messages\/@original$/,
      ))
    ) {
      this.record("reply", match[1], body);
      return Response.json(this.message(IDS.channel, body));
    }
    if ((match = route.match(/^POST \/channels\/(\d+)\/threads$/))) {
      const thread = {
        id: this.id(),
        type: 11,
        guild_id: IDS.guild,
        parent_id: match[1],
        owner_id: IDS.app,
        name: body.name,
        message_count: 0,
        member_count: 1,
        thread_metadata: {
          archived: false,
          auto_archive_duration: 10080,
          archive_timestamp: new Date().toISOString(),
          locked: false,
        },
      };
      this.channels.set(thread.id, thread);
      this.record("thread", thread.id, body);
      this.dispatch("THREAD_CREATE", { ...thread, newly_created: true });
      return Response.json(thread);
    }
    if ((match = route.match(/^POST \/channels\/(\d+)\/messages$/))) {
      const message = this.message(match[1], body);
      this.record("message", match[1], { ...body, id: message.id });
      return Response.json(message);
    }
    if ((match = route.match(/^PATCH \/channels\/\d+\/messages\/(\d+)$/))) {
      const message = { ...this.messages.get(match[1]), ...body };
      this.messages.set(match[1], message);
      this.record("edit", match[1], body);
      return Response.json(message);
    }
    if (
      (match = route.match(
        /^(PUT|DELETE) \/channels\/(\d+)\/messages\/(\d+)\/reactions\/([^/]+)\/.+$/,
      ))
    ) {
      const [, method, channelId, messageId, emoji] = match;
      this.record(method === "PUT" ? "react" : "unreact", messageId, { emoji });
      this.dispatch(
        method === "PUT" ? "MESSAGE_REACTION_ADD" : "MESSAGE_REACTION_REMOVE",
        {
          user_id: IDS.app,
          channel_id: channelId,
          message_id: messageId,
          guild_id: IDS.guild,
          emoji: { id: null, name: emoji },
          burst: false,
          type: 0,
        },
      );
      return new Response(null, { status: 204 });
    }
    if ((match = route.match(/^PATCH \/channels\/(\d+)$/))) {
      const channel = { ...this.channels.get(match[1]), ...body };
      this.channels.set(match[1], channel);
      this.record("channel", match[1], body);
      this.dispatch("THREAD_UPDATE", channel);
      return Response.json(channel);
    }
    if (/^POST \/channels\/\d+\/typing$/.test(route)) {
      return new Response(null, { status: 204 });
    }
    console.error(`demo server: unhandled ${route}`);
    return Response.json({ message: "Not Found", code: 0 }, { status: 404 });
  }
}
