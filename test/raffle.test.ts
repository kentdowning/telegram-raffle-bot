import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { canManage, RaffleService, type Person } from "../src/raffle";

const DAY = 24 * 60 * 60;
const db = (env as unknown as { DB: D1Database }).DB;

const person = (id: number, name = `User${id}`, username: string | null = `user${id}`): Person => ({
  userId: id,
  firstName: name,
  username,
});

let clock = 1_800_000_000;
const now = () => clock;

function service(options: ConstructorParameters<typeof RaffleService>[1] = {}) {
  return new RaffleService(db, { now, ...options });
}

let chatCounter = -1000;
const newChat = () => --chatCounter; // each test uses its own group chat ID

async function startRaffle(s: RaffleService, chatId = newChat(), organizerId = 1) {
  const started = await s.start({ chatId, organizerId, organizerName: "Olivia", prize: "Signed poster" });
  if (!started.ok) throw new Error("expected raffle to start");
  return started.raffle;
}

beforeEach(() => {
  clock = 1_800_000_000;
});

describe("starting raffles", () => {
  it("allows only one active raffle per group", async () => {
    const s = service();
    const chat = newChat();
    const first = await startRaffle(s, chat);
    const second = await s.start({ chatId: chat, organizerId: 2, organizerName: "Sam", prize: "Mug" });
    expect(second.ok).toBe(false);
    if (!second.ok) expect(second.raffle?.id).toBe(first.id);

    // Another group is unaffected.
    expect((await s.start({ chatId: newChat(), organizerId: 2, organizerName: "Sam", prize: "Mug" })).ok).toBe(true);
  });

  it("allows a new raffle once the previous one is drawn or cancelled", async () => {
    const s = service();
    const chat = newChat();
    const r1 = await startRaffle(s, chat);
    await s.enter(r1.id, person(10));
    expect((await s.draw(r1.id, 1)).ok).toBe(true);
    const r2 = await startRaffle(s, chat);
    expect((await s.cancel(r2.id)).ok).toBe(true);
    await startRaffle(s, chat);
  });

  it("trims and limits the prize text", async () => {
    const s = service();
    const started = await s.start({ chatId: newChat(), organizerId: 1, organizerName: "O", prize: `  ${"x".repeat(300)}  ` });
    expect(started.ok && started.raffle.prize.length).toBe(200);
  });
});

describe("entering", () => {
  it("enters each person once, keyed by user ID", async () => {
    const s = service();
    const raffle = await startRaffle(s);
    expect(await s.enter(raffle.id, person(10))).toEqual({ result: "entered", count: 1 });
    expect(await s.enter(raffle.id, person(10))).toEqual({ result: "already_entered", count: 1 });
    // Same person with a changed name or username is still the same entrant.
    expect(await s.enter(raffle.id, person(10, "New name", null))).toEqual({ result: "already_entered", count: 1 });
    expect(await s.enter(raffle.id, person(11))).toEqual({ result: "entered", count: 2 });
  });

  it("handles simultaneous taps by the same person", async () => {
    const s = service();
    const raffle = await startRaffle(s);
    const results = await Promise.all(Array.from({ length: 5 }, () => s.enter(raffle.id, person(42))));
    expect(results.filter((r) => r.result === "entered")).toHaveLength(1);
    expect(await s.countEntries(raffle.id)).toBe(1);
  });

  it("refuses entries after the draw or cancel, and for unknown raffles", async () => {
    const s = service();
    const drawn = await startRaffle(s);
    await s.enter(drawn.id, person(10));
    await s.draw(drawn.id, 1);
    expect((await s.enter(drawn.id, person(11))).result).toBe("closed");
    expect(await s.countEntries(drawn.id)).toBe(1);

    const cancelled = await startRaffle(s);
    await s.cancel(cancelled.id);
    expect((await s.enter(cancelled.id, person(11))).result).toBe("closed");

    expect((await s.enter(999_999, person(11))).result).toBe("not_found");
  });
});

describe("drawing", () => {
  it("refuses to draw with no entrants and keeps the raffle open", async () => {
    const s = service();
    const raffle = await startRaffle(s);
    expect(await s.draw(raffle.id, 1)).toEqual({ ok: false, reason: "no_entries" });
    expect((await s.getRaffle(raffle.id))?.status).toBe("open");
  });

  it("draws the requested number of different winners from the entrants", async () => {
    const s = service();
    const raffle = await startRaffle(s);
    for (let id = 100; id < 110; id++) await s.enter(raffle.id, person(id));

    const result = await s.draw(raffle.id, 3);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.entrantCount).toBe(10);
    expect(result.winners.map((w) => w.position)).toEqual([1, 2, 3]);
    const ids = result.winners.map((w) => w.userId);
    expect(new Set(ids).size).toBe(3);
    for (const id of ids) expect(id).toBeGreaterThanOrEqual(100);
    expect(result.raffle.status).toBe("drawn");
    expect(result.raffle.deleteAfter).toBe(clock + 14 * DAY);
  });

  it("uses the random source to choose (deterministic in this test)", async () => {
    // Always pick the first remaining entrant in user-ID order.
    const s = service({ randomInt: () => 0 });
    const raffle = await startRaffle(s);
    for (const id of [30, 10, 20]) await s.enter(raffle.id, person(id));
    const result = await s.draw(raffle.id, 2);
    expect(result.ok && result.winners.map((w) => w.userId)).toEqual([10, 20]);
  });

  it("caps winners at the number of entrants", async () => {
    const s = service();
    const raffle = await startRaffle(s);
    await s.enter(raffle.id, person(1));
    await s.enter(raffle.id, person(2));
    const result = await s.draw(raffle.id, 5);
    expect(result.ok && result.winners).toHaveLength(2);
  });

  it("rejects bad winner counts", async () => {
    const s = service();
    const raffle = await startRaffle(s);
    await s.enter(raffle.id, person(1));
    expect(await s.draw(raffle.id, 0)).toEqual({ ok: false, reason: "bad_count" });
    expect(await s.draw(raffle.id, 21)).toEqual({ ok: false, reason: "bad_count" });
    expect((await s.getRaffle(raffle.id))?.status).toBe("open");
  });

  it("can't draw twice, even at the same moment", async () => {
    const s = service();
    const raffle = await startRaffle(s);
    for (let id = 1; id <= 20; id++) await s.enter(raffle.id, person(id));
    const results = await Promise.all([s.draw(raffle.id, 1), s.draw(raffle.id, 1), s.draw(raffle.id, 1)]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(await s.listWinners(raffle.id)).toHaveLength(1);
    expect((await s.draw(raffle.id, 1)).ok).toBe(false);
  });

  it("gives every entrant a chance (rough fairness check)", async () => {
    const s = service();
    const wins = new Map<number, number>();
    for (let round = 0; round < 60; round++) {
      const raffle = await startRaffle(s);
      for (const id of [1, 2, 3]) await s.enter(raffle.id, person(id));
      const result = await s.draw(raffle.id, 1);
      if (result.ok) wins.set(result.winners[0]!.userId, (wins.get(result.winners[0]!.userId) ?? 0) + 1);
    }
    for (const id of [1, 2, 3]) expect(wins.get(id) ?? 0).toBeGreaterThan(5); // expected ~20 each
  });
});

describe("rerolling", () => {
  it("replaces a single winner with someone not drawn before", async () => {
    const s = service();
    const raffle = await startRaffle(s);
    for (const id of [1, 2, 3]) await s.enter(raffle.id, person(id));
    const drawn = await s.draw(raffle.id, 1);
    if (!drawn.ok) throw new Error("draw failed");
    const first = drawn.winners[0]!.userId;

    const r1 = await s.reroll(raffle.id);
    expect(r1.ok).toBe(true);
    if (!r1.ok) return;
    expect(r1.replaced.userId).toBe(first);
    expect(r1.newWinner.userId).not.toBe(first);
    expect(r1.newWinner.position).toBe(1);
    expect(r1.winners).toHaveLength(1);

    const r2 = await s.reroll(raffle.id);
    if (!r2.ok) throw new Error("second reroll failed");
    // The third pick must be the one person never drawn.
    expect(new Set([first, r1.newWinner.userId, r2.newWinner.userId]).size).toBe(3);

    expect(await s.reroll(raffle.id)).toMatchObject({ ok: false, reason: "no_one_left" });
  });

  it("asks which winner to replace when there are several", async () => {
    const s = service({ randomInt: () => 0 });
    const raffle = await startRaffle(s);
    for (const id of [1, 2, 3, 4]) await s.enter(raffle.id, person(id));
    await s.draw(raffle.id, 2); // winners 1 and 2

    expect(await s.reroll(raffle.id)).toMatchObject({ ok: false, reason: "choose_position" });
    expect(await s.reroll(raffle.id, 9)).toMatchObject({ ok: false, reason: "bad_position" });

    const result = await s.reroll(raffle.id, 2);
    if (!result.ok) throw new Error("reroll failed");
    expect(result.replaced.userId).toBe(2);
    expect(result.newWinner).toMatchObject({ userId: 3, position: 2 });
    expect(result.winners.map((w) => w.userId)).toEqual([1, 3]);
  });

  it("only works on drawn raffles", async () => {
    const s = service();
    const raffle = await startRaffle(s);
    await s.enter(raffle.id, person(1));
    expect(await s.reroll(raffle.id)).toMatchObject({ ok: false, reason: "not_drawn" });
  });

  it("finds the latest drawn raffle in a group", async () => {
    const s = service();
    const chat = newChat();
    const raffle = await startRaffle(s, chat);
    await s.enter(raffle.id, person(1));
    expect(await s.getLatestDrawnRaffle(chat)).toBeNull();
    await s.draw(raffle.id, 1);
    expect((await s.getLatestDrawnRaffle(chat))?.id).toBe(raffle.id);
  });
});

describe("cancelling", () => {
  it("cancels an open raffle once", async () => {
    const s = service();
    const raffle = await startRaffle(s);
    const result = await s.cancel(raffle.id);
    expect(result.ok && result.raffle.status).toBe("cancelled");
    expect(await s.cancel(raffle.id)).toEqual({ ok: false, reason: "not_open" });
  });
});

describe("permissions", () => {
  it("lets the organizer or an admin manage the raffle, nobody else", () => {
    const raffle = { organizerId: 1 };
    expect(canManage(raffle, 1, [])).toBe(true);
    expect(canManage(raffle, 2, [2, 3])).toBe(true);
    expect(canManage(raffle, 4, [2, 3])).toBe(false);
  });
});

describe("surviving a restart", () => {
  it("keeps raffles, entries and winners in the database", async () => {
    const before = service();
    const chat = newChat();
    const raffle = await startRaffle(before, chat);
    await before.setMessageId(raffle.id, 555);
    await before.enter(raffle.id, person(1));
    await before.enter(raffle.id, person(2));

    // A brand-new service object, as after the Worker restarts.
    const after = service();
    const active = await after.getActiveRaffle(chat);
    expect(active).toMatchObject({ id: raffle.id, messageId: 555, prize: "Signed poster", status: "open" });
    expect(await after.countEntries(raffle.id)).toBe(2);
    expect((await after.enter(raffle.id, person(1))).result).toBe("already_entered");

    await after.draw(raffle.id, 1);
    const later = service();
    expect(await later.listWinners(raffle.id)).toHaveLength(1);
  });
});

describe("privacy clean-up", () => {
  it(`deletes a raffle's data ${14} days after the draw`, async () => {
    const s = service();
    const raffle = await startRaffle(s);
    await s.enter(raffle.id, person(1));
    await s.draw(raffle.id, 1);

    clock += 13 * DAY;
    await s.cleanup();
    expect(await s.getRaffle(raffle.id)).not.toBeNull();

    clock += 1 * DAY;
    expect(await s.cleanup()).toBeGreaterThanOrEqual(1);
    expect(await s.getRaffle(raffle.id)).toBeNull();
    const leftovers = await db
      .prepare("SELECT (SELECT COUNT(*) FROM entries WHERE raffle_id = ?1) + (SELECT COUNT(*) FROM winners WHERE raffle_id = ?1) AS n")
      .bind(raffle.id)
      .first<{ n: number }>();
    expect(leftovers?.n).toBe(0);
  });

  it("deletes cancelled raffles too, and respects a custom retention period", async () => {
    const s = service({ retentionDays: 3 });
    const raffle = await startRaffle(s);
    await s.enter(raffle.id, person(1));
    await s.cancel(raffle.id);
    clock += 3 * DAY;
    await s.cleanup();
    expect(await s.getRaffle(raffle.id)).toBeNull();
  });

  it("closes raffles left open too long, then deletes them later", async () => {
    const s = service({ openRaffleMaxDays: 60, retentionDays: 14 });
    const chat = newChat();
    const raffle = await startRaffle(s, chat);
    await s.enter(raffle.id, person(1));

    clock += 59 * DAY;
    await s.cleanup();
    expect((await s.getRaffle(raffle.id))?.status).toBe("open");

    clock += 1 * DAY;
    await s.cleanup();
    expect((await s.getRaffle(raffle.id))?.status).toBe("cancelled");
    expect(await s.getActiveRaffle(chat)).toBeNull();

    clock += 14 * DAY;
    await s.cleanup();
    expect(await s.getRaffle(raffle.id)).toBeNull();
  });

  it("leaves open raffles alone", async () => {
    const s = service();
    const raffle = await startRaffle(s);
    clock += 30 * DAY;
    await s.cleanup();
    expect((await s.getRaffle(raffle.id))?.status).toBe("open");
  });
});
