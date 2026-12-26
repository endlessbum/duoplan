import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { equal, ok } from "node:assert/strict";
import { test } from "node:test";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const worker = readFileSync(join(root, "tgcloud/lib/worker.js"), "utf8");
const app = readFileSync(join(root, "public/app.js"), "utf8");
const schema = readFileSync(join(root, "tgcloud/schema.js"), "utf8");

test("vault API: только шифротекст и владелец из сессии", () => {
  ok(worker.includes('url.pathname.startsWith("/api/vault")'));
  ok(worker.includes("VAULT_INVALID_FIELD"));
  ok(worker.includes("WHERE id=? AND vault_id=? AND tg_id=?"));
  ok(worker.includes("WHERE vault_id=? AND tg_id=?"));
  ok(worker.includes('"/api/vault"') || worker.includes('"/api/vault/'));
  ok(worker.includes("SOLO_ALLOWED_PREFIXES") && worker.includes('"/api/vault"'));
  ok(!/password_entries\s*\([^)]*\b(password|site|login)\b/i.test(worker));
  ok(schema.includes("passwordVaults") && schema.includes("passwordEntries"));
});

test("vault UI: подбар, WebCrypto, маскировка и автоблокировка", () => {
  ok(app.includes('["passwords", "Пароли"]'));
  ok(app.includes("PBKDF2"));
  ok(app.includes("AES-GCM"));
  ok(app.includes("vaultDeriveKek"));
  ok(app.includes("vaultEntryAad"));
  ok(app.includes("renderVaultLocked"));
  ok(app.includes("vaultLock"));
  ok(app.includes('vault-password'));
  ok(app.includes("vaultState.dek = null"));
});
