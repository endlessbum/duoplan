// PD-PHOTOS-002: фотография желания хранится как оригинал и подчиняется
// видимости личного желания.
import { test } from "node:test";
import { equal, ok } from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { TRIGGERS } from "../tgcloud/lib/triggers-defs.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const base64Source = readFileSync(join(root, "tgcloud/lib/base64.js"), "utf8").replace(/^export /gm, "");
const workerSource = readFileSync(join(root, "tgcloud/lib/worker.js"), "utf8")
  .replace(/^import \{ decodeBase64Bytes, encodeBase64Bytes \} from '\.\/base64\.js';?\s*$/m, () => base64Source)
  .replace(/^import .* from 'sdk';?\s*$/m, "");
const { api, HttpError } = await import(`data:text/javascript;base64,${Buffer.from(workerSource).toString("base64")}`);
const photoBytes = new Uint8Array(readFileSync(join(root, "tests/fixtures/photos/sample.jpg")));
const photoBase64 = Buffer.from(photoBytes).toString("base64");
const photoSha = createHash("sha256").update(photoBytes).digest("hex");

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
  return { _db: db, prepare(sql) { return { bind(...args) { return wrap(sql, args); }, ...wrap(sql) }; } };
}

function makeRequest(method, body, userId = 1) {
  const text = body === undefined ? "" : JSON.stringify(body);
  const headers = { "content-length": String(Buffer.byteLength(text)), "x-timezone": "Europe/Moscow", "x-request-id": "wish-photo-test" };
  return {
    method,
    tgUser: { id: userId, first_name: `User${userId}`, username: `user${userId}` },
    headers: { get: (name) => headers[String(name).toLowerCase()] ?? null },
    async text() { return text; },
    async json() { return body ?? {}; },
  };
}

async function call(env, method, path, body, userId = 1) {
  try {
    const response = await api(makeRequest(method, body, userId), env, new URL(`https://test.local${path}`), null);
    return { status: 200, body: JSON.parse(response.body) };
  } catch (error) {
    if (error instanceof HttpError) return { status: error.status, body: { code: error.code, error: error.message } };
    throw error;
  }
}

async function setup() {
  const db = createD1();
  const env = { DB: db, PRIVATE_BOT: "false", OWNER_IDS: "" };
  await call(env, "GET", "/api/state", undefined, 1);
  for (const trigger of TRIGGERS) db._db.exec(trigger.sql);
  await call(env, "POST", "/api/pair/create", {}, 1);
  await call(env, "GET", "/api/state", undefined, 2);
  db._db.prepare("UPDATE pairs SET user_b=2 WHERE user_a=1").run();
  const shared = await call(env, "POST", "/api/wishes", { body: "Велосипед" }, 1);
  equal(shared.status, 200);
  const secret = await call(env, "POST", "/api/wishes", { body: "Сюрприз", is_private: true }, 1);
  equal(secret.status, 200);
  return { db, env, sharedId: shared.body.wish_id, secretId: secret.body.wish_id };
}

async function uploadWishPhoto(env, wishId, userId = 1) {
  return await call(env, "POST", "/api/photos", {
    entity_type: "wish", entity_id: wishId, filename: "wish.jpg", mime_type: "image/jpeg", data_base64: photoBase64
  }, userId);
}

async function downloadPhoto(env, photoId, userId = 1) {
  const meta = await call(env, "GET", `/api/photos/${photoId}`, undefined, userId);
  if (meta.status !== 200) return meta;
  const part = await call(env, "GET", `/api/photos/${photoId}/chunk?offset=0&length=${meta.body.size}`, undefined, userId);
  if (part.status !== 200) return part;
  return { status: 200, body: { ...meta.body, data_base64: part.body.data_base64 } };
}

test("wish photo: original is attached, returned in state and survives download", async () => {
  const { env, sharedId } = await setup();
  const uploaded = await uploadWishPhoto(env, sharedId);
  equal(uploaded.status, 200, JSON.stringify(uploaded.body));
  equal(uploaded.body.photo.sha256, photoSha);
  const state = await call(env, "GET", "/api/state", undefined, 1);
  const wish = state.body.wishes.find((row) => Number(row.id) === Number(sharedId));
  ok(wish && Number(wish.photo_id) === Number(uploaded.body.photo.id));
  const downloaded = await downloadPhoto(env, uploaded.body.photo.id, 2);
  equal(downloaded.status, 200, JSON.stringify(downloaded.body));
  equal(downloaded.body.sha256, photoSha);
  ok(Buffer.from(downloaded.body.data_base64, "base64").equals(Buffer.from(photoBytes)));
});

test("wish photo: private wish photo is hidden from partner until sharing", async () => {
  const { env, secretId } = await setup();
  const uploaded = await uploadWishPhoto(env, secretId);
  equal(uploaded.status, 200, JSON.stringify(uploaded.body));
  const photoId = uploaded.body.photo.id;
  const hiddenMeta = await call(env, "GET", `/api/photos/${photoId}`, undefined, 2);
  equal(hiddenMeta.status, 404);
  const hiddenChunk = await call(env, "GET", `/api/photos/${photoId}/chunk?offset=0&length=10`, undefined, 2);
  equal(hiddenChunk.status, 404);
  const partnerUpload = await uploadWishPhoto(env, secretId, 2);
  equal(partnerUpload.status, 403);
  equal(partnerUpload.body.code, "WISH_NOT_OWNER");
  const shared = await call(env, "POST", `/api/wishes/${secretId}/share`, {}, 1);
  equal(shared.status, 200);
  const visible = await call(env, "GET", `/api/photos/${photoId}`, undefined, 2);
  equal(visible.status, 200, JSON.stringify(visible.body));
});

test("wish photo: deleting the wish removes the photo and its chunks", async () => {
  const { db, env, sharedId } = await setup();
  const uploaded = await uploadWishPhoto(env, sharedId);
  equal(uploaded.status, 200);
  const photoId = uploaded.body.photo.id;
  const removed = await call(env, "DELETE", `/api/wishes/${sharedId}`, undefined, 1);
  equal(removed.status, 200, JSON.stringify(removed.body));
  equal(Number(db._db.prepare("SELECT COUNT(*) AS n FROM photos WHERE id=?").get(photoId).n), 0);
  equal(Number(db._db.prepare("SELECT COUNT(*) AS n FROM photo_data_chunks WHERE photo_id=?").get(photoId).n), 0);
});

test("wish photo: schema before migrate still returns state and archive wishes", async () => {
  const { db, env } = await setup();
  db._db.exec("DROP TRIGGER IF EXISTS wishes_after_delete_cleanup");
  db._db.exec("ALTER TABLE wishes DROP COLUMN photo_id");
  const state = await call(env, "GET", "/api/state", undefined, 1);
  equal(state.status, 200, JSON.stringify(state.body));
  ok(state.body.wishes.every((row) => row.photo_id === null));
  const archive = await call(env, "GET", "/api/archive?type=wishes&page=0", undefined, 1);
  equal(archive.status, 200, JSON.stringify(archive.body));
  ok(archive.body.items.every((row) => row.photo_id === null));
});

test("wish photo UI: square left of the title, cropped without touching the original", () => {
  const app = readFileSync(join(root, "public/app.js"), "utf8");
  const css = readFileSync(join(root, "public/app.css"), "utf8");
  const start = app.indexOf("function wishItem(");
  const block = app.slice(start, start + 2600);
  ok(block.includes('class="wish-photo" data-wish-photo="${Number(item.photo_id)}"'));
  ok(block.indexOf('class="wish-photo"') < block.indexOf('class="item-main"'), "фото должно быть слева от названия");
  ok(app.includes("render: renderWishPhoto") && app.includes("allowOutsideDialog: true"));
  ok(css.includes("object-fit: cover"), "кадрирование квадрата потеряно");
  ok(css.includes(".wish-photo { width: 42px; height: 42px; flex: 0 0 42px;"), "квадрат должен быть уменьшен в 4 раза");
  ok(app.includes('entityType: "wish"'), "диалоги желания не передают тип сущности фото");
  ok(app.includes("createdEntityId") && app.includes("wish_id"), "нет повторной загрузки без дубля желания");
});
