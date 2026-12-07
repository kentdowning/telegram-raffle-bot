/**
 * Cloudflare Worker entry point.
 *
 *   POST /webhook   Telegram sends updates here (checked with WEBHOOK_SECRET).
 *   GET  /setup?key=WEBHOOK_SECRET
 *                   One-time setup: registers the webhook and the command menu with Telegram.
 *   GET  /          Health check.
 *
 * Secrets (set in the Cloudflare dashboard, or in .env for local testing):
 *   BOT_TOKEN       from @BotFather
 *   WEBHOOK_SECRET  a long random string you choose
 */
import { webhookCallback, type Bot } from "grammy";
import { createBot, GROUP_COMMANDS } from "./bot";
import { RaffleService } from "./raffle";

export interface Env {
  DB: D1Database;
  BOT_TOKEN: string;
  WEBHOOK_SECRET: string;
  RETENTION_DAYS?: string;
  OPEN_RAFFLE_MAX_DAYS?: string;
}

const ALLOWED_UPDATES = ["message", "callback_query"] as const;

function numberSetting(value: string | undefined, fallback: number): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function makeService(env: Env): RaffleService {
  return new RaffleService(env.DB, {
    retentionDays: numberSetting(env.RETENTION_DAYS, 14),
    openRaffleMaxDays: numberSetting(env.OPEN_RAFFLE_MAX_DAYS, 60),
  });
}

// Reuse the bot between requests handled by the same Worker instance.
let cached: { token: string; db: D1Database; handler: (req: Request) => Promise<Response>; bot: Bot } | undefined;

function getHandler(env: Env) {
  if (!cached || cached.token !== env.BOT_TOKEN || cached.db !== env.DB) {
    const bot = createBot(env.BOT_TOKEN, {
      service: makeService(env),
      retentionDays: numberSetting(env.RETENTION_DAYS, 14),
    });
    const handler = webhookCallback(bot, "cloudflare-mod", { secretToken: env.WEBHOOK_SECRET });
    cached = { token: env.BOT_TOKEN, db: env.DB, handler, bot };
  }
  return cached;
}

/** Compares two strings without revealing where they differ through timing. */
function safeEqual(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const x = enc.encode(a);
  const y = enc.encode(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}

function configProblem(env: Env): string | null {
  if (!env.BOT_TOKEN) return "BOT_TOKEN secret is not set.";
  if (!env.WEBHOOK_SECRET) return "WEBHOOK_SECRET secret is not set.";
  if (!/^[A-Za-z0-9_-]{16,256}$/.test(env.WEBHOOK_SECRET)) {
    return "WEBHOOK_SECRET must be 16-256 characters using only letters, digits, _ and -.";
  }
  return null;
}

async function setup(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  if (!safeEqual(url.searchParams.get("key") ?? "", env.WEBHOOK_SECRET)) {
    return new Response("Wrong or missing key.", { status: 403 });
  }
  const { bot } = getHandler(env);
  const webhookUrl = `${url.origin}/webhook`;
  await bot.api.setWebhook(webhookUrl, {
    secret_token: env.WEBHOOK_SECRET,
    allowed_updates: [...ALLOWED_UPDATES],
  });
  await bot.api.setMyCommands(GROUP_COMMANDS, { scope: { type: "all_group_chats" } });
  await bot.api.setMyCommands([{ command: "help", description: "How this raffle bot works" }], {
    scope: { type: "all_private_chats" },
  });
  const me = await bot.api.getMe();
  const info = await bot.api.getWebhookInfo();
  return Response.json({
    ok: true,
    message: `Setup complete. @${me.username} will now receive updates at ${webhookUrl}.`,
    bot_username: me.username,
    privacy_mode_on: !me.can_read_all_group_messages,
    webhook_url: info.url,
    pending_updates: info.pending_update_count,
  });
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const problem = configProblem(env);

    if (url.pathname === "/webhook" && request.method === "POST") {
      if (problem) return new Response(problem, { status: 500 });
      // Reject anything that doesn't carry the secret Telegram was given in /setup,
      // before doing any other work.
      if (!safeEqual(request.headers.get("X-Telegram-Bot-Api-Secret-Token") ?? "", env.WEBHOOK_SECRET)) {
        return new Response("Unauthorized", { status: 401 });
      }
      // Privacy clean-up runs in the background after each update.
      ctx.waitUntil(makeService(env).cleanup().catch((e) => console.error("cleanup failed", e)));
      return getHandler(env).handler(request);
    }

    if (url.pathname === "/setup" && request.method === "GET") {
      if (problem) return new Response(problem, { status: 500 });
      try {
        return await setup(request, env);
      } catch (error) {
        return new Response(`Setup failed: ${String(error)}`, { status: 502 });
      }
    }

    if (url.pathname === "/") {
      return new Response(problem ? `Raffle bot is running, but: ${problem}` : "Raffle bot is running.", {
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    }

    return new Response("Not found", { status: 404 });
  },

  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(makeService(env).cleanup().then((n) => console.log(`cleanup deleted ${n} raffle(s)`)));
  },
} satisfies ExportedHandler<Env>;
