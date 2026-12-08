/**
 * Telegram side of the bot: commands and button taps.
 *
 * The bot runs with Telegram's privacy mode ON and does not need admin rights.
 * It only receives:
 *  - commands addressed to it (e.g. /draw@YourBot, or plain /draw when it was
 *    the last bot to post in the group), and
 *  - taps on its own buttons.
 */
import { Bot, type Api, type Context } from "grammy";
import type { BotFullInfo, InlineKeyboardMarkup } from "grammy/types";
import {
  closedRaffleText,
  drawAnnouncement,
  drawMenuKeyboard,
  cancelMenuKeyboard,
  helpText,
  openKeyboard,
  POPUP,
  raffleText,
  REPLY,
  rerollAnnouncement,
} from "./messages";
import { canManage, RaffleService, type Raffle } from "./raffle";

export interface BotOptions {
  service: RaffleService;
  retentionDays: number;
  /** Supplying this skips the getMe call at start-up (used in tests). */
  botInfo?: BotFullInfo;
}

const GROUP_TYPES: ("group" | "supergroup")[] = ["group", "supergroup"];
const HTML = { parse_mode: "HTML" as const };

/** The bot's @username (always set for bots; the fallback only satisfies the type checker). */
const botName = (ctx: Context) => ctx.me.username ?? "this_bot";

type KeyboardKind = "open" | "draw-menu" | "cancel-menu";

function keyboardFor(kind: KeyboardKind, raffleId: number, count: number) {
  if (kind === "draw-menu") return drawMenuKeyboard(raffleId, count);
  if (kind === "cancel-menu") return cancelMenuKeyboard(raffleId, count);
  return openKeyboard(raffleId, count);
}

/** Works out which set of buttons a raffle message is currently showing. */
function currentKeyboardKind(markup: InlineKeyboardMarkup | undefined): KeyboardKind {
  const data = (markup?.inline_keyboard ?? []).flat().map((b) => ("callback_data" in b ? b.callback_data : ""));
  if (data.some((d) => d?.startsWith("d:"))) return "draw-menu";
  if (data.some((d) => d?.startsWith("c:"))) return "cancel-menu";
  return "open";
}

/** Edits the raffle message, ignoring harmless failures (message deleted, unchanged, rate-limited). */
async function editRaffleMessage(api: Api, raffle: Raffle, text: string, keyboard?: ReturnType<typeof openKeyboard>) {
  if (raffle.messageId === null) return;
  try {
    await api.editMessageText(raffle.chatId, raffle.messageId, text, {
      ...HTML,
      reply_markup: keyboard ?? { inline_keyboard: [] },
    });
  } catch (error) {
    console.warn("Could not edit raffle message", raffle.id, String(error));
  }
}

/** True if the sender is the raffle organizer or a group admin (no admin rights needed for this check). */
async function isAllowed(ctx: Context, raffle: Raffle): Promise<boolean> {
  // Anonymous group admins post "as the group"; only admins can do that.
  if (ctx.message?.sender_chat?.id === raffle.chatId) return true;
  const userId = ctx.from?.id;
  if (userId === undefined) return false;
  if (userId === raffle.organizerId) return true;
  // getChatAdministrators works without the bot being an admin
  // (getChatMember is only guaranteed for admins, so it is not used).
  const admins = await ctx.api.getChatAdministrators(raffle.chatId);
  return canManage(
    raffle,
    userId,
    admins.map((a) => a.user.id),
  );
}

function parsePositiveInt(text: string): number | null | "invalid" {
  const trimmed = text.trim();
  if (trimmed === "") return null;
  if (!/^\d{1,3}$/.test(trimmed)) return "invalid";
  return Number(trimmed);
}

export function createBot(token: string, options: BotOptions): Bot {
  const { service, retentionDays } = options;
  const bot = new Bot(token, options.botInfo ? { botInfo: options.botInfo } : undefined);
  const groups = bot.chatType(GROUP_TYPES);

  // ---- Shared actions (used by both commands and buttons) ----

  async function performDraw(ctx: Context, raffle: Raffle, count: number): Promise<string | null> {
    const result = await service.draw(raffle.id, count);
    if (!result.ok) {
      if (result.reason === "no_entries") return REPLY.noEntries;
      if (result.reason === "bad_count") return REPLY.badCount;
      if (result.reason === "in_progress") return REPLY.busy;
      return REPLY.noOpenRaffle;
    }
    await editRaffleMessage(ctx.api, result.raffle, closedRaffleText(result.raffle, result.entrantCount, "drawn"));
    await ctx.api.sendMessage(raffle.chatId, drawAnnouncement(result.raffle, result.winners, result.entrantCount), {
      ...HTML,
      ...(raffle.messageId ? { reply_parameters: { message_id: raffle.messageId, allow_sending_without_reply: true } } : {}),
    });
    return null;
  }

  async function performCancel(ctx: Context, raffle: Raffle): Promise<string | null> {
    const result = await service.cancel(raffle.id);
    if (!result.ok) return REPLY.noOpenRaffle;
    const count = await service.countEntries(raffle.id);
    await editRaffleMessage(ctx.api, result.raffle, closedRaffleText(result.raffle, count, "cancelled"));
    await ctx.api.sendMessage(raffle.chatId, REPLY.cancelled(result.raffle), HTML);
    return null;
  }

  // ---- Group upgraded to a supergroup (it gets a new chat ID) ----
  // Telegram posts a service message in both the old group and the new supergroup;
  // bots receive service messages even with privacy mode on. Either one moves the raffles.

  bot.on("message:migrate_to_chat_id", async (ctx) => {
    const moved = await service.migrateChat(ctx.chat.id, ctx.message.migrate_to_chat_id);
    console.log(`group ${ctx.chat.id} became supergroup ${ctx.message.migrate_to_chat_id}; moved ${moved} raffle(s)`);
  });

  bot.on("message:migrate_from_chat_id", async (ctx) => {
    const moved = await service.migrateChat(ctx.message.migrate_from_chat_id, ctx.chat.id);
    console.log(`supergroup ${ctx.chat.id} came from group ${ctx.message.migrate_from_chat_id}; moved ${moved} raffle(s)`);
  });

  // ---- Private chat: explain how to use the bot ----

  bot.chatType("private").command(["start", "help"], async (ctx) => {
    await ctx.reply(`${helpText(botName(ctx), retentionDays)}\n\n${REPLY.groupsOnly}`, HTML);
  });

  // ---- Group commands ----

  groups.command(["help", "start"], async (ctx) => {
    await ctx.reply(helpText(botName(ctx), retentionDays), HTML);
  });

  groups.command("raffle", async (ctx) => {
    const prize = ctx.match.trim();
    if (!prize) return void (await ctx.reply(REPLY.needPrize(botName(ctx)), HTML));

    const anonymousAdmin = ctx.message?.sender_chat?.id === ctx.chat.id;
    const organizerName = anonymousAdmin ? "the group admins" : ctx.from?.first_name || "the organizer";
    const started = await service.start({
      chatId: ctx.chat.id,
      organizerId: ctx.from?.id ?? 0,
      organizerName,
      prize,
    });
    if (!started.ok) return void (await ctx.reply(REPLY.alreadyActive));

    const raffle = started.raffle;
    try {
      const sent = await ctx.reply(raffleText(raffle, 0), { ...HTML, reply_markup: openKeyboard(raffle.id, 0) });
      await service.setMessageId(raffle.id, sent.message_id);
    } catch (error) {
      // If the message can't be posted, don't leave an invisible raffle blocking the group.
      await service.cancel(raffle.id);
      throw error;
    }
  });

  groups.command("draw", async (ctx) => {
    const raffle = await service.getActiveRaffle(ctx.chat.id);
    if (!raffle) return void (await ctx.reply(REPLY.noOpenRaffle));
    if (!(await isAllowed(ctx, raffle))) return void (await ctx.reply(REPLY.notAllowed));
    const count = parsePositiveInt(ctx.match);
    if (count === "invalid") return void (await ctx.reply(REPLY.badCount));
    const problem = await performDraw(ctx, raffle, count ?? 1);
    if (problem) await ctx.reply(problem);
  });

  groups.command("reroll", async (ctx) => {
    const raffle = await service.getLatestDrawnRaffle(ctx.chat.id);
    if (!raffle) return void (await ctx.reply(REPLY.noDrawnRaffle));
    if (!(await isAllowed(ctx, raffle))) return void (await ctx.reply(REPLY.notAllowed));
    const position = parsePositiveInt(ctx.match);
    if (position === "invalid") return void (await ctx.reply(REPLY.badPosition(await service.listWinners(raffle.id)), HTML));

    const result = await service.reroll(raffle.id, position ?? undefined);
    if (result.ok) {
      await ctx.reply(rerollAnnouncement(result.raffle, result.replaced, result.newWinner, result.winners), HTML);
    } else if (result.reason === "choose_position") {
      await ctx.reply(REPLY.choosePosition(botName(ctx), result.winners ?? []), HTML);
    } else if (result.reason === "bad_position") {
      await ctx.reply(REPLY.badPosition(result.winners ?? []), HTML);
    } else if (result.reason === "no_one_left") {
      await ctx.reply(REPLY.noOneLeft);
    } else {
      await ctx.reply(REPLY.noDrawnRaffle);
    }
  });

  groups.command("cancel", async (ctx) => {
    const raffle = await service.getActiveRaffle(ctx.chat.id);
    if (!raffle) return void (await ctx.reply(REPLY.noOpenRaffle));
    if (!(await isAllowed(ctx, raffle))) return void (await ctx.reply(REPLY.notAllowed));
    const problem = await performCancel(ctx, raffle);
    if (problem) await ctx.reply(problem);
  });

  // ---- Button taps ----
  // Button data looks like "e:12" (enter raffle 12), "dm:12" (show draw menu),
  // "d:12:3" (draw 3 winners), "cm:12" (show cancel menu), "c:12" (confirm cancel), "b:12" (back).

  bot.callbackQuery(/^(e|dm|cm|c|b):(\d+)$|^d:(\d+):(\d+)$/, async (ctx) => {
    const m = ctx.match;
    const action = m[1] ?? "d";
    const raffleId = Number(m[2] ?? m[3]);
    const drawCount = m[4] ? Number(m[4]) : 1;

    const raffle = await service.getRaffle(raffleId);
    if (!raffle) return void (await ctx.answerCallbackQuery({ text: POPUP.notFound }));
    // Button data can be forged by modified clients, so check the button really is on this raffle's group message.
    const tapped = ctx.callbackQuery.message;
    if (tapped?.chat.id !== raffle.chatId) {
      return void (await ctx.answerCallbackQuery({ text: POPUP.wrongChat, show_alert: true }));
    }
    // The raffle message can get a new ID (e.g. when the group is upgraded); follow it.
    if (raffle.messageId !== tapped.message_id) {
      await service.setMessageId(raffle.id, tapped.message_id);
      raffle.messageId = tapped.message_id;
    }

    if (action === "e") {
      const from = ctx.callbackQuery.from;
      const result = await service.enter(raffle.id, {
        userId: from.id,
        firstName: from.first_name,
        username: from.username ?? null,
      });
      if (result.result === "entered") {
        await ctx.answerCallbackQuery({ text: POPUP.entered });
        const kind = currentKeyboardKind(ctx.callbackQuery.message?.reply_markup);
        await editRaffleMessage(ctx.api, raffle, raffleText(raffle, result.count), keyboardFor(kind, raffle.id, result.count));
      } else if (result.result === "already_entered") {
        await ctx.answerCallbackQuery({ text: POPUP.alreadyEntered, show_alert: true });
      } else {
        await ctx.answerCallbackQuery({ text: result.result === "closed" ? POPUP.closed : POPUP.notFound });
      }
      return;
    }

    // Everything else is for the organizer or an admin only.
    if (raffle.status !== "open") return void (await ctx.answerCallbackQuery({ text: POPUP.closed }));
    if (!(await isAllowed(ctx, raffle))) {
      return void (await ctx.answerCallbackQuery({ text: POPUP.notAllowed, show_alert: true }));
    }

    const count = await service.countEntries(raffle.id);
    if (action === "dm" || action === "cm" || action === "b") {
      await ctx.answerCallbackQuery();
      const kind: KeyboardKind = action === "dm" ? "draw-menu" : action === "cm" ? "cancel-menu" : "open";
      await editRaffleMessage(ctx.api, raffle, raffleText(raffle, count), keyboardFor(kind, raffle.id, count));
      return;
    }

    if (action === "c") {
      await ctx.answerCallbackQuery();
      const problem = await performCancel(ctx, raffle);
      if (problem) await ctx.api.sendMessage(raffle.chatId, problem);
      return;
    }

    // action "d": draw
    if (count === 0) return void (await ctx.answerCallbackQuery({ text: POPUP.noEntries, show_alert: true }));
    await ctx.answerCallbackQuery();
    const problem = await performDraw(ctx, raffle, drawCount);
    if (problem) await ctx.api.sendMessage(raffle.chatId, problem);
  });

  // Any other button (e.g. from an old version of the bot).
  bot.on("callback_query:data", (ctx) => ctx.answerCallbackQuery({ text: POPUP.notFound }));

  bot.catch((err) => {
    console.error("Error while handling update", err.ctx.update.update_id, err.error);
  });

  return bot;
}

/** Commands shown in Telegram's "/" menu inside groups. */
export const GROUP_COMMANDS = [
  { command: "raffle", description: "Start a raffle: /raffle <prize>" },
  { command: "draw", description: "Close entries and draw winner(s): /draw [number]" },
  { command: "reroll", description: "Replace a winner who didn't respond: /reroll [winner number]" },
  { command: "cancel", description: "Cancel the open raffle" },
  { command: "help", description: "How this raffle bot works" },
];
