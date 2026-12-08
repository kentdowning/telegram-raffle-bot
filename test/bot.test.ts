/**
 * End-to-end tests of the Telegram handlers with a fake Telegram API.
 * Updates are fed in the same shape Telegram sends them, and every call the
 * bot makes to Telegram is recorded instead of being sent.
 */
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { Update } from "grammy/types";
import { createBot } from "../src/bot";
import { RaffleService } from "../src/raffle";

const db = (env as unknown as { DB: D1Database }).DB;
const BOT_USERNAME = "test_raffle_bot";
const botInfo = {
  id: 999,
  is_bot: true as const,
  first_name: "Raffle",
  username: BOT_USERNAME,
  can_join_groups: true,
  can_read_all_group_messages: false,
  supports_inline_queries: false,
} as unknown as Parameters<typeof createBot>[1]["botInfo"];

type Call = { method: string; payload: Record<string, unknown> };

let chatCounter = -5000;
let updateId = 1;

const ORGANIZER = { id: 1, is_bot: false, first_name: "Olivia", username: "olivia" };
const ADMIN = { id: 2, is_bot: false, first_name: "Ada", username: "ada" };
const MEMBER = { id: 3, is_bot: false, first_name: "Max" };
const MEMBER2 = { id: 4, is_bot: false, first_name: "Mia", username: "mia" };

function harness(options: { admins?: number[] } = {}) {
  const chatId = --chatCounter;
  const calls: Call[] = [];
  let messageId = 100;
  const service = new RaffleService(db);
  const bot = createBot("123456:TEST-TOKEN-NOT-REAL", { service, retentionDays: 14, botInfo });

  bot.api.config.use(async (_prev, method, payload) => {
    calls.push({ method, payload: payload as Record<string, unknown> });
    let result: unknown = true;
    if (method === "sendMessage") {
      result = { message_id: ++messageId, date: 0, chat: { id: chatId, type: "supergroup", title: "Test" }, text: "" };
    } else if (method === "getChatAdministrators") {
      result = (options.admins ?? [ADMIN.id]).map((id) => ({
        status: "administrator",
        user: { id, is_bot: false, first_name: `Admin${id}` },
      }));
    }
    return { ok: true, result } as never;
  });

  const chat = { id: chatId, type: "supergroup" as const, title: "Test group" };

  async function command(from: typeof ORGANIZER | typeof MEMBER, text: string, extra: Record<string, unknown> = {}) {
    const commandLength = text.split(" ")[0]!.length;
    const update = {
      update_id: updateId++,
      message: {
        message_id: ++messageId,
        date: 0,
        chat,
        from,
        text,
        entities: [{ type: "bot_command", offset: 0, length: commandLength }],
        ...extra,
      },
    } as unknown as Update;
    await bot.handleUpdate(update);
  }

  async function tap(from: typeof ORGANIZER | typeof MEMBER, data: string, onChatId = chatId, markup?: unknown) {
    const raffleMessage = calls.find((c) => c.method === "sendMessage" && JSON.stringify(c.payload).includes("Raffle!"));
    const update = {
      update_id: updateId++,
      callback_query: {
        id: `cb${updateId}`,
        from,
        chat_instance: "x",
        data,
        message: {
          message_id: 101,
          date: 0,
          chat: { ...chat, id: onChatId },
          text: "Raffle",
          reply_markup: markup ?? (raffleMessage?.payload.reply_markup as unknown),
        },
      },
    } as unknown as Update;
    await bot.handleUpdate(update);
  }

  const last = (method: string) => [...calls].reverse().find((c) => c.method === method);
  const textOf = (c?: Call) => String(c?.payload.text ?? "");

  return { bot, service, calls, chatId, command, tap, last, textOf, clear: () => (calls.length = 0) };
}

async function startedRaffle(h: ReturnType<typeof harness>) {
  await h.command(ORGANIZER, `/raffle@${BOT_USERNAME} Signed poster`);
  const raffle = await h.service.getActiveRaffle(h.chatId);
  if (!raffle) throw new Error("raffle not started");
  return raffle;
}

describe("/raffle", () => {
  it("posts the raffle message with an Enter button and remembers it", async () => {
    const h = harness();
    const raffle = await startedRaffle(h);
    const sent = h.last("sendMessage");
    expect(h.textOf(sent)).toContain("Signed poster");
    expect(h.textOf(sent)).toContain("Entrants so far: <b>0</b>");
    expect(JSON.stringify(sent?.payload.reply_markup)).toContain(`"callback_data":"e:${raffle.id}"`);
    expect(raffle.messageId).not.toBeNull();
    expect(raffle.organizerId).toBe(ORGANIZER.id);
  });

  it("asks for a prize if none is given", async () => {
    const h = harness();
    await h.command(ORGANIZER, `/raffle@${BOT_USERNAME}`);
    expect(h.textOf(h.last("sendMessage"))).toContain("Please add the prize");
    expect(await h.service.getActiveRaffle(h.chatId)).toBeNull();
  });

  it("refuses a second raffle in the same group", async () => {
    const h = harness();
    await startedRaffle(h);
    await h.command(MEMBER, `/raffle@${BOT_USERNAME} Another prize`);
    expect(h.textOf(h.last("sendMessage"))).toContain("already an open raffle");
  });

  it("ignores commands addressed to a different bot", async () => {
    const h = harness();
    await h.command(ORGANIZER, "/raffle@some_other_bot Prize");
    expect(h.calls).toHaveLength(0);
  });

  it("escapes HTML in the prize text", async () => {
    const h = harness();
    await h.command(ORGANIZER, `/raffle@${BOT_USERNAME} <b>Tickets</b> & more`);
    expect(h.textOf(h.last("sendMessage"))).toContain("&lt;b&gt;Tickets&lt;/b&gt; &amp; more");
  });
});

describe("Enter button", () => {
  it("enters once, updates the count, and shows a popup on repeat taps", async () => {
    const h = harness();
    const raffle = await startedRaffle(h);
    h.clear();

    await h.tap(MEMBER, `e:${raffle.id}`);
    expect(h.last("answerCallbackQuery")?.payload.text).toBe("You're in! Good luck 🍀");
    const edit = h.last("editMessageText");
    expect(h.textOf(edit)).toContain("Entrants so far: <b>1</b>");
    expect(JSON.stringify(edit?.payload.reply_markup)).toContain("Enter (1)");

    h.clear();
    await h.tap(MEMBER, `e:${raffle.id}`);
    expect(h.last("answerCallbackQuery")?.payload).toMatchObject({ text: "You're already entered.", show_alert: true });
    expect(h.last("editMessageText")).toBeUndefined(); // nothing posted or edited in the chat
    expect(h.last("sendMessage")).toBeUndefined();
    expect(await h.service.countEntries(raffle.id)).toBe(1);
  });

  it("stores only user ID, first name and username", async () => {
    const h = harness();
    const raffle = await startedRaffle(h);
    await h.tap(MEMBER2, `e:${raffle.id}`);
    const row = await db.prepare("SELECT * FROM entries WHERE raffle_id = ?").bind(raffle.id).first();
    expect(Object.keys(row ?? {}).sort()).toEqual(["entered_at", "first_name", "raffle_id", "user_id", "username"]);
    expect(row).toMatchObject({ user_id: MEMBER2.id, first_name: "Mia", username: "mia" });
  });

  it("rejects a button tap that claims to be from another group's raffle", async () => {
    const h = harness();
    const raffle = await startedRaffle(h);
    await h.tap(MEMBER, `e:${raffle.id}`, -1);
    expect(h.last("answerCallbackQuery")?.payload.text).toContain("doesn't belong");
    expect(await h.service.countEntries(raffle.id)).toBe(0);
  });
});

describe("organizer-only actions", () => {
  it("refuses /draw from an ordinary member", async () => {
    const h = harness();
    const raffle = await startedRaffle(h);
    await h.tap(MEMBER, `e:${raffle.id}`);
    await h.command(MEMBER, `/draw@${BOT_USERNAME}`);
    expect(h.textOf(h.last("sendMessage"))).toContain("only the person who started this raffle or a group admin");
    expect((await h.service.getRaffle(raffle.id))?.status).toBe("open");
  });

  it("refuses the Draw and Cancel buttons from an ordinary member with a private popup", async () => {
    const h = harness();
    const raffle = await startedRaffle(h);
    for (const data of [`dm:${raffle.id}`, `d:${raffle.id}:1`, `cm:${raffle.id}`, `c:${raffle.id}`]) {
      h.clear();
      await h.tap(MEMBER, data);
      expect(h.last("answerCallbackQuery")?.payload).toMatchObject({
        text: "Only the person who started the raffle or a group admin can do that.",
        show_alert: true,
      });
      expect(h.last("sendMessage")).toBeUndefined();
    }
    expect((await h.service.getRaffle(raffle.id))?.status).toBe("open");
  });

  it("refuses /reroll and /cancel from an ordinary member", async () => {
    const h = harness();
    const raffle = await startedRaffle(h);
    await h.command(MEMBER, `/cancel@${BOT_USERNAME}`);
    expect(h.textOf(h.last("sendMessage"))).toContain("Sorry, only");
    await h.tap(MEMBER, `e:${raffle.id}`);
    await h.command(ORGANIZER, `/draw@${BOT_USERNAME}`);
    h.clear();
    await h.command(MEMBER, `/reroll@${BOT_USERNAME}`);
    expect(h.textOf(h.last("sendMessage"))).toContain("Sorry, only");
  });

  it("lets a group admin who didn't start the raffle draw it", async () => {
    const h = harness({ admins: [ADMIN.id] });
    const raffle = await startedRaffle(h);
    await h.tap(MEMBER, `e:${raffle.id}`);
    await h.command(ADMIN, `/draw@${BOT_USERNAME}`);
    expect((await h.service.getRaffle(raffle.id))?.status).toBe("drawn");
  });

  it("lets an anonymous admin (posting as the group) draw", async () => {
    const h = harness({ admins: [] });
    const raffle = await startedRaffle(h);
    await h.tap(MEMBER, `e:${raffle.id}`);
    const anon = { id: 1087968824, is_bot: true, first_name: "Group", username: "GroupAnonymousBot" };
    await h.command(anon as typeof ORGANIZER, `/draw@${BOT_USERNAME}`, {
      sender_chat: { id: h.chatId, type: "supergroup", title: "Test group" },
    });
    expect((await h.service.getRaffle(raffle.id))?.status).toBe("drawn");
  });
});

describe("drawing", () => {
  it("announces the number of entrants and tags the winner", async () => {
    const h = harness();
    const raffle = await startedRaffle(h);
    await h.tap(MEMBER, `e:${raffle.id}`);
    await h.tap(MEMBER2, `e:${raffle.id}`);
    h.clear();

    await h.command(ORGANIZER, `/draw@${BOT_USERNAME}`);
    const announcement = h.textOf(h.last("sendMessage"));
    expect(announcement).toContain("2 people entered");
    expect(announcement).toMatch(/tg:\/\/user\?id=(3|4)/);
    // The raffle message is closed and its buttons removed.
    const edit = h.last("editMessageText");
    expect(h.textOf(edit)).toContain("entries closed");
    expect(edit?.payload.reply_markup).toEqual({ inline_keyboard: [] });
  });

  it("also understands plain /draw (when it reaches the bot) and a winner count", async () => {
    const h = harness();
    const raffle = await startedRaffle(h);
    for (const m of [MEMBER, MEMBER2, ADMIN]) await h.tap(m, `e:${raffle.id}`);
    await h.command(ORGANIZER, "/draw 2");
    const announcement = h.textOf(h.last("sendMessage"));
    expect(announcement).toContain("The winners are:");
    expect((await h.service.listWinners(raffle.id)).length).toBe(2);
  });

  it("draws via the buttons: Draw opens a menu, then Draw 2 draws", async () => {
    const h = harness();
    const raffle = await startedRaffle(h);
    for (const m of [MEMBER, MEMBER2, ADMIN]) await h.tap(m, `e:${raffle.id}`);
    h.clear();
    await h.tap(ORGANIZER, `dm:${raffle.id}`);
    expect(JSON.stringify(h.last("editMessageText")?.payload.reply_markup)).toContain(`d:${raffle.id}:2`);
    expect((await h.service.getRaffle(raffle.id))?.status).toBe("open"); // menu only, no draw yet

    await h.tap(ORGANIZER, `d:${raffle.id}:2`);
    expect((await h.service.listWinners(raffle.id)).length).toBe(2);
    expect(h.textOf(h.last("sendMessage"))).toContain("3 people entered");
  });

  it("keeps the draw menu open when someone enters meanwhile", async () => {
    const h = harness();
    const raffle = await startedRaffle(h);
    await h.tap(ORGANIZER, `dm:${raffle.id}`);
    const menu = h.last("editMessageText")?.payload.reply_markup;
    await h.tap(MEMBER, `e:${raffle.id}`, h.chatId, menu);
    expect(JSON.stringify(h.last("editMessageText")?.payload.reply_markup)).toContain(`d:${raffle.id}:1`);
  });

  it("explains when there is nothing to draw", async () => {
    const h = harness();
    const raffle = await startedRaffle(h);
    await h.command(ORGANIZER, `/draw@${BOT_USERNAME}`);
    expect(h.textOf(h.last("sendMessage"))).toContain("No one has entered yet");
    await h.tap(ORGANIZER, `d:${raffle.id}:1`);
    expect(h.last("answerCallbackQuery")?.payload.text).toContain("No one has entered yet");
  });

  it("tells people tapping Enter after the draw that it's closed", async () => {
    const h = harness();
    const raffle = await startedRaffle(h);
    await h.tap(MEMBER, `e:${raffle.id}`);
    await h.command(ORGANIZER, `/draw@${BOT_USERNAME}`);
    await h.tap(MEMBER2, `e:${raffle.id}`);
    expect(h.last("answerCallbackQuery")?.payload.text).toBe("This raffle is closed.");
  });
});

describe("/reroll and /cancel", () => {
  it("rerolls a winner and announces the new one", async () => {
    const h = harness();
    const raffle = await startedRaffle(h);
    await h.tap(MEMBER, `e:${raffle.id}`);
    await h.tap(MEMBER2, `e:${raffle.id}`);
    await h.command(ORGANIZER, `/draw@${BOT_USERNAME}`);
    const [first] = await h.service.listWinners(raffle.id);

    await h.command(ORGANIZER, `/reroll@${BOT_USERNAME}`);
    const text = h.textOf(h.last("sendMessage"));
    expect(text).toContain("Reroll");
    const [second] = await h.service.listWinners(raffle.id);
    expect(second!.userId).not.toBe(first!.userId);
    expect(text).toContain(`tg://user?id=${second!.userId}`);

    await h.command(ORGANIZER, `/reroll@${BOT_USERNAME}`);
    expect(h.textOf(h.last("sendMessage"))).toContain("no one left");
  });

  it("cancels via the two-step Cancel button", async () => {
    const h = harness();
    const raffle = await startedRaffle(h);
    await h.tap(ORGANIZER, `cm:${raffle.id}`);
    expect((await h.service.getRaffle(raffle.id))?.status).toBe("open");
    await h.tap(ORGANIZER, `c:${raffle.id}`);
    expect((await h.service.getRaffle(raffle.id))?.status).toBe("cancelled");
    expect(h.textOf(h.last("sendMessage"))).toContain("was cancelled");
  });

  it("cancels via /cancel", async () => {
    const h = harness();
    const raffle = await startedRaffle(h);
    await h.command(ORGANIZER, `/cancel@${BOT_USERNAME}`);
    expect((await h.service.getRaffle(raffle.id))?.status).toBe("cancelled");
  });
});

describe("group upgraded to a supergroup", () => {
  async function serviceMessage(h: ReturnType<typeof harness>, chatId: number, field: Record<string, number>) {
    await h.bot.handleUpdate({
      update_id: updateId++,
      message: { message_id: 1, date: 0, chat: { id: chatId, type: chatId < -1e12 ? "supergroup" : "group", title: "Test" }, from: ORGANIZER, ...field },
    } as unknown as Update);
  }

  for (const via of ["old group's notice", "new supergroup's notice"] as const) {
    it(`keeps the raffle working under the new chat ID (via the ${via})`, async () => {
      const h = harness();
      const raffle = await startedRaffle(h);
      await h.tap(MEMBER, `e:${raffle.id}`);
      const newChatId = -1001234567890 - Math.abs(h.chatId);

      if (via === "old group's notice") await serviceMessage(h, h.chatId, { migrate_to_chat_id: newChatId });
      else await serviceMessage(h, newChatId, { migrate_from_chat_id: h.chatId });

      expect((await h.service.getActiveRaffle(newChatId))?.id).toBe(raffle.id);
      expect(await h.service.getActiveRaffle(h.chatId)).toBeNull();

      // Taps on the (moved) raffle message in the supergroup still count, and dedupe still works.
      await h.tap(MEMBER2, `e:${raffle.id}`, newChatId);
      expect(h.last("answerCallbackQuery")?.payload.text).toBe("You're in! Good luck 🍀");
      await h.tap(MEMBER, `e:${raffle.id}`, newChatId);
      expect(h.last("answerCallbackQuery")?.payload.text).toBe("You're already entered.");

      // Draw and reroll from the supergroup.
      const inNewChat = (text: string) =>
        h.bot.handleUpdate({
          update_id: updateId++,
          message: {
            message_id: 900,
            date: 0,
            chat: { id: newChatId, type: "supergroup", title: "Test" },
            from: ORGANIZER,
            text,
            entities: [{ type: "bot_command", offset: 0, length: text.split(" ")[0]!.length }],
          },
        } as unknown as Update);
      await inNewChat(`/draw@${BOT_USERNAME}`);
      expect((await h.service.getRaffle(raffle.id))?.status).toBe("drawn");
      await inNewChat(`/reroll@${BOT_USERNAME}`);
      expect(h.textOf(h.last("sendMessage"))).toContain("Reroll");
    });
  }

  it("a repeated notice changes nothing", async () => {
    const h = harness();
    const raffle = await startedRaffle(h);
    const newChatId = -1009876543210 - Math.abs(h.chatId);
    await serviceMessage(h, h.chatId, { migrate_to_chat_id: newChatId });
    await serviceMessage(h, newChatId, { migrate_from_chat_id: h.chatId });
    expect((await h.service.getRaffle(raffle.id))?.chatId).toBe(newChatId);
  });
});

describe("restart", () => {
  it("a freshly started bot still knows the raffle and its entrants", async () => {
    const h = harness();
    const raffle = await startedRaffle(h);
    await h.tap(MEMBER, `e:${raffle.id}`);

    // Simulate a restart: new bot and service objects over the same database.
    const h2 = harness();
    const restarted = createBot("123456:TEST-TOKEN-NOT-REAL", { service: new RaffleService(db), retentionDays: 14, botInfo });
    const calls: Call[] = [];
    restarted.api.config.use(async (_prev, method, payload) => {
      calls.push({ method, payload: payload as Record<string, unknown> });
      return { ok: true, result: true } as never;
    });
    await restarted.handleUpdate({
      update_id: updateId++,
      callback_query: {
        id: "after-restart",
        from: MEMBER,
        chat_instance: "x",
        data: `e:${raffle.id}`,
        message: { message_id: 101, date: 0, chat: { id: h.chatId, type: "supergroup", title: "Test" }, text: "" },
      },
    } as unknown as Update);
    expect(calls.find((c) => c.method === "answerCallbackQuery")?.payload.text).toBe("You're already entered.");
    expect(h2.calls).toHaveLength(0);
  });
});

describe("private chat", () => {
  it("explains how to use the bot", async () => {
    const h = harness();
    await h.bot.handleUpdate({
      update_id: updateId++,
      message: {
        message_id: 1,
        date: 0,
        chat: { id: MEMBER.id, type: "private", first_name: "Max" },
        from: MEMBER,
        text: "/start",
        entities: [{ type: "bot_command", offset: 0, length: 6 }],
      },
    } as unknown as Update);
    expect(h.textOf(h.last("sendMessage"))).toContain("Add me to a group");
  });
});
