// Telegram Serverless runtime: release commands, schedule idempotency and
// safety of diagnostic write tasks.
import { test } from "node:test";
import { ok, equal } from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const read = (rel) => readFileSync(join(root, rel), "utf8");

test("package.json: only Telegram Serverless scripts remain", () => {
  const pkg = JSON.parse(read("package.json"));
  ok(pkg.scripts["tgcloud:push"].includes("tgcloud push"));
  ok(pkg.scripts["tgcloud:status"].includes("tgcloud status"));
  ok(!pkg.scripts.deploy, "старая команда deploy не должна вести в Cloudflare");
  ok(!pkg.scripts.dev, "старая команда dev не должна вести в Cloudflare");
  for (const [name, cmd] of Object.entries(pkg.scripts)) {
    ok(!cmd.includes("wrangler"), `wrangler-команда должна отсутствовать: ${name}`);
    ok(!name.startsWith("legacy:cf:"), `legacy Cloudflare-команда должна отсутствовать: ${name}`);
  }
});

test("schedule: notificationTick runs every 15 minutes and verifies triggers", () => {
  const config = read("tgcloud.jsonc");
  ok(config.includes('"notification-tick"'));
  ok(config.includes('"notificationTick"'));
  ok(config.includes('"*/15 * * * *"'));
  const tick = read("tgcloud/tasks/notificationTick.js");
  ok(tick.includes("verifyTriggers"));
  ok(tick.includes("sendDigests") && tick.includes("sendCycleReminders") && tick.includes("sendHealthReminders"));
});

test("notifications: dedup log is INSERT OR IGNORE and transient failures release the mark", () => {
  const src = read("tgcloud/lib/worker.js");
  ok(src.includes("INSERT OR IGNORE INTO notification_log"));
  ok(src.includes("DELETE FROM notification_log WHERE tg_id=? AND day=? AND kind=?"));
  const schema = read("tgcloud/schema.js");
  const logTable = schema.slice(schema.indexOf("notificationLog = table"), schema.indexOf("telegramUpdates = table"));
  ok(/pk: primaryKey\(\{ columns: \[t\.tgId, t\.day, t\.kind\] \}\)/.test(logTable), "PK дедупа notification_log");
});

test("diagnostic tasks: every dbProbe/smoke task requires allowTestWrite", () => {
  const dir = join(root, "tgcloud", "tasks");
  const diagnostic = readdirSync(dir).filter((f) => /^dbProbe|^smoke/.test(f) && f.endsWith(".js"));
  ok(diagnostic.length > 0);
  for (const file of diagnostic) {
    const src = readFileSync(join(dir, file), "utf8");
    ok(src.includes("await requireTestWrite(input)"), `${file}: нет preflight-защиты`);
  }
});

test("trigger preflight task checks missing and outdated definitions", () => {
  ok(read("tgcloud/tasks/verifyTriggers.js").includes("verifyTriggers"));
  ok(read("tgcloud/tasks/installTriggers.js").includes("verifyTriggers"));
  const triggers = read("tgcloud/lib/triggers.js");
  ok(triggers.includes("DROP TRIGGER"), "переопределённый триггер должен пересоздаваться");
  ok(read("tgcloud/lib/triggers-defs.js").includes("outdated"), "verifyTriggers не проверяет актуальность SQL");
});

test("test-guard: allowTestWrite plus database environment marker", () => {
  const guard = read("tgcloud/lib/test-guard.js");
  ok(guard.includes("app_meta"), "guard не читает маркер окружения");
  ok(guard.includes("!== 'test'"), "guard не требует окружение test");
  ok(read("tgcloud/tasks/setEnvironment.js").includes("environment"));
});

test("worker: no env.DB.batch transactional assumptions remain", () => {
  const src = read("tgcloud/lib/worker.js");
  ok(!/\.batch\(/.test(src), "в tgcloud/lib/worker.js остались вызовы batch()");
});

test("Mini App route: /app has a real static entry point", () => {
  const appHtml = read("public/app.html");
  const routeHtml = read("public/app/index.html");
  equal(routeHtml, appHtml, "public/app/index.html должен совпадать с public/app.html");
  ok(read("tgcloud.jsonc").includes('"source": "dist"'));
  const worker = read("tgcloud/lib/worker.js");
  ok(worker.includes("/app`"), "appUrl должен вести на /app");
});

test("release documentation exists and describes rollback without data loss", () => {
  const doc = read("docs/telegram-serverless-release.md");
  ok(doc.includes("npx tgcloud push"));
  ok(doc.includes("installTriggers"));
  ok(doc.includes("Откат"));
  ok(doc.includes("Не перезаписывать live-базу"));
  equal(read("docs/tgcloud-sdk.md").length > 1000, true);
});
