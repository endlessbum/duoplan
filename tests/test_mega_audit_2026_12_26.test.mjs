// Mega-audit 2026-12-26 fixes: background enqueue without ctx.waitUntil,
// upload rate-limit bucket, contacts lock, rate-limit feedback, upload cancel,
// scroll restore, deepEqual key check.
import { test } from "node:test";
import { equal, ok } from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { TRIGGERS } from "../tgcloud/lib/triggers-defs.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const workerSource = readFileSync(join(root, "tgcloud/lib/worker.js"), "utf8");
const appSource = readFileSync(join(root, "public/app.js"), "utf8");

const base64Source = readFileSync(join(root, "tgcloud/lib/base64.js"), "utf8").replace(/^export /gm, "");
globalThis.__enqueued = [];
const runtimeSource = workerSource
  .replace(/^import \{ decodeBase64Bytes, encodeBase64Bytes \} from '\.\/base64\.js';?\s*$/m, () => base64Source)
  .replace(/^import .* from 'sdk';?\s*$/m, "const sdkTasks = { enqueue: async (name, payload) => { globalThis.__enqueued.push([name, payload]); } };");
const { api, HttpError } = await import(`data:text/javascript;base64,${Buffer.from(runtimeSource).toString("base64")}`);

function createD1() {
  const db = new DatabaseSync(":memory:");
  const wrap = (sql, args = []) => ({
    async first() { const row = db.prepare(sql).get(...args); return row === undefined ? null : row; },
    async all() { return { results: db.prepare(sql).all(...args) }; },
    async run() {
      const result = db.prepare(sql).run(...args);
      return { meta: { changes: Number(result.changes), last_row_id: Number(result.lastInsertRowid) } };
    },
  });
  return {
    _db: db,
    prepare(sql) { return { bind(...args) { return wrap(sql, args); }, ...wrap(sql) }; },
  };
}

function makeRequest(method, pathname, body, userId = 1) {
  const text = body === undefined ? "" : JSON.stringify(body);
  const headers = { "content-length": String(Buffer.byteLength(text)), "x-timezone": "Europe/Moscow" };
  return {
    method,
    tgUser: { id: userId, first_name: "User", username: "user" },
    headers: { get: (name) => headers[String(name).toLowerCase()] ?? null },
    async text() { return text; },
    async json() { return body ?? {}; },
  };
}

async function call(env, method, path, body, userId = 1) {
  const url = new URL(`https://test.local${path}`);
  try {
    const response = await api(makeRequest(method, path, body, userId), env, url, null);
    return { status: 200, body: JSON.parse(response.body) };
  } catch (error) {
    if (error instanceof HttpError) return { status: error.status, body: { code: error.code, error: error.message } };
    throw error;
  }
}

async function setupPair() {
  const db = createD1();
  const env = { DB: db, PRIVATE_BOT: "false", OWNER_IDS: "" };
  await call(env, "GET", "/api/state");
  for (const trigger of TRIGGERS) db._db.exec(trigger.sql);
  const pair = await call(env, "POST", "/api/pair/create", {});
  equal(pair.status, 200);
  ok(pair.body?.pair?.id, "пара не создана");
  return { db, env };
}

test("P0-2: state ставит refreshMovieRatings в очередь без ctx.waitUntil", async () => {
  globalThis.__enqueued = [];
  const { db, env } = await setupPair();
  db._db.prepare("INSERT INTO movies(pair_id, created_by, imdb_id, title, kind, watched, created_at) VALUES(1,1,'tt1234567','Фильм','movie',0,?)")
    .run(Math.floor(Date.now() / 1000));
  const res = await call(env, "GET", "/api/state");
  equal(res.status, 200);
  ok(globalThis.__enqueued.some(([name]) => name === "refreshMovieRatings"), "refreshMovieRatings не поставлен в очередь задач");
});

test("P0-2: worker не содержит новых ctx.waitUntil без enqueue-пути", () => {
  const callLines = workerSource.split("\n").filter((line) => /ctx\??\.waitUntil/.test(line) && !/^\s*\/\//.test(line));
  equal(callLines.length, 2, `ожидалось 2 fallback-строки ctx.waitUntil, найдено ${callLines.length}`);
  ok(workerSource.includes('sdkTasks.enqueue("refreshMovieRatings"'));
  ok(workerSource.includes('sdkTasks.enqueue("notifyPartnerPresence"'));
});

test("P1-5: чанки загрузок идут в отдельный bucket photo:", async () => {
  const { db, env } = await setupPair();
  const memory = await call(env, "POST", "/api/memories", { title: "Фото", body: "Текст", day: "2026-12-26" });
  equal(memory.status, 200);
  const commonBefore = db._db.prepare("SELECT COUNT(*) AS n FROM rate_limits WHERE bucket_key LIKE 'u:1:%'").get().n;
  const init = await call(env, "POST", "/api/photos/upload/init", {
    entity_type: "memory", entity_id: memory.body.memory_id, filename: "a.png", mime_type: "image/png", size: 64
  });
  equal(init.status, 200);
  const keys = db._db.prepare("SELECT bucket_key FROM rate_limits").all().map((row) => row.bucket_key);
  ok(keys.some((key) => key.startsWith("photo:1:")), "нет отдельного bucket загрузки");
  const commonAfter = db._db.prepare("SELECT COUNT(*) AS n FROM rate_limits WHERE bucket_key LIKE 'u:1:%'").get().n;
  equal(commonAfter, commonBefore, "загрузка всё ещё расходует общий лимит");
});

test("P1-6: кнопка контактов блокируется без партнёра", () => {
  const contacts = appSource.slice(appSource.indexOf("function renderContactsContent()"), appSource.indexOf("function renderContactsBody()"));
  ok(contacts.includes("contactsLocked = partnerMissing()"), "нет проверки partnerMissing в контактах");
  ok(contacts.includes("is-disabled"), "кнопка добавления контакта не получает is-disabled");
  ok(contacts.includes("Добавлять контакты можно, когда партнёр в пространстве"), "нет пояснения блокировки");
});

test("P1-5: 429 показывает sticky-тост с backoff и role=alert для ошибок", () => {
  ok(appSource.includes("function noteRateLimited()"), "нет обработчика 429");
  ok(appSource.includes("RATE_LIMIT_BACKOFF_MS"), "нет backoff-окна");
  ok(appSource.includes('toastEl.setAttribute("role", tone === "error" ? "alert" : "status")'), "тост не меняет role для ошибок");
  ok(appSource.includes("toastStickyActive && !sticky"), "обычный тост перетирает sticky");
});

test("P1-4: отмена загрузки фото и прогресс в МБ", () => {
  ok(appSource.includes('data-photo-action="cancel-upload"'), "нет кнопки отмены загрузки");
  ok(appSource.includes('"/api/photos/upload/cancel"'), "отмена не уведомляет сервер");
  ok(appSource.includes("photoSizeLabel(doneBytes)"), "прогресс не показывает байты");
  ok(appSource.includes('code === "PHOTO_UPLOAD_CANCELLED"'), "нет отдельного кода отмены");
});

test("P1-1/P1-2: render сохраняет прокрутку, deepEqual без сортировки ключей", () => {
  const render = appSource.slice(appSource.indexOf("function render()"), appSource.indexOf("function playXpGainAnimation"));
  ok(render.includes("preservedScrollY"), "render не сохраняет прокрутку");
  ok(appSource.includes("window.scrollTo(0, preservedScrollY)"), "прокрутка не восстанавливается");
  const deep = appSource.slice(appSource.indexOf("function deepEqual(a, b)"), appSource.indexOf("let lastInputBlur"));
  ok(!deep.includes("Object.keys(a).sort()"), "deepEqual по-прежнему сортирует ключи");
  ok(deep.includes("Object.prototype.hasOwnProperty.call(b, k)"), "deepEqual не проверяет ключи b");
});
