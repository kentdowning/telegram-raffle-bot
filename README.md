# Telegram Raffle Bot

A small, free, open-source bot that runs **free-entry raffles in Telegram groups**.
The organizer starts a raffle, members tap **Enter**, and the bot picks the
winner(s) fairly at random. The bot only picks winners: handing over the prize
is up to the organizer.

It runs on Cloudflare Workers' free plan and needs **no admin rights** in your group.

---

## What it does

1. The organizer sends `/raffle@YourBotName Signed poster`.
2. The bot posts a raffle message with an **🎟 Enter** button and a live count of entrants.
3. Each member taps **Enter** once. Tapping again shows a small private
   "You're already entered" popup; nothing is posted in the chat.
4. The organizer (or any group admin) closes the raffle with `/draw@YourBotName`
   or with the **🏁 Draw** button. The bot announces how many people entered
   and tags the winner(s).
5. If a winner doesn't respond, `/reroll@YourBotName` picks a replacement from
   the people who haven't won yet.

Only one raffle can be open in a group at a time. Raffles survive bot restarts
and updates because everything is saved in a database.

### Fairness

Winners are picked with the Web Crypto API (`crypto.getRandomValues`), the
cryptographically secure random number source built into Cloudflare Workers
(the same kind of source as Python's `secrets` module). Every entrant has the
same chance, nobody can win twice in the same raffle, and a reroll never
re-picks anyone who was already drawn. The code is in
[`src/random.ts`](src/random.ts).

---

## Commands

In a group, **add the bot's name to each command** (for example
`/draw@YourBotName`). Telegram's privacy rules mean a plain `/draw` only
reaches the bot if it was the last bot to post in the group. With the name
added, the command always reaches it.

| Command | What it does | Who can use it |
|---|---|---|
| `/raffle@YourBotName <prize>` | Starts a raffle for the prize you describe | Any group member |
| `/draw@YourBotName` | Closes entries and draws 1 winner | Organizer or group admin |
| `/draw@YourBotName 3` | Closes entries and draws 3 winners (up to 20) | Organizer or group admin |
| `/reroll@YourBotName` | Replaces the winner with a new random entrant | Organizer or group admin |
| `/reroll@YourBotName 2` | With several winners: replaces winner number 2 | Organizer or group admin |
| `/cancel@YourBotName` | Cancels the open raffle without drawing | Organizer or group admin |
| `/help@YourBotName` | Shows this list in the chat | Anyone |

The raffle message also has buttons:

- **🎟 Enter**: anyone can tap it to enter.
- **🏁 Draw**: shows "Draw 1 / 2 / 3 / 5" so the organizer can pick how many
  winners. The extra step prevents accidental draws.
- **✖️ Cancel**: asks "Yes, cancel the raffle" first.

If anyone other than the organizer or a group admin taps Draw or Cancel, only
they see a popup: *"Only the person who started the raffle or a group admin can
do that."*

The organizer is whoever sent `/raffle`. "Group admin" means anyone Telegram
lists as an administrator of the group, including anonymous admins.

---

## Privacy: what the bot can see and what it stores

**What the bot can see.** The bot runs with Telegram's *privacy mode* **on**
(the default), and it does **not** need to be an admin. With privacy mode on,
Telegram only delivers to the bot:

- commands addressed to it (such as `/draw@YourBotName`), or a plain command
  when it was the last bot to post in the group;
- replies to its own messages; and
- taps on its own buttons.

It **cannot** read normal conversation in the group. (Source:
[Telegram Bots FAQ, "What messages will my bot get?"](https://core.telegram.org/bots/faq))

**What it stores, per raffle:**

| Data | Why |
|---|---|
| Group chat ID and the raffle message's ID | To update the entrant count on the right message |
| Organizer's Telegram user ID and first name | To check who may draw, and to show "Organizer: …" |
| Prize description | To show it on the raffle message |
| Each entrant's Telegram **user ID**, **first name** and **username** (if they have one) | To count each person once, and to tag the winner |
| Which entrants were drawn, and when | To announce winners and to make rerolls fair |

Nothing else is stored: no messages, phone numbers, profile photos or group
member lists.

**Automatic deletion.** Everything about a raffle (entries, winners, prize and
organizer) is **deleted 14 days after the raffle is drawn or cancelled**. The
14 days leave time to reroll if a winner doesn't respond. A raffle left open
for **60 days** is cancelled automatically and then deleted 14 days later.
Clean-up runs once a day and also whenever the bot receives a command or button
tap. Whoever hosts the bot can change both numbers (`RETENTION_DAYS` and
`OPEN_RAFFLE_MAX_DAYS` in [`wrangler.jsonc`](wrangler.jsonc)).

**Who can see the data.** Whoever hosts the bot can see the database in their
Cloudflare account. The winner announcement is posted in the group, so group
members see the winners' names.

---

## Adding the bot to a group

1. Open the group in Telegram and tap the group's name.
2. Tap **Add members** (or **Add**), search for the bot's `@username`, and add it.
   **Don't** make it an admin; it doesn't need to be one.
3. In the group, type `/` and pick **raffle** from the menu, or type
   `/raffle@YourBotName` followed by the prize.

To remove the bot later, remove it from the group like any member. Its stored
data is still deleted on the schedule above.

---

## Hosting your own copy (free, no card needed)

You'll need:

- a Telegram account;
- a free [GitHub](https://github.com) account; and
- a free [Cloudflare](https://dash.cloudflare.com/sign-up) account. At the time of
  writing, the Workers Free plan doesn't ask for a credit card.

You don't need to install anything; everything happens in your web browser and
in Telegram.

### Step 1: Create the bot in Telegram

1. In Telegram, open a chat with **@BotFather** (check the username is exactly `@BotFather`).
2. Send `/newbot`, then follow the prompts to choose a display name and a
   username ending in `bot`.
3. BotFather replies with a **token** that looks like `123456789:AAH...`. This
   is the bot's password: **don't share it, paste it into chats, or commit it to
   GitHub.** You'll paste it into Cloudflare in step 3.
4. Leave privacy mode **on** (the default). If you ever changed it, send
   `/setprivacy` to @BotFather, pick your bot, and choose **Enable**. The setup
   page in step 4 also reports whether privacy mode is on.

### Step 2: Copy the code and deploy it to Cloudflare

1. On GitHub, open this repository and click **Fork** to make your own copy.
2. Log in to the [Cloudflare dashboard](https://dash.cloudflare.com) and go to
   **Workers & Pages** → **Create application**.
3. Choose **GitHub**, connect your GitHub account if asked, and pick your fork.
4. Keep the suggested settings (the Worker name must stay
   `telegram-raffle-bot`), then click **Save and Deploy**. Cloudflare creates
   the database for you on the first deploy.
5. When it finishes, note your Worker's address. It looks like
   `https://telegram-raffle-bot.<your-subdomain>.workers.dev`.

### Step 3: Add the two secrets

In the Cloudflare dashboard, open your Worker → **Settings** → **Variables and
Secrets** → **Add**. Add two entries, both of type **Secret**:

| Name | Value |
|---|---|
| `BOT_TOKEN` | The token from @BotFather |
| `WEBHOOK_SECRET` | A long random string you make up: 32 or more letters and digits (`_` and `-` are allowed too). Telegram attaches it to every update, so the bot can reject anything that doesn't come from Telegram. |

Click **Deploy** (or **Save**) so the Worker picks them up.

### Step 4: Connect the bot to Telegram (one time)

Open this address in your browser, using your Worker address and your
`WEBHOOK_SECRET`:

```
https://telegram-raffle-bot.<your-subdomain>.workers.dev/setup?key=<your WEBHOOK_SECRET>
```

You should see `"ok": true` and `"privacy_mode_on": true`. This tells Telegram
where to send commands and button taps, and fills in the bot's **/** command
menu. You only need to do it once, or again if you change the Worker's address
or the `WEBHOOK_SECRET`.

### Step 5: Test it

Create a private test group with a second Telegram account or a friend, add the
bot, and try a raffle end to end: enter twice, draw, reroll, and check that the
non-organizer gets the "only the organizer…" popup.

### Updating

When you push changes to your fork, Cloudflare redeploys automatically. Raffles
in progress are kept, because they live in the database.

### Free-plan limits

At the time of writing, Cloudflare's free plan allows 100,000 requests a day,
10 ms of CPU time per request, and 100,000 database row writes a day (see
[Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/)
and [D1 pricing](https://developers.cloudflare.com/d1/platform/pricing/)). A
group raffle uses a tiny fraction of that. Each entry is a handful of requests
and writes.

---

## Good to know

- **Public groups.** Anyone who can see the raffle message and tap its button
  can enter. In a public group, that may include people who aren't members.
  Use a private group, or check the winner is a member before handing over the
  prize.
- **The entrant count can lag in busy raffles.** Telegram limits how often a
  bot can edit a message. If lots of people tap Enter at once, a count update
  may be skipped until the next tap. Every entry is still recorded, and the
  final count is shown at the draw.
- **Group upgrades are handled.** Telegram sometimes turns a group into a
  "supergroup" (for example when someone joins by invite link), which gives
  it a new ID. The bot notices and moves any raffles to the new ID.
- **Deleting the raffle message** doesn't stop the raffle. The organizer can
  still `/draw@YourBotName` or `/cancel@YourBotName`.

---

## For developers

The bot is a [Cloudflare Worker](https://developers.cloudflare.com/workers/)
written in TypeScript. It uses [grammY](https://grammy.dev) for the Telegram
Bot API and [D1](https://developers.cloudflare.com/d1/) (SQLite) for storage.
Telegram delivers updates by webhook, so nothing needs to run all the time.

```
src/index.ts     Worker entry point: /webhook, /setup, daily clean-up
src/bot.ts       Commands and button handlers
src/raffle.ts    Raffle rules and database access
src/random.ts    Secure random picks
src/messages.ts  Everything the bot says
test/            Automated tests (run inside Cloudflare's local Workers runtime)
```

Run the tests (needs Node.js 22.12 or newer):

```bash
npm ci
```

```bash
npm test
```

```bash
npm run typecheck
```

The tests cover entry de-duplication (including simultaneous taps),
organizer/admin-only commands and buttons, drawing (counts, fairness, no double
draws), rerolls, cancelling, data surviving a restart, automatic deletion, and
rejection of fake webhook requests. They run on GitHub Actions on every push.

For local experiments, copy `.env.example` to `.env` and fill in your own
values. `.env` is listed in `.gitignore` and must never be committed.

## License

[MIT](LICENSE)
