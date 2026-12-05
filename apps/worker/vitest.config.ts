import { mkdirSync } from "node:fs"
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin"
import { defineConfig } from "vitest/config"

// The assets directory must exist for the Worker config to load in tests.
mkdirSync(new URL("../web/dist", import.meta.url), { recursive: true })

export default defineConfig(async () => {
  const migrations = await readD1Migrations(new URL("./migrations", import.meta.url).pathname)
  // A throwaway web push key for this run (ADR-0024).
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
    "sign",
  ])
  const VAPID_KEY = Buffer.from(
    JSON.stringify(await crypto.subtle.exportKey("jwk", pair.privateKey)),
  ).toString("base64url")
  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: { bindings: { TEST_MIGRATIONS: migrations, AUTH_MODE: "dev", VAPID_KEY } },
      }),
    ],
    test: { setupFiles: ["./test/setup.ts"], testTimeout: 30_000 },
  }
})
