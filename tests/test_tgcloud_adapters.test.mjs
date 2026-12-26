// Telegram Serverless adapters: pure SQL compilation, endpoint and handler
// contracts (source level, because the sdk module only exists on the platform).
import { test } from "node:test";
import { ok, equal, throws } from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { compileQuery, isWriteQuery } from "../tgcloud/lib/sql-compile.js";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const read = (rel) => readFileSync(join(root, rel), "utf8");

test("compileQuery: rewrites bare placeholders to named :pN", () => {
  const { text, binds } = compileQuery("SELECT * FROM t WHERE a=? AND b=?", [1, "x"]);
  equal(text, "SELECT * FROM t WHERE a=:p1 AND b=:p2");
  deepEqualBinds(binds, { ":p1": 1, ":p2": "x" });
});

test("compileQuery: keeps ? inside strings, quoted identifiers and comments", () => {
  const { text, binds } = compileQuery(
    "SELECT '?', \"a?\", `b?`, [c?] FROM t -- d?\n WHERE x=? /* e? */",
    [7]
  );
  equal(text, "SELECT '?', \"a?\", `b?`, [c?] FROM t -- d?\n WHERE x=:p1 /* e? */");
  deepEqualBinds(binds, { ":p1": 7 });
});

test("compileQuery: escaped quotes do not end the literal", () => {
  const { text } = compileQuery("SELECT 'it''s ?' AS s WHERE x=?", [1]);
  equal(text, "SELECT 'it''s ?' AS s WHERE x=:p1");
});

test("compileQuery: ?NNN is not rewritten", () => {
  const { text, binds } = compileQuery("SELECT ?1", []);
  equal(text, "SELECT ?1");
  equal(binds, null);
});

test("compileQuery: without params leaves plain SQL untouched", () => {
  const { text, binds } = compileQuery("SELECT 1", []);
  equal(text, "SELECT 1");
  equal(binds, null);
});

test("compileQuery: parameter count mismatch throws a clear error", () => {
  throws(() => compileQuery("SELECT ? + ?", [1]), /parameter mismatch/i);
  throws(() => compileQuery("SELECT ?", [1, 2]), /parameter mismatch/i);
});

test("compileQuery: undefined parameter values are still bound as placeholders", () => {
  const { text, binds } = compileQuery("UPDATE t SET a=? WHERE id=?", [null, 5]);
  equal(text, "UPDATE t SET a=:p1 WHERE id=:p2");
  deepEqualBinds(binds, { ":p1": null, ":p2": 5 });
});

test("isWriteQuery: detects write statements after whitespace and comments", () => {
  ok(isWriteQuery("INSERT OR IGNORE INTO t VALUES(1)"));
  ok(isWriteQuery("  UPDATE t SET a=1"));
  ok(isWriteQuery("/* c */\nDELETE FROM t"));
  ok(!isWriteQuery("SELECT * FROM t"));
  ok(!isWriteQuery("WITH x AS (SELECT 1) SELECT * FROM x"));
});

test("db facade: batch is sequential and clearly documented as non-atomic", () => {
  const src = read("tgcloud/lib/db.js");
  ok(/for \(const rawStatement of statements\)/.test(src), "batch выполняет команды по очереди");
  ok(/NOT atomic/.test(src), "batch без пометки о неатомарности");
  ok(!/\bBEGIN\b/.test(src.replace(/\/\/.*$/gm, "")), "BEGIN не имитируется");
});

test("endpoint api: requires verified initData.user and maps HttpError/EndpointError", () => {
  const src = read("tgcloud/endpoints/api.js");
  ok(src.includes("ctx?.initData?.user?.id"), "endpoint должен требовать ctx.initData.user");
  ok(src.includes("EndpointError"), "ошибки отдаются через EndpointError");
  ok(src.includes("makeEnvAsync"), "конфигурация подгружается асинхронно");
  ok(!/process\.env/.test(src), "секреты не читаются из process.env");
});

test("handlers: message/callback_query/widget_query route through update processor", () => {
  for (const name of ["message", "callback_query", "widget_query"]) {
    const src = read(`tgcloud/handlers/${name}.js`);
    ok(src.includes("processUpdate"), `${name} должен идти через processUpdate`);
  }
  const bot = read("tgcloud/lib/bot.js");
  ok(bot.includes("makeEnvAsync"), "handler берёт конфигурацию из kv");
  ok(!/process\.env/.test(bot), "handler не читает process.env");
});

test("env: personal ids and API keys are not hardcoded", () => {
  const src = read("tgcloud/lib/env.js");
  ok(!/OWNER_IDS:\s*['"]\d/.test(src), "OWNER_IDS не должен быть захардкожен");
  ok(!/OMDB_API_KEY:\s*['"](?!config:)[^'"]+/.test(src), "OMDB_API_KEY не должен быть захардкожен");
  ok(!/TMDB_API_KEY:\s*['"](?!config:)[^'"]+/.test(src), "TMDB_API_KEY не должен быть захардкожен");
  ok(src.includes("kv.get"), "конфигурация читается из kv");
});

function deepEqualBinds(actual, expected) {
  const copy = { ...actual };
  delete copy.__paramCount;
  equal(JSON.stringify(Object.entries(copy)), JSON.stringify(Object.entries(expected)));
}

test("endpoint api: тело кодируется один раз, потоком, без stage-логов на запрос", () => {
  const src = read("tgcloud/endpoints/api.js");
  ok(!src.includes("JSON.stringify(input"), "вход не сериализуется целиком ради лога");
  ok(/bodyBytes\.byteLength/.test(src), "content-length считается по готовому буферу");
  ok(/getReader\(\)/.test(src), "тело отдаётся потоком для readJson");
  ok(!/endpoint_enter|body_received/.test(src), "пошаговые PHOTO_STAGE-логи убраны из каждого запроса");
});

test("tasks: фоновые задачи рейтингов и уведомлений партнёра; фото-логи по флагу", () => {
  const ratings = read("tgcloud/tasks/refreshMovieRatings.js");
  ok(ratings.includes("refreshMovieRatingsForPair"), "задача рейтингов не вызывает refreshMovieRatingsForPair");
  const presence = read("tgcloud/tasks/notifyPartnerPresence.js");
  ok(presence.includes("deliverPresenceNotice"), "задача уведомления не вызывает deliverPresenceNotice");
  const worker = read("tgcloud/lib/worker.js");
  ok(worker.includes('sdkTasks.enqueue("refreshMovieRatings"'), "рейтинги не ставятся в очередь");
  ok(worker.includes('sdkTasks.enqueue("notifyPartnerPresence"'), "уведомление партнёра не ставится в очередь");
  ok(worker.includes("if (!globalThis.__DUOPLAN_PHOTO_DEBUG) return;"), "пошаговые фото-логи должны быть под флагом");
});
