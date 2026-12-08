/**
 * Raffle rules and storage (Cloudflare D1, which is SQLite).
 *
 * What is stored, and nothing more:
 *  - raffles: group chat ID, the raffle message ID, the organizer's user ID and
 *    first name, the prize text, status and timestamps.
 *  - entries: per raffle, each entrant's Telegram user ID, first name and username.
 *  - winners: per raffle, which entrant user IDs were drawn, in which position.
 * Everything about a raffle is deleted RETENTION_DAYS after it is drawn or cancelled.
 */
import { pickDistinct, secureRandomInt, type RandomInt } from "./random";

export type RaffleStatus = "open" | "closing" | "drawn" | "cancelled";

export interface Raffle {
  id: number;
  chatId: number;
  messageId: number | null;
  organizerId: number;
  organizerName: string;
  prize: string;
  status: RaffleStatus;
  createdAt: number;
  closedAt: number | null;
  deleteAfter: number | null;
}

export interface Person {
  userId: number;
  firstName: string;
  username: string | null;
}

export interface Winner extends Person {
  position: number;
}

export const MAX_PRIZE_LENGTH = 200;
export const MAX_WINNERS = 20;
const DAY = 24 * 60 * 60;

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS raffles (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     chat_id INTEGER NOT NULL,
     message_id INTEGER,
     organizer_id INTEGER NOT NULL,
     organizer_name TEXT NOT NULL,
     prize TEXT NOT NULL,
     status TEXT NOT NULL CHECK (status IN ('open','closing','drawn','cancelled')),
     draw_token TEXT,
     created_at INTEGER NOT NULL,
     closed_at INTEGER,
     delete_after INTEGER
   )`,
  // One active raffle per group, enforced by the database itself.
  `CREATE UNIQUE INDEX IF NOT EXISTS one_active_raffle_per_chat
     ON raffles (chat_id) WHERE status IN ('open','closing')`,
  `CREATE INDEX IF NOT EXISTS raffles_delete_after ON raffles (delete_after)`,
  `CREATE TABLE IF NOT EXISTS entries (
     raffle_id INTEGER NOT NULL,
     user_id INTEGER NOT NULL,
     first_name TEXT NOT NULL,
     username TEXT,
     entered_at INTEGER NOT NULL,
     PRIMARY KEY (raffle_id, user_id)
   )`,
  `CREATE TABLE IF NOT EXISTS winners (
     raffle_id INTEGER NOT NULL,
     user_id INTEGER NOT NULL,
     position INTEGER NOT NULL,
     status TEXT NOT NULL CHECK (status IN ('active','replaced')),
     drawn_at INTEGER NOT NULL,
     PRIMARY KEY (raffle_id, user_id)
   )`,
];

// Schema creation runs once per database connection per Worker instance.
const schemaReady = new WeakMap<D1Database, Promise<void>>();

export function ensureSchema(db: D1Database): Promise<void> {
  let ready = schemaReady.get(db);
  if (!ready) {
    ready = db.batch(SCHEMA.map((sql) => db.prepare(sql))).then(() => undefined);
    ready.catch(() => schemaReady.delete(db)); // retry next time if it failed
    schemaReady.set(db, ready);
  }
  return ready;
}

interface RaffleRow {
  id: number;
  chat_id: number;
  message_id: number | null;
  organizer_id: number;
  organizer_name: string;
  prize: string;
  status: RaffleStatus;
  created_at: number;
  closed_at: number | null;
  delete_after: number | null;
}

function toRaffle(row: RaffleRow): Raffle {
  return {
    id: row.id,
    chatId: row.chat_id,
    messageId: row.message_id,
    organizerId: row.organizer_id,
    organizerName: row.organizer_name,
    prize: row.prize,
    status: row.status,
    createdAt: row.created_at,
    closedAt: row.closed_at,
    deleteAfter: row.delete_after,
  };
}

interface PersonRow {
  user_id: number;
  first_name: string;
  username: string | null;
}

const toPerson = (r: PersonRow): Person => ({ userId: r.user_id, firstName: r.first_name, username: r.username });

export type StartResult = { ok: true; raffle: Raffle } | { ok: false; reason: "already_active"; raffle: Raffle | null };
export type EnterResult = { result: "entered" | "already_entered" | "closed" | "not_found"; count: number };
export type DrawResult =
  | { ok: true; raffle: Raffle; winners: Winner[]; entrantCount: number }
  | { ok: false; reason: "not_open" | "no_entries" | "in_progress" | "bad_count" };
export type RerollResult =
  | { ok: true; raffle: Raffle; replaced: Winner; newWinner: Winner; winners: Winner[]; entrantCount: number }
  | { ok: false; reason: "not_drawn" | "choose_position" | "bad_position" | "no_one_left"; winners?: Winner[] };
export type CancelResult = { ok: true; raffle: Raffle } | { ok: false; reason: "not_open" };

export interface RaffleOptions {
  retentionDays?: number;
  openRaffleMaxDays?: number;
  randomInt?: RandomInt;
  now?: () => number;
}

/** Can this user draw, reroll or cancel? The organizer or a group admin can. */
export function canManage(raffle: Pick<Raffle, "organizerId">, userId: number, adminIds: Iterable<number>): boolean {
  if (userId === raffle.organizerId) return true;
  for (const id of adminIds) if (id === userId) return true;
  return false;
}

export class RaffleService {
  private readonly retentionSeconds: number;
  private readonly openMaxSeconds: number;
  private readonly randomInt: RandomInt;
  private readonly now: () => number;

  constructor(
    private readonly db: D1Database,
    options: RaffleOptions = {},
  ) {
    this.retentionSeconds = Math.round((options.retentionDays ?? 14) * DAY);
    this.openMaxSeconds = Math.round((options.openRaffleMaxDays ?? 60) * DAY);
    this.randomInt = options.randomInt ?? secureRandomInt;
    this.now = options.now ?? (() => Math.floor(Date.now() / 1000));
  }

  private ready() {
    return ensureSchema(this.db);
  }

  async getRaffle(id: number): Promise<Raffle | null> {
    await this.ready();
    const row = await this.db.prepare("SELECT * FROM raffles WHERE id = ?").bind(id).first<RaffleRow>();
    return row ? toRaffle(row) : null;
  }

  /** The open (or currently closing) raffle in a group, if any. */
  async getActiveRaffle(chatId: number): Promise<Raffle | null> {
    await this.ready();
    const row = await this.db
      .prepare("SELECT * FROM raffles WHERE chat_id = ? AND status IN ('open','closing') ORDER BY id DESC LIMIT 1")
      .bind(chatId)
      .first<RaffleRow>();
    return row ? toRaffle(row) : null;
  }

  /** The most recently drawn raffle in a group (for /reroll), if any. */
  async getLatestDrawnRaffle(chatId: number): Promise<Raffle | null> {
    await this.ready();
    const row = await this.db
      .prepare("SELECT * FROM raffles WHERE chat_id = ? AND status = 'drawn' ORDER BY closed_at DESC, id DESC LIMIT 1")
      .bind(chatId)
      .first<RaffleRow>();
    return row ? toRaffle(row) : null;
  }

  async start(input: { chatId: number; organizerId: number; organizerName: string; prize: string }): Promise<StartResult> {
    await this.ready();
    const prize = input.prize.trim().slice(0, MAX_PRIZE_LENGTH);
    if (!prize) throw new Error("prize must not be empty");
    try {
      const row = await this.db
        .prepare(
          `INSERT INTO raffles (chat_id, organizer_id, organizer_name, prize, status, created_at)
           VALUES (?, ?, ?, ?, 'open', ?) RETURNING *`,
        )
        .bind(input.chatId, input.organizerId, input.organizerName, prize, this.now())
        .first<RaffleRow>();
      return { ok: true, raffle: toRaffle(row!) };
    } catch (error) {
      if (String(error).includes("UNIQUE")) {
        return { ok: false, reason: "already_active", raffle: await this.getActiveRaffle(input.chatId) };
      }
      throw error;
    }
  }

  async setMessageId(raffleId: number, messageId: number): Promise<void> {
    await this.ready();
    await this.db.prepare("UPDATE raffles SET message_id = ? WHERE id = ?").bind(messageId, raffleId).run();
  }

  async countEntries(raffleId: number): Promise<number> {
    await this.ready();
    const row = await this.db
      .prepare("SELECT COUNT(*) AS n FROM entries WHERE raffle_id = ?")
      .bind(raffleId)
      .first<{ n: number }>();
    return row?.n ?? 0;
  }

  /**
   * Enters a person once. The insert only happens while the raffle is open,
   * and the (raffle, user) primary key makes duplicate entries impossible,
   * even if someone taps twice at the same moment.
   */
  async enter(raffleId: number, person: Person): Promise<EnterResult> {
    await this.ready();
    const inserted = await this.db
      .prepare(
        `INSERT OR IGNORE INTO entries (raffle_id, user_id, first_name, username, entered_at)
         SELECT ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM raffles WHERE id = ? AND status = 'open')`,
      )
      .bind(raffleId, person.userId, person.firstName, person.username, this.now(), raffleId)
      .run();
    const count = await this.countEntries(raffleId);
    if (inserted.meta.changes === 1) return { result: "entered", count };

    const raffle = await this.getRaffle(raffleId);
    if (!raffle) return { result: "not_found", count: 0 };
    if (raffle.status !== "open") return { result: "closed", count };
    return { result: "already_entered", count };
  }

  async listWinners(raffleId: number): Promise<Winner[]> {
    await this.ready();
    const { results } = await this.db
      .prepare(
        `SELECT w.position, e.user_id, e.first_name, e.username
           FROM winners w JOIN entries e ON e.raffle_id = w.raffle_id AND e.user_id = w.user_id
          WHERE w.raffle_id = ? AND w.status = 'active'
          ORDER BY w.position`,
      )
      .bind(raffleId)
      .all<PersonRow & { position: number }>();
    return results.map((r) => ({ ...toPerson(r), position: r.position }));
  }

  /**
   * Closes entries and draws `count` different winners.
   * Step 1 closes the raffle (no new entries), step 2 reads the entrants,
   * step 3 saves the winners and marks the raffle drawn in one transaction.
   * A random "draw token" makes sure two simultaneous draws can't both win.
   */
  async draw(raffleId: number, count: number): Promise<DrawResult> {
    await this.ready();
    if (!Number.isInteger(count) || count < 1 || count > MAX_WINNERS) return { ok: false, reason: "bad_count" };

    const entrantCount = await this.countEntries(raffleId);
    if (entrantCount === 0) {
      const raffle = await this.getRaffle(raffleId);
      if (!raffle || raffle.status !== "open") return { ok: false, reason: "not_open" };
      return { ok: false, reason: "no_entries" };
    }

    const token = crypto.randomUUID();
    const closing = await this.db
      .prepare("UPDATE raffles SET status = 'closing', draw_token = ? WHERE id = ? AND status IN ('open','closing')")
      .bind(token, raffleId)
      .run();
    if (closing.meta.changes !== 1) return { ok: false, reason: "not_open" };

    const { results } = await this.db
      .prepare("SELECT user_id FROM entries WHERE raffle_id = ? ORDER BY user_id")
      .bind(raffleId)
      .all<{ user_id: number }>();
    const picked = pickDistinct(
      results.map((r) => r.user_id),
      count,
      this.randomInt,
    );

    const now = this.now();
    const tokenStillOurs = "EXISTS (SELECT 1 FROM raffles WHERE id = ? AND draw_token = ? AND status = 'closing')";
    const statements = picked.map((userId, i) =>
      this.db
        .prepare(
          `INSERT INTO winners (raffle_id, user_id, position, status, drawn_at)
           SELECT ?, ?, ?, 'active', ? WHERE ${tokenStillOurs}`,
        )
        .bind(raffleId, userId, i + 1, now, raffleId, token),
    );
    statements.push(
      this.db
        .prepare(
          `UPDATE raffles SET status = 'drawn', closed_at = ?, delete_after = ?
            WHERE id = ? AND draw_token = ? AND status = 'closing'`,
        )
        .bind(now, now + this.retentionSeconds, raffleId, token),
    );
    const outcome = await this.db.batch(statements);
    if (outcome[outcome.length - 1]!.meta.changes !== 1) return { ok: false, reason: "in_progress" };

    const raffle = (await this.getRaffle(raffleId))!;
    return { ok: true, raffle, winners: await this.listWinners(raffleId), entrantCount: results.length };
  }

  /**
   * Replaces one winner with a new random entrant who has never been drawn
   * in this raffle. `position` is the winner's number (1, 2, ...); it can be
   * left out when there is only one winner.
   */
  async reroll(raffleId: number, position?: number): Promise<RerollResult> {
    await this.ready();
    const raffle = await this.getRaffle(raffleId);
    if (!raffle || raffle.status !== "drawn") return { ok: false, reason: "not_drawn" };

    const winners = await this.listWinners(raffleId);
    let target: Winner | undefined;
    if (position === undefined) {
      if (winners.length !== 1) return { ok: false, reason: "choose_position", winners };
      target = winners[0];
    } else {
      target = winners.find((w) => w.position === position);
      if (!target) return { ok: false, reason: "bad_position", winners };
    }

    const { results } = await this.db
      .prepare(
        `SELECT user_id FROM entries
          WHERE raffle_id = ? AND user_id NOT IN (SELECT user_id FROM winners WHERE raffle_id = ?)
          ORDER BY user_id`,
      )
      .bind(raffleId, raffleId)
      .all<{ user_id: number }>();
    if (results.length === 0) return { ok: false, reason: "no_one_left", winners };

    const [newUserId] = pickDistinct(
      results.map((r) => r.user_id),
      1,
      this.randomInt,
    );
    const now = this.now();
    const outcome = await this.db.batch([
      this.db
        .prepare(
          `UPDATE winners SET status = 'replaced'
            WHERE raffle_id = ? AND user_id = ? AND position = ? AND status = 'active'`,
        )
        .bind(raffleId, target!.userId, target!.position),
      this.db
        .prepare(
          `INSERT INTO winners (raffle_id, user_id, position, status, drawn_at)
           SELECT ?, ?, ?, 'active', ? WHERE changes() = 1`,
        )
        .bind(raffleId, newUserId, target!.position, now),
    ]);
    if (outcome[0]!.meta.changes !== 1 || outcome[1]!.meta.changes !== 1) {
      // Someone else rerolled this winner at the same moment; report the current state.
      return { ok: false, reason: "bad_position", winners: await this.listWinners(raffleId) };
    }

    const updated = await this.listWinners(raffleId);
    return {
      ok: true,
      raffle,
      replaced: target!,
      newWinner: updated.find((w) => w.position === target!.position)!,
      winners: updated,
      entrantCount: await this.countEntries(raffleId),
    };
  }

  /**
   * Telegram sometimes upgrades a basic group to a "supergroup", which gives it
   * a new chat ID. Moves this group's raffles to the new ID so they keep working.
   * Safe to call more than once. Returns how many raffles were moved.
   */
  async migrateChat(fromChatId: number, toChatId: number): Promise<number> {
    await this.ready();
    if (fromChatId === toChatId) return 0;
    const result = await this.db
      .prepare("UPDATE raffles SET chat_id = ? WHERE chat_id = ?")
      .bind(toChatId, fromChatId)
      .run();
    return result.meta.changes;
  }

  async cancel(raffleId: number): Promise<CancelResult> {
    await this.ready();
    const now = this.now();
    const result = await this.db
      .prepare(
        `UPDATE raffles SET status = 'cancelled', closed_at = ?, delete_after = ?
          WHERE id = ? AND status = 'open'`,
      )
      .bind(now, now + this.retentionSeconds, raffleId)
      .run();
    if (result.meta.changes !== 1) return { ok: false, reason: "not_open" };
    return { ok: true, raffle: (await this.getRaffle(raffleId))! };
  }

  /**
   * Privacy clean-up:
   *  - raffles left open longer than OPEN_RAFFLE_MAX_DAYS are cancelled;
   *  - everything about a raffle is deleted RETENTION_DAYS after it was
   *    drawn or cancelled.
   * Returns how many raffles were deleted.
   */
  async cleanup(): Promise<number> {
    await this.ready();
    const now = this.now();
    const expired = `SELECT id FROM raffles WHERE delete_after IS NOT NULL AND delete_after <= ?`;
    const results = await this.db.batch([
      this.db
        .prepare(
          `UPDATE raffles SET status = 'cancelled', closed_at = ?, delete_after = ?
            WHERE status IN ('open','closing') AND created_at <= ?`,
        )
        .bind(now, now + this.retentionSeconds, now - this.openMaxSeconds),
      this.db.prepare(`DELETE FROM entries WHERE raffle_id IN (${expired})`).bind(now),
      this.db.prepare(`DELETE FROM winners WHERE raffle_id IN (${expired})`).bind(now),
      this.db.prepare(`DELETE FROM raffles WHERE delete_after IS NOT NULL AND delete_after <= ?`).bind(now),
    ]);
    return results[3]!.meta.changes;
  }
}
