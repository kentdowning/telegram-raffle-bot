import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Tests run inside Cloudflare's real Workers runtime with a local, throw-away
// D1 database. They never contact Telegram or Cloudflare.
export default defineConfig({
  plugins: [
    cloudflareTest({
      remoteBindings: false,
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        bindings: { BOT_TOKEN: "123456:TEST-TOKEN-NOT-REAL", WEBHOOK_SECRET: "test_webhook_secret_123" },
      },
    }),
  ],
});
