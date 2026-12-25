// Telegram Serverless schema parity checks and D1 snapshot importer safety.
import { test } from "node:test";
import { ok, equal } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const read = (rel) => readFileSync(join(root, rel), "utf8");

test("schema: daily_rolls has no removed done_by/done_at columns", () => {
  const schema = read("tgcloud/schema.js");
  const block = schema.slice(schema.indexOf("dailyRolls = table"), schema.indexOf("dailyCompletions = table"));
  ok(!/done_by|doneBy/.test(block), "done_by остался в tgcloud/schema.js");
  ok(!/done_at|doneAt/.test(block), "done_at остался в tgcloud/schema.js");
  ok(/dailyValue: text\('daily_value'\)/.test(block));
});

test("schema: core Serverless tables and key columns exist", () => {
  const schema = read("tgcloud/schema.js");
  const required = [
    ["users", "users = table('users'"],
    ["pairs", "pairs = table('pairs'"],
    ["pair_members", "pairMembers = table('pair_members'"],
    ["daily_completions", "dailyCompletions = table('daily_completions'"],
    ["savings", "savings = table('savings'"],
    ["savings_deposits", "savingsDeposits = table('savings_deposits'"],
    ["movies", "movies = table('movies'"],
    ["movie_groups", "movieGroups = table('movie_groups'"],
    ["movie_group_items", "movieGroupItems = table('movie_group_items'"],
    ["goals", "goals = table('goals'"],
    ["goal_items", "goalItems = table('goal_items'"],
    ["cycle_periods", "cyclePeriods = table('cycle_periods'"],
  ];
  for (const [name, needle] of required) ok(schema.includes(needle), `в схеме нет таблицы ${name}`);
  ok(schema.includes("text('imdb_id')"), "movies.imdb_id");
  ok(schema.includes("integer('collected')"), "savings.collected");
});

test("snapshot importer: preflight, trigger guard, safe cleanup and aggregate checks", () => {
  const tmp = mkdtempSync(join(tmpdir(), "duoplan-import-"));
  try {
    const dump = join(tmp, "dump.sql");
    const out = join(tmp, "import.js");
    writeFileSync(dump, `
      CREATE TABLE users (id INTEGER PRIMARY KEY, tg_id INTEGER, points INTEGER);
      CREATE TABLE savings (id INTEGER PRIMARY KEY, target INTEGER, collected INTEGER);
      CREATE TABLE savings_deposits (id INTEGER PRIMARY KEY, saving_id INTEGER, amount INTEGER);
      INSERT INTO users (id, tg_id, points) VALUES (1, 10, 20);
      INSERT INTO savings (id, target, collected) VALUES (1, 100, 40);
      INSERT INTO savings_deposits (id, saving_id, amount) VALUES (1, 1, 40);
    `);
    execFileSync(process.platform === "win32" ? "python" : "python3",
      [join(root, "scripts", "build_tgcloud_snapshot_import.py"), dump, out],
      { stdio: "pipe" });
    const task = readFileSync(out, "utf8");
    ok(task.includes("BUSINESS_TRIGGERS"), "нет списка бизнес-триггеров");
    ok(task.includes("Refusing import: business triggers already installed"), "нет отказа при установленных триггерах");
    ok(task.includes("is not empty, refusing to import"), "нет проверки пустой базы до записи");
    ok(task.includes("RETURNING ${returning}"), "импорт не запоминает ключи вставленных строк");
    ok(task.includes("DELETE FROM ${quoteIdentifier(entry.table)} WHERE ${where}"), "откат не удаляет только вставленные строки");
    ok(!task.includes('DELETE FROM "${name}"'), "очистка всей таблицы не должна оставаться в импорте");
    ok(task.includes("SCHEMA_TABLES") && task.includes('"photos"'), "все таблицы схемы, включая photos, должны проверяться");
    ok(task.includes("Aggregate mismatch"), "нет сверки агрегатов");
    ok(task.includes("SAVING_BALANCES") && task.includes("Saving balance mismatch"), "нет построчной сверки копилок");
    ok(task.includes("Orphan savings deposits"), "нет проверки связей взносов");
    ok(task.includes('"sum": 40'), "агрегат savings.collected не рассчитан");
    const usersIndex = task.indexOf('"users"');
    ok(usersIndex > -1);
    const src = read("scripts/build_tgcloud_snapshot_import.py");
    ok(src.indexOf('"daily_completions"') < src.indexOf('"users"'), "daily_completions должен импортироваться до users");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
