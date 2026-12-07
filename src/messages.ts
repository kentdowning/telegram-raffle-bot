/** Everything the bot says, in one place. Messages use Telegram's HTML formatting. */
import { InlineKeyboard } from "grammy";
import { MAX_WINNERS, type Person, type Raffle, type Winner } from "./raffle";

export function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** A mention that notifies the person: their first name, linked to their account. */
export function mention(person: Person): string {
  const name = `<a href="tg://user?id=${person.userId}">${escapeHtml(person.firstName || "Winner")}</a>`;
  return person.username ? `${name} (@${escapeHtml(person.username)})` : name;
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

export function raffleText(raffle: Raffle, entrantCount: number): string {
  return [
    "🎉 <b>Raffle!</b>",
    "",
    `<b>Prize:</b> ${escapeHtml(raffle.prize)}`,
    `<b>Organizer:</b> ${escapeHtml(raffle.organizerName)}`,
    "",
    `Entrants so far: <b>${entrantCount}</b>`,
    "",
    "Tap <b>Enter</b> to join. One entry per person, free to enter.",
  ].join("\n");
}

export function closedRaffleText(raffle: Raffle, entrantCount: number, outcome: "drawn" | "cancelled"): string {
  return [
    `🎉 <b>Raffle</b> (${outcome === "drawn" ? "entries closed" : "cancelled"})`,
    "",
    `<b>Prize:</b> ${escapeHtml(raffle.prize)}`,
    `<b>Organizer:</b> ${escapeHtml(raffle.organizerName)}`,
    "",
    `Final number of entrants: <b>${entrantCount}</b>`,
  ].join("\n");
}

/** Buttons under an open raffle. Draw and Cancel only work for the organizer or an admin. */
export function openKeyboard(raffleId: number, entrantCount: number): InlineKeyboard {
  return new InlineKeyboard()
    .text(`🎟 Enter (${entrantCount})`, `e:${raffleId}`)
    .row()
    .text("🏁 Draw", `dm:${raffleId}`)
    .text("✖️ Cancel", `cm:${raffleId}`);
}

/** Second step after tapping Draw: choose how many winners (this also prevents accidental draws). */
export function drawMenuKeyboard(raffleId: number, entrantCount: number): InlineKeyboard {
  const keyboard = new InlineKeyboard().text(`🎟 Enter (${entrantCount})`, `e:${raffleId}`).row();
  for (const n of [1, 2, 3, 5]) {
    if (n <= MAX_WINNERS) keyboard.text(`Draw ${n}`, `d:${raffleId}:${n}`);
  }
  return keyboard.row().text("↩️ Back", `b:${raffleId}`);
}

export function cancelMenuKeyboard(raffleId: number, entrantCount: number): InlineKeyboard {
  return new InlineKeyboard()
    .text(`🎟 Enter (${entrantCount})`, `e:${raffleId}`)
    .row()
    .text("Yes, cancel the raffle", `c:${raffleId}`)
    .text("↩️ Back", `b:${raffleId}`);
}

export function drawAnnouncement(raffle: Raffle, winners: Winner[], entrantCount: number): string {
  const lines = [
    `🏆 <b>Entries are closed!</b> ${plural(entrantCount, "person", "people")} entered the raffle for <b>${escapeHtml(raffle.prize)}</b>.`,
    "",
  ];
  if (winners.length === 1) {
    lines.push(`The winner is ${mention(winners[0]!)}. Congratulations! 🎉`);
  } else {
    lines.push("The winners are:");
    for (const w of winners) lines.push(`${w.position}. ${mention(w)}`);
    lines.push("", "Congratulations! 🎉");
  }
  lines.push("", `Please reply here so ${escapeHtml(raffle.organizerName)} can arrange your prize.`);
  return lines.join("\n");
}

export function rerollAnnouncement(raffle: Raffle, replaced: Winner, newWinner: Winner, winners: Winner[]): string {
  const lines = [
    `🔁 <b>Reroll</b> for <b>${escapeHtml(raffle.prize)}</b>: ${escapeHtml(replaced.firstName)} has been replaced.`,
    "",
    `The new winner is ${mention(newWinner)}. Congratulations! 🎉`,
  ];
  if (winners.length > 1) {
    lines.push("", "Current winners:");
    for (const w of winners) lines.push(`${w.position}. ${escapeHtml(w.firstName)}`);
  }
  return lines.join("\n");
}

export function winnerList(winners: Winner[]): string {
  return winners.map((w) => `${w.position}. ${escapeHtml(w.firstName)}`).join("\n");
}

export function helpText(botUsername: string, retentionDays: number): string {
  const b = `@${botUsername}`;
  return [
    "🎟 <b>Raffle bot</b>: free-entry raffles for groups.",
    "",
    "<b>Commands</b> (in a group, add the bot's name as shown so the command always reaches it):",
    `/raffle${b} <i>prize</i>: start a raffle, e.g. <code>/raffle${b} Signed poster</code>`,
    `/draw${b}: close entries and draw 1 winner (or <code>/draw${b} 3</code> for 3 winners)`,
    `/reroll${b}: replace the winner if they don't respond (with several winners: <code>/reroll${b} 2</code> replaces winner number 2)`,
    `/cancel${b}: cancel the open raffle`,
    "",
    "The raffle message also has <b>Draw</b> and <b>Cancel</b> buttons.",
    "Only the person who started the raffle or a group admin can draw, reroll or cancel.",
    "",
    `Privacy: the bot can't read normal group chat. It stores only entrants' user ID, first name and username, and deletes each raffle's data ${retentionDays} days after it ends.`,
  ].join("\n");
}

export const POPUP = {
  entered: "You're in! Good luck 🍀",
  alreadyEntered: "You're already entered.",
  closed: "This raffle is closed.",
  notFound: "This raffle no longer exists.",
  notAllowed: "Only the person who started the raffle or a group admin can do that.",
  wrongChat: "This button doesn't belong to this group's raffle.",
  noEntries: "No one has entered yet, so there's nothing to draw.",
  busy: "A draw is already in progress.",
} as const;

export const REPLY = {
  notAllowed: "Sorry, only the person who started this raffle or a group admin can do that.",
  groupsOnly: "Raffles run in groups. Add me to a group, then start one there with /raffle followed by the prize.",
  needPrize: (bot: string) => `Please add the prize after the command, for example:\n<code>/raffle@${bot} Signed poster</code>`,
  alreadyActive: "There's already an open raffle in this group. Draw or cancel it before starting a new one.",
  noOpenRaffle: "There's no open raffle in this group right now.",
  noDrawnRaffle: "There's no drawn raffle in this group to reroll.",
  noEntries: "No one has entered yet, so there's nothing to draw. The raffle is still open.",
  badCount: `Please give a number of winners from 1 to ${MAX_WINNERS}, for example /draw 2.`,
  busy: "A draw is already in progress.",
  noOneLeft: "Everyone who entered has already been drawn, so there's no one left to reroll to.",
  choosePosition: (bot: string, winners: Winner[]) =>
    `There are several winners. Say which one to replace, for example <code>/reroll@${bot} 2</code>:\n${winnerList(winners)}`,
  badPosition: (winners: Winner[]) => `That winner number doesn't exist. Current winners:\n${winnerList(winners)}`,
  cancelled: (raffle: Raffle) => `❌ The raffle for <b>${escapeHtml(raffle.prize)}</b> was cancelled. No winner was drawn.`,
} as const;
