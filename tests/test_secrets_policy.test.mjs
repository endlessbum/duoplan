// Secrets policy: non-secret owner config is CLI-safe; API keys are secrets.
import { test } from "node:test";
import { equal, ok, rejects } from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const source = readFileSync(join(root, "tgcloud/tasks/setConfig.js"), "utf8");

async function loadSetConfig() {
  const calls = [];
  const code = source
    .replace(/^import .*$/m, "")
    .replace("export default async function", "return async function");
  const factory = new Function("kv", code);
  const fn = factory({ set: async (key, value) => calls.push({ key, value }) });
  return { fn, calls };
}

test("setConfig stores ownerIds and never accepts secrets through task input", async () => {
  const { fn, calls } = await loadSetConfig();
  const result = await fn({ ownerIds: "111,222" });
  equal(result.updated[0], "ownerIds");
  equal(calls.length, 1);
  equal(calls[0].key, "config:owner_ids");
  for (const field of ["omdbApiKey", "tmdbApiKey", "botToken", "telegramToken", "webhookSecret"]) {
    await rejects(() => fn({ ownerIds: "111", [field]: "TOPSECRET" }), /Secrets must not be passed/);
  }
  equal(calls.length, 1, "секретные вызовы не должны писать в kv");
});

test("setConfig and package-safe do not expose secret values in output", () => {
  ok(!source.includes("console.log(JSON.stringify(input"));
  ok(!source.includes("omdbApiKey:"));
  ok(!source.includes("tmdbApiKey:"));
  const gitignore = readFileSync(join(root, ".gitignore"), "utf8");
  ok(gitignore.includes(".tgcloud/"));
  ok(gitignore.includes(".env"));
  ok(existsSync(join(root, "scripts/package-safe.mjs")));
  const pack = readFileSync(join(root, "scripts/package-safe.mjs"), "utf8");
  ok(pack.includes('".tgcloud"'));
  ok(pack.includes('".env"'));
});
