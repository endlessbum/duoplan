// A-7 / A-1: maintenance lifecycle for trigger installation and fail-closed cron.
import { test } from "node:test";
import { equal, ok, rejects } from "node:assert/strict";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { TRIGGERS, normalizeTriggerSql } from "../tgcloud/lib/triggers-defs.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
function auditDefs(rows) {
  const installed = new Map((rows || []).map((row) => [row.name, normalizeTriggerSql(row.sql)]));
  const missing = [];
  const outdated = [];
  for (const trigger of TRIGGERS) {
    if (!installed.has(trigger.name)) missing.push(trigger.name);
    else if (installed.get(trigger.name) !== normalizeTriggerSql(trigger.sql)) outdated.push(trigger.name);
  }
  return { missing, outdated, ok: missing.length === 0 && outdated.length === 0 };
}

globalThis.__triggerDefs = TRIGGERS;
globalThis.__auditTriggerDefinitions = auditDefs;
globalThis.__normalizeTriggerSql = normalizeTriggerSql;

const triggersSource = readFileSync(join(root, "tgcloud/lib/triggers.js"), "utf8")
  .replace(/^import \{ db \} from 'sdk';?\s*$/m, "")
  .replace(/^import \{ TRIGGERS, auditTriggerDefinitions, normalizeTriggerSql \} from '\.\/triggers-defs\.js';?\s*$/m, "")
  .replace(/^export \{ TRIGGERS \} from '\.\/triggers-defs\.js';?\s*$/m, "")
  + "\nconst db = new Proxy({}, { get: (_, key) => (...args) => globalThis.__triggerDb[key](...args) });\n"
  + "const TRIGGERS = globalThis.__triggerDefs;\n"
  + "const auditTriggerDefinitions = globalThis.__auditTriggerDefinitions;\n"
  + "const normalizeTriggerSql = globalThis.__normalizeTriggerSql;\n";
const { ensureTriggers, verifyTriggers } = await import(
  `data:text/javascript;base64,${Buffer.from(triggersSource).toString("base64")}`
);

function makeStore(options = {}) {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(`
    CREATE TABLE app_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE cycle_periods (id INTEGER PRIMARY KEY AUTOINCREMENT, tg_id INTEGER NOT NULL, start_date TEXT NOT NULL, end_date TEXT, end_unknown INTEGER NOT NULL DEFAULT 0, UNIQUE(tg_id, start_date));
    CREATE TABLE users (tg_id INTEGER PRIMARY KEY, points INTEGER NOT NULL DEFAULT 0, streak INTEGER NOT NULL DEFAULT 0, best_streak INTEGER NOT NULL DEFAULT 0, last_activity TEXT, updated_at INTEGER, pair_id INTEGER, role TEXT, partner_custom_name TEXT);
    CREATE TABLE daily_completions (pair_id INTEGER NOT NULL, tg_id INTEGER NOT NULL, day TEXT NOT NULL, completed_at INTEGER NOT NULL, PRIMARY KEY (pair_id, tg_id, day));
    CREATE TABLE savings (id INTEGER PRIMARY KEY AUTOINCREMENT, pair_id INTEGER, collected INTEGER NOT NULL DEFAULT 0, target INTEGER NOT NULL);
    CREATE TABLE savings_deposits (saving_id INTEGER NOT NULL, amount INTEGER NOT NULL, tg_id INTEGER, created_at INTEGER);
    CREATE TABLE pairs (id INTEGER PRIMARY KEY AUTOINCREMENT, code TEXT, name1 TEXT, user_a INTEGER NOT NULL DEFAULT 1, user_b INTEGER NOT NULL DEFAULT 0, started_at TEXT, created_at INTEGER, updated_at INTEGER, awaiting_return INTEGER NOT NULL DEFAULT 0, last_partner INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE pair_members (tg_id INTEGER, pair_id INTEGER, role TEXT, joined_at INTEGER, UNIQUE(pair_id, role));
    CREATE TABLE member_stats (pair_id INTEGER, pair_id_copy INTEGER, tg_id INTEGER, points INTEGER, streak INTEGER, best_streak INTEGER, last_activity TEXT, updated_at INTEGER, PRIMARY KEY (pair_id, tg_id));
    CREATE TABLE movies (id INTEGER PRIMARY KEY AUTOINCREMENT, pair_id INTEGER);
    CREATE TABLE movie_ratings (movie_id INTEGER, tg_id INTEGER, rating INTEGER);
    CREATE TABLE movie_groups (id TEXT PRIMARY KEY, pair_id INTEGER);
    CREATE TABLE movie_group_items (group_id TEXT, movie_id INTEGER, pair_id INTEGER);
    CREATE TABLE goals (id INTEGER PRIMARY KEY AUTOINCREMENT, pair_id INTEGER);
    CREATE TABLE goal_items (goal_id INTEGER, id INTEGER, pair_id INTEGER);
    CREATE TABLE contacts (id INTEGER PRIMARY KEY AUTOINCREMENT, pair_id INTEGER);
    CREATE TABLE contact_phones (contact_id INTEGER, phone TEXT);
    CREATE TABLE cycle_meds (id INTEGER PRIMARY KEY AUTOINCREMENT);
    CREATE TABLE cycle_med_logs (med_id INTEGER, date TEXT);
    CREATE TABLE health_meds (id INTEGER PRIMARY KEY AUTOINCREMENT);
    CREATE TABLE health_med_logs (med_id INTEGER, date TEXT);
    CREATE TABLE memories (id INTEGER PRIMARY KEY, pair_id INTEGER, photo_id INTEGER);
    CREATE TABLE wishes (id INTEGER PRIMARY KEY, pair_id INTEGER);
    CREATE TABLE photos (id INTEGER PRIMARY KEY, pair_id INTEGER, entity_type TEXT, entity_id INTEGER);
    CREATE TABLE photo_data_chunks (photo_id INTEGER, chunk_index INTEGER, size INTEGER, data BLOB);
  `);
  const state = { ddlWithMaintenance: null, ddlCount: 0, failRunOnce: null, failAllOnce: null };
  const maintenance = () => sqlite.prepare("SELECT value FROM app_meta WHERE key='maintenance_triggers'").get()?.value || null;
  const db = {
    async run(sql, binds) {
      if (/^\s*(?:CREATE|DROP)\s+TRIGGER/i.test(sql)) {
        state.ddlCount += 1;
        if (state.ddlWithMaintenance === null) state.ddlWithMaintenance = maintenance();
      }
      if (state.failRunOnce && state.failRunOnce(sql)) {
        state.failRunOnce = null;
        throw new Error("injected install failure");
      }
      if (options.failRun && options.failRun(sql)) throw new Error("injected install failure");
      return binds ? sqlite.prepare(sql).run(...binds) : sqlite.prepare(sql).run();
    },
    async all(sql, binds) {
      if (state.failAllOnce && state.failAllOnce(sql)) {
        state.failAllOnce = null;
        throw new Error("injected verification failure");
      }
      return binds ? sqlite.prepare(sql).all(...binds) : sqlite.prepare(sql).all();
    },
    async get(sql, binds) {
      return binds ? sqlite.prepare(sql).get(...binds) : sqlite.prepare(sql).get();
    }
  };
  globalThis.__triggerDb = db;
  return { sqlite, db, state, maintenance,
    rows: () => sqlite.prepare("SELECT name, sql FROM sqlite_master WHERE type='trigger' ORDER BY name").all(),
    installAll: () => { for (const trigger of TRIGGERS) sqlite.exec(trigger.sql); },
    clearMaintenance: () => sqlite.prepare("DELETE FROM app_meta WHERE key='maintenance_triggers'").run()
  };
}

function makeOutdated(store, name) {
  const trigger = TRIGGERS.find((t) => t.name === name);
  store.sqlite.exec(`DROP TRIGGER "${name}"`);
  store.sqlite.exec(trigger.sql.replace("points = points + 10", "points = points + 1"));
}

test("A-7: missing trigger enables maintenance before DDL and clears only after full verification", async () => {
  const store = makeStore();
  store.installAll();
  store.sqlite.exec("DROP TRIGGER daily_completions_xp_after_insert");
  store.clearMaintenance();
  equal(store.maintenance(), null);

  const result = await ensureTriggers();
  equal(store.state.ddlWithMaintenance, "1", "maintenance должен быть включён до первого DROP/CREATE");
  equal(store.maintenance(), null, "maintenance снимается после успешной проверки");
  equal(auditDefs(result).ok, true);
  equal(store.rows().length, TRIGGERS.length);
});

test("A-7: outdated trigger enables maintenance and is reinstalled", async () => {
  const store = makeStore();
  store.installAll();
  makeOutdated(store, "daily_completions_xp_after_insert");
  store.clearMaintenance();

  await ensureTriggers();
  equal(store.state.ddlWithMaintenance, "1");
  equal(store.maintenance(), null);
  equal(auditDefs(store.rows()).ok, true);
});

test("A-7: obsolete trigger not in definitions is dropped under maintenance", async () => {
  const store = makeStore();
  store.installAll();
  store.sqlite.exec("CREATE TRIGGER obsolete_photo_limit BEFORE INSERT ON photos BEGIN SELECT RAISE(ABORT,'OLD_LIMIT'); END");
  store.clearMaintenance();

  await ensureTriggers();
  equal(store.state.ddlWithMaintenance, "1", "удаление устаревшего триггера идёт под maintenance");
  equal(store.maintenance(), null);
  ok(!store.rows().some((row) => row.name === "obsolete_photo_limit"), "устаревший триггер должен быть удалён");
  equal(auditDefs(store.rows()).ok, true);
});

test("A-7: interruption after DROP leaves maintenance on; retry recovers and clears it", async () => {
  const store = makeStore();
  store.installAll();
  makeOutdated(store, "daily_completions_xp_after_insert");
  store.clearMaintenance();
  // После DROP старого триггера падает первая попытка CREATE этого же триггера.
  store.state.failRunOnce = (sql) => /CREATE TRIGGER.*daily_completions_xp_after_insert/i.test(sql);

  await rejects(() => ensureTriggers(), /injected install failure/);
  equal(store.maintenance(), "1", "после сбоя maintenance остаётся включённым");
  equal(store.rows().some((r) => r.name === "daily_completions_xp_after_insert"), false);

  store.state.failRunOnce = null;
  await ensureTriggers();
  equal(auditDefs(store.rows()).ok, true);
  equal(store.maintenance(), null, "повторный запуск снимает maintenance после полной проверки");
});

test("A-7: failed final verification keeps maintenance locked", async () => {
  const store = makeStore();
  store.installAll();
  store.clearMaintenance();
  // Первый вызов listTriggers (до установки) проходит, второй (финальная проверка) падает.
  let seen = 0;
  store.state.failAllOnce = (sql) => {
    if (!/sqlite_master WHERE type\s*=\s*'trigger'/i.test(sql)) return false;
    seen += 1;
    return seen === 2;
  };

  await rejects(() => ensureTriggers(), /injected verification failure/);
  equal(store.maintenance(), "1");
  equal(auditDefs(store.rows()).ok, true);

  store.state.failAllOnce = null;
  await ensureTriggers();
  equal(store.maintenance(), null);
});

test("A-7: stale maintenance flag with healthy triggers is cleared after verification", async () => {
  const store = makeStore();
  store.installAll();
  store.sqlite.prepare("INSERT OR REPLACE INTO app_meta(key,value) VALUES('maintenance_triggers','1')").run();
  await ensureTriggers();
  equal(store.maintenance(), null);
  equal(auditDefs(store.rows()).ok, true);
});

test("A-1: API mutations fail closed during maintenance while reads stay available", async () => {
  const base64Source = readFileSync(join(root, "tgcloud/lib/base64.js"), "utf8").replace(/^export /gm, "");
  const workerSource = readFileSync(join(root, "tgcloud/lib/worker.js"), "utf8")
    .replace(/^import \{ decodeBase64Bytes, encodeBase64Bytes \} from '\.\/base64\.js';?\s*$/m, () => base64Source)
    .replace(/^import .* from 'sdk';?\s*$/m, "const sdkTasks = { enqueue: async () => {} };");
  const { api, HttpError } = await import(`data:text/javascript;base64,${Buffer.from(workerSource).toString("base64")}`);
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(`CREATE TABLE app_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE users (tg_id INTEGER PRIMARY KEY, first_name TEXT, username TEXT, display_name TEXT, created_at INTEGER, updated_at INTEGER, points INTEGER DEFAULT 0, streak INTEGER DEFAULT 0, best_streak INTEGER DEFAULT 0, last_activity TEXT, role TEXT DEFAULT 'a', pair_id INTEGER);
    CREATE TABLE pairs (id INTEGER PRIMARY KEY AUTOINCREMENT, code TEXT, name1 TEXT, name2 TEXT, user_a INTEGER, user_b INTEGER DEFAULT 0, started_at TEXT, created_at INTEGER, updated_at INTEGER, timezone TEXT, awaiting_return INTEGER DEFAULT 0, last_partner INTEGER DEFAULT 0);
    CREATE TABLE pair_members (tg_id INTEGER PRIMARY KEY, pair_id INTEGER, role TEXT, joined_at INTEGER);`);
  sqlite.prepare("INSERT INTO app_meta(key,value) VALUES('maintenance_triggers','1')").run();
  const wrap = (sql, args = []) => ({
    async first() { return sqlite.prepare(sql).get(...args) ?? null; },
    async all() { return { results: sqlite.prepare(sql).all(...args) }; },
    async run() { const r = sqlite.prepare(sql).run(...args); return { meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } }; }
  });
  const env = { DB: { prepare(sql) { return { bind(...args) { return wrap(sql, args); }, ...wrap(sql) }; } }, PRIVATE_BOT: "false", OWNER_IDS: "" };
  const req = (method) => ({
    method, tgUser: { id: 1, first_name: "Тест", username: "test" },
    headers: { get: () => null },
    async text() { return "{}"; }
  });
  const url = new URL("https://test.local/api/state");
  const read = await api(req("GET"), env, url, null);
  equal(read.status, 200, "read-only запрос не блокируется");
  await assert.rejects(() => api(req("POST"), env, url, null), (error) =>
    error instanceof HttpError && error.status === 503 && error.code === "TRIGGER_MAINTENANCE");
  sqlite.prepare("DELETE FROM app_meta WHERE key='maintenance_triggers'").run();
  const write = await api(req("POST"), env, new URL("https://test.local/api/pair/create"), null);
  equal(write.status, 200, "после снятия maintenance запись возобновляется");
});

test("A-1: verifyTriggers failure skips trigger-dependent cron tasks but runs isolated cleanups", async () => {
  const tickSource = readFileSync(join(root, "tgcloud/tasks/notificationTick.js"), "utf8")
    .replace(/^import .* from '\.\.\/lib\/worker\.js';?\s*$/m, "")
    .replace(/^import .* from '\.\.\/lib\/env\.js';?\s*$/m, "")
    .replace(/^import .* from '\.\.\/lib\/triggers\.js';?\s*$/m, "")
    .replace(/^export default async function \(\) \{/m,
      "export default async function () {\n"
      + "  const { sendDigests, sendCycleReminders, sendHealthReminders, photoUploadCleanupExpired } = globalThis.__tickDeps;\n"
      + "  const makeEnvAsync = globalThis.__tickEnv;\n"
      + "  const verifyTriggers = globalThis.__tickVerify;");
  const tick = (await import(`data:text/javascript;base64,${Buffer.from(tickSource).toString("base64")}`)).default;

  const calls = [];
  const cleanups = [];
  globalThis.__tickEnv = async () => ({
    DB: {
      prepare(sql) {
        return {
          bind() { return { async run() { cleanups.push(sql); } }; },
          async first() { return null; }
        };
      }
    }
  });
  globalThis.__tickVerify = async () => { calls.push("verifyTriggers"); throw new Error("triggers outdated"); };
  globalThis.__tickDeps = {
    sendDigests: async () => calls.push("sendDigests"),
    sendCycleReminders: async () => calls.push("sendCycleReminders"),
    sendHealthReminders: async () => calls.push("sendHealthReminders"),
    photoUploadCleanupExpired: async () => { calls.push("photoUploadCleanupExpired"); return { uploads: 0, chunks: 0 }; }
  };

  await tick();
  equal(calls.includes("sendDigests"), false, "зависимые от триггеров задачи не запускаются");
  equal(calls.includes("sendCycleReminders"), false);
  equal(calls.includes("sendHealthReminders"), false);
  equal(cleanups.some((sql) => /rate_limits/i.test(sql)), true, "независимая очистка выполняется");
  equal(cleanups.some((sql) => /telegram_action_tokens/i.test(sql)), true);
  equal(cleanups.some((sql) => /telegram_notification_widgets/i.test(sql)), true);
  equal(calls.includes("photoUploadCleanupExpired"), true, "очистка просроченных загрузок фото запускается");
});

test("A-1 / §4: failure of one cleanup does not block other cleanups or notifications", async () => {
  const tickSource = readFileSync(join(root, "tgcloud/tasks/notificationTick.js"), "utf8")
    .replace(/^import .* from '\.\.\/lib\/worker\.js';?\s*$/m, "")
    .replace(/^import .* from '\.\.\/lib\/env\.js';?\s*$/m, "")
    .replace(/^import .* from '\.\.\/lib\/triggers\.js';?\s*$/m, "")
    .replace(/^export default async function \(\) \{/m,
      "export default async function () {\n"
      + "  const { sendDigests, sendCycleReminders, sendHealthReminders, photoUploadCleanupExpired } = globalThis.__tickDeps;\n"
      + "  const makeEnvAsync = globalThis.__tickEnv;\n"
      + "  const verifyTriggers = globalThis.__tickVerify;");
  const tick = (await import(`data:text/javascript;base64,${Buffer.from(tickSource).toString("base64")}`)).default;

  const cleanups = [];
  const calls = [];
  globalThis.__tickEnv = async () => ({
    DB: {
      prepare(sql) {
        return {
          bind() { return { async run() { cleanups.push(sql); if (/rate_limits/i.test(sql)) throw new Error("cleanup failed"); } }; },
          async first() { return null; }
        };
      }
    }
  });
  globalThis.__tickVerify = async () => calls.push("verifyTriggers");
  globalThis.__tickDeps = {
    sendDigests: async () => calls.push("sendDigests"),
    sendCycleReminders: async () => calls.push("sendCycleReminders"),
    sendHealthReminders: async () => calls.push("sendHealthReminders"),
    photoUploadCleanupExpired: async () => { calls.push("photoUploadCleanupExpired"); return { uploads: 0, chunks: 0 }; }
  };

  await tick();
  equal(cleanups.some((sql) => /telegram_action_tokens/i.test(sql)), true);
  equal(cleanups.some((sql) => /telegram_notification_widgets/i.test(sql)), true);
  equal(calls.includes("photoUploadCleanupExpired"), true);
  equal(calls.includes("sendDigests"), true);
  equal(calls.includes("sendCycleReminders"), true);
  equal(calls.includes("sendHealthReminders"), true);
});
