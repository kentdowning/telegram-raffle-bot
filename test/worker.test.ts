/** Checks the Worker's web endpoints reject requests that don't come from Telegram or the owner. */
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import worker, { type Env } from "../src/index";

const testEnv = env as unknown as Env;
const ctx = { waitUntil() {}, passThroughOnException() {}, props: {} } as unknown as ExecutionContext;
const call = (path: string, init?: RequestInit, e: Env = testEnv) =>
  worker.fetch(new Request(`https://bot.example.workers.dev${path}`, init), e, ctx);

describe("web endpoints", () => {
  it("answers the health check", async () => {
    const res = await call("/");
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("Raffle bot is running.");
  });

  it("rejects webhook calls without Telegram's secret header", async () => {
    const body = JSON.stringify({ update_id: 1 });
    expect((await call("/webhook", { method: "POST", body })).status).toBe(401);
    const wrong = await call("/webhook", {
      method: "POST",
      body,
      headers: { "X-Telegram-Bot-Api-Secret-Token": "wrong" },
    });
    expect(wrong.status).toBe(401);
  });

  it("rejects /setup without the right key", async () => {
    expect((await call("/setup")).status).toBe(403);
    expect((await call("/setup?key=wrong")).status).toBe(403);
  });

  it("explains missing secrets instead of crashing", async () => {
    const res = await call("/", undefined, { ...testEnv, BOT_TOKEN: "" });
    expect(await res.text()).toContain("BOT_TOKEN secret is not set");
    expect((await call("/webhook", { method: "POST", body: "{}" }, { ...testEnv, WEBHOOK_SECRET: "" })).status).toBe(500);
  });

  it("returns 404 for anything else", async () => {
    expect((await call("/nope")).status).toBe(404);
  });
});
