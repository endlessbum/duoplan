// PD-PHOTOS-006: idempotent upload completion, DB-level photo limits,
// concurrent wish replacement, idempotent deletion and schema-error handling.
import { test } from "node:test";
import { deepStrictEqual, equal, ok } from "node:assert/strict";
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

function createD1(options = {}) {
  const db = new DatabaseSync(":memory:");
  const bindArgs = (args = []) => args.map((value) => value instanceof Uint8Array ? Buffer.from(value) : value);
  const wrap = (sql, args = []) => ({
    async first() {
      if (options.failSql && options.failSql(sql)) { options.failSql = null; throw new Error("database disk image is malformed"); }
      const row = db.prepare(sql).get(...bindArgs(args));
      return row === undefined ? null : row;
    },
    async all() {
      if (options.failSql && options.failSql(sql)) { options.failSql = null; throw new Error("database disk image is malformed"); }
      return { results: db.prepare(sql).all(...bindArgs(args)) };
    },
    async run() {
      if (/RETURNING/i.test(sql)) {
        const rows = db.prepare(sql).all(...bindArgs(args));
        return { results: rows, meta: { changes: rows.length, last_row_id: Number(rows[0]?.id ?? 0) } };
      }
      const result = db.prepare(sql).run(...bindArgs(args));
      return { meta: { changes: Number(result.changes), last_row_id: Number(result.lastInsertRowid) } };
    }
  });
  return { _db: db, prepare(sql) { return { bind(...args) { return wrap(sql, args); }, ...wrap(sql) }; } };
}

function makeRequest(method, body, userId = 1) {
  const text = body === undefined ? "" : JSON.stringify(body);
  const headers = { "content-length": String(Buffer.byteLength(text)), "x-timezone": "Europe/Moscow", "x-request-id": "audit-photo-test" };
  return {
    method,
    tgUser: { id: userId, first_name: `User${userId}`, username: `user${userId}` },
    headers: { get: (name) => headers[String(name).toLowerCase()] ?? null },
    async text() { return text; },
    async json() { return body ?? {}; }
  };
}

async function call(env, method, path, body, userId = 1) {
  try {
    const response = await api(makeRequest(method, body, userId), env, new URL(`https://test.local${path}`), null);
    return { status: 200, body: JSON.parse(response.body) };
  } catch (error) {
    if (error instanceof HttpError) return { status: error.status, body: { code: error.code, error: error.message } };
    return { status: 500, body: { code: "RAW_ERROR", error: String(error?.message || error) } };
  }
}

async function setup(options = {}) {
  const db = createD1(options);
  const env = { DB: db, PRIVATE_BOT: "false", OWNER_IDS: "" };
  await call(env, "GET", "/api/state");
  for (const trigger of TRIGGERS) db._db.exec(trigger.sql);
  await call(env, "POST", "/api/pair/create", {});
  await call(env, "GET", "/api/state", undefined, 2);
  db._db.prepare("UPDATE pairs SET user_b=2 WHERE user_a=1").run();
  const memory = await call(env, "POST", "/api/memories", { title: "Фото", body: "Оригинал", day: "2026-12-25" });
  equal(memory.status, 200);
  const wish = await call(env, "POST", "/api/wishes", { body: "Велосипед" }, 1);
  equal(wish.status, 200);
  return { db, env, memoryId: memory.body.memory_id, wishId: wish.body.wish_id };
}

function jpegBytes(size) {
  const bytes = new Uint8Array(size);
  bytes.set([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
  bytes.set([0x4a, 0x46, 0x49, 0x46], 6);
  for (let i = 10; i < size - 2; i += 1) bytes[i] = (i * 31 + 7) & 255;
  bytes[size - 2] = 0xff;
  bytes[size - 1] = 0xd9;
  return bytes;
}

function chunkBody(upload, index, base64) {
  return { upload_id: upload.upload_id, index, data_base64: base64.slice(index * upload.chunk_size, (index + 1) * upload.chunk_size) };
}

async function prepareChunked(env, entityType, entityId, bytes) {
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const init = await call(env, "POST", "/api/photos/upload/init", {
    entity_type: entityType, entity_id: entityId, filename: "photo.jpg", mime_type: "image/jpeg", size: bytes.length, sha256
  });
  equal(init.status, 200, JSON.stringify(init.body));
  const base64 = Buffer.from(bytes).toString("base64");
  for (let index = 0; index < init.body.total_chunks; index += 1) {
    equal((await call(env, "POST", "/api/photos/upload/chunk", chunkBody(init.body, index, base64))).status, 200);
  }
  return init.body;
}

async function uploadDirect(env, entityType, entityId, extra = {}) {
  return await call(env, "POST", "/api/photos", {
    entity_type: entityType, entity_id: entityId, filename: "photo.jpg", mime_type: "image/jpeg",
    data_base64: photoBase64, ...extra
  });
}

test("finish retry: same upload returns the original result without a duplicate photo", async () => {
  const { db, env, memoryId } = await setup();
  const bytes = jpegBytes(1_900_000);
  const upload = await prepareChunked(env, "memory", memoryId, bytes);
  const first = await call(env, "POST", "/api/photos/upload/finish", { upload_id: upload.upload_id });
  equal(first.status, 200, JSON.stringify(first.body));
  const second = await call(env, "POST", "/api/photos/upload/finish", { upload_id: upload.upload_id });
  equal(second.status, 200, JSON.stringify(second.body));
  equal(second.body.photo.id, first.body.photo.id);
  equal(second.body.photo.sha256, first.body.photo.sha256);
  equal(Number(db._db.prepare("SELECT COUNT(*) AS n FROM photos").get().n), 1);
  equal(Number(db._db.prepare("SELECT COUNT(*) AS n FROM photo_data_chunks").get().n), Math.ceil(bytes.length / (512 * 1024)));
  equal(Number(db._db.prepare("SELECT COUNT(*) AS n FROM photo_upload_chunks").get().n), 0);
  const memory = db._db.prepare("SELECT photo_id FROM memories WHERE id=?").get(memoryId);
  equal(Number(memory.photo_id), Number(first.body.photo.id));
});

test("finish: state failure after saving a photo does not duplicate it on retry", async () => {
  const failState = { failSql: null };
  const { db, env, memoryId } = await setup(failState);
  const upload = await prepareChunked(env, "memory", memoryId, jpegBytes(1_900_000));
  failState.failSql = (sql) => /SELECT m\.id/.test(sql);
  const failed = await call(env, "POST", "/api/photos/upload/finish", { upload_id: upload.upload_id });
  equal(failed.status, 500);
  equal(Number(db._db.prepare("SELECT COUNT(*) AS n FROM photos").get().n), 1, "фото уже сохранено");
  equal(String(db._db.prepare("SELECT status FROM photo_uploads WHERE id=?").get(upload.upload_id).status), "completed");
  const retried = await call(env, "POST", "/api/photos/upload/finish", { upload_id: upload.upload_id });
  equal(retried.status, 200, JSON.stringify(retried.body));
  equal(Number(db._db.prepare("SELECT COUNT(*) AS n FROM photos").get().n), 1, "повтор не создаёт дубль");
  ok(Number(retried.body.photo.id) > 0);
});

test("finish: a new request after Mini App reload can safely replay the completed upload", async () => {
  const { db, env, memoryId } = await setup();
  const upload = await prepareChunked(env, "memory", memoryId, photoBytes);
  const first = await call(env, "POST", "/api/photos/upload/finish", { upload_id: upload.upload_id });
  equal(first.status, 200);
  // Mini App reloaded: all client state is gone, only the persisted upload id remains.
  await call(env, "GET", "/api/state");
  const replay = await call(env, "POST", "/api/photos/upload/finish", { upload_id: upload.upload_id });
  equal(replay.status, 200);
  equal(replay.body.photo.id, first.body.photo.id);
  equal(Number(db._db.prepare("SELECT COUNT(*) AS n FROM photos").get().n), 1);
});

test("finish: an upload interrupted by an unexpected DB error can be retried", async () => {
  const { db, env, memoryId } = await setup();
  const upload = await prepareChunked(env, "memory", memoryId, photoBytes);
  db._db.exec("CREATE TRIGGER test_finish_fail BEFORE INSERT ON photos BEGIN SELECT RAISE(ABORT, 'PHOTO_INSERT_FAIL'); END");
  const failed = await call(env, "POST", "/api/photos/upload/finish", { upload_id: upload.upload_id });
  equal(failed.status, 500);
  equal(String(db._db.prepare("SELECT status FROM photo_uploads WHERE id=?").get(upload.upload_id).status), "pending");
  equal(Number(db._db.prepare("SELECT COUNT(*) AS n FROM photos").get().n), 0);
  db._db.exec("DROP TRIGGER test_finish_fail");
  const retried = await call(env, "POST", "/api/photos/upload/finish", { upload_id: upload.upload_id });
  equal(retried.status, 200, JSON.stringify(retried.body));
  equal(Number(db._db.prepare("SELECT COUNT(*) AS n FROM photos").get().n), 1);
});

test("memory photo storage is unlimited: concurrent uploads all succeed beyond the old cap", async () => {
  const { db, env, memoryId } = await setup();
  for (let i = 0; i < 4; i += 1) {
    const uploaded = await uploadDirect(env, "memory", memoryId);
    equal(uploaded.status, 200, JSON.stringify(uploaded.body));
  }
  const [left, right, third] = await Promise.all([
    uploadDirect(env, "memory", memoryId),
    uploadDirect(env, "memory", memoryId),
    uploadDirect(env, "memory", memoryId)
  ]);
  for (const response of [left, right, third]) equal(response.status, 200, JSON.stringify(response.body));
  equal(Number(db._db.prepare("SELECT COUNT(*) AS n FROM photos WHERE entity_type='memory' AND entity_id=?").get(memoryId).n), 7);
  const state = await call(env, "GET", "/api/state");
  const memory = state.body.memories.find((row) => Number(row.id) === Number(memoryId));
  equal(memory.photo_ids.length, 5);
  equal(Number(memory.photo_count), 7);
  ok(!db._db.prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND name='photos_memory_limit_before_insert'").get(), "старый триггер лимита не должен устанавливаться");
});

test("wish replacement race leaves exactly one attached photo and no orphan chunks", async () => {
  const { db, env, wishId } = await setup();
  const initial = await uploadDirect(env, "wish", wishId);
  equal(initial.status, 200, JSON.stringify(initial.body));
  const oldId = Number(initial.body.photo.id);
  const [first, second] = await Promise.all([
    uploadDirect(env, "wish", wishId),
    uploadDirect(env, "wish", wishId)
  ]);
  equal(first.status, 200, JSON.stringify(first.body));
  equal(second.status, 200, JSON.stringify(second.body));
  const wish = db._db.prepare("SELECT photo_id FROM wishes WHERE id=?").get(wishId);
  const attached = Number(wish.photo_id);
  ok(attached > 0 && attached !== oldId);
  ok([Number(first.body.photo.id), Number(second.body.photo.id)].includes(attached), "привязано одно из новых фото");
  equal(Number(first.body.photo.id), attached, "проигравший возвращает итоговое фото");
  equal(Number(second.body.photo.id), attached, "проигравший возвращает итоговое фото");
  equal(Number(db._db.prepare("SELECT COUNT(*) AS n FROM photos").get().n), 1);
  equal(Number(db._db.prepare("SELECT COUNT(*) AS n FROM photos WHERE entity_type='wish' AND entity_id=?").get(wishId).n), 1);
  equal(Number(db._db.prepare("SELECT COUNT(*) AS n FROM photo_data_chunks").get().n), 0);
});

test("A-3: malformed percent-encoding in wish URL returns 400 INVALID_URL", async () => {
  const { env } = await setup();
  const bad = await call(env, "POST", "/api/wishes", { body: "Подарок", url: "https://example.com/?a=%ZZ" });
  equal(bad.status, 400);
  equal(bad.body.code, "INVALID_URL");
  const good = await call(env, "POST", "/api/wishes", { body: "Подарок", url: "https://example.com/?q=a%20b" });
  equal(good.status, 200);
});

test("A-4: concurrent chunked wish replacement stores the winner id in result_photo_id for both uploads", async () => {
  const { db, env, wishId } = await setup();
  const firstBytes = jpegBytes(700_000);
  const secondBytes = jpegBytes(900_000);
  const [firstUpload, secondUpload] = await Promise.all([
    prepareChunked(env, "wish", wishId, firstBytes),
    prepareChunked(env, "wish", wishId, secondBytes)
  ]);
  const [first, second] = await Promise.all([
    call(env, "POST", "/api/photos/upload/finish", { upload_id: firstUpload.upload_id }),
    call(env, "POST", "/api/photos/upload/finish", { upload_id: secondUpload.upload_id })
  ]);
  equal(first.status, 200, JSON.stringify(first.body));
  equal(second.status, 200, JSON.stringify(second.body));
  const attached = Number(db._db.prepare("SELECT photo_id FROM wishes WHERE id=?").get(wishId).photo_id);
  ok(attached > 0);
  equal(Number(first.body.photo.id), attached);
  equal(Number(second.body.photo.id), attached);
  for (const upload of [firstUpload, secondUpload]) {
    const row = db._db.prepare("SELECT result_photo_id FROM photo_uploads WHERE id=?").get(upload.upload_id);
    equal(Number(row.result_photo_id), attached, "result_photo_id должен указывать на существующее победившее фото");
    const replay = await call(env, "POST", "/api/photos/upload/finish", { upload_id: upload.upload_id });
    equal(replay.status, 200);
    equal(Number(replay.body.photo?.id), attached, "повторный finish возвращает то же фото");
  }
});

test("A-4: deleting the winning wish photo just before the completion UPDATE leaves no stale result_photo_id", async () => {
  const { db, env, wishId } = await setup();
  const upload = await prepareChunked(env, "wish", wishId, jpegBytes(700_000));
  const originalPrepare = env.DB.prepare.bind(env.DB);
  let removed = false;
  env.DB.prepare = (sql) => {
    const stmt = originalPrepare(sql);
    // Удаляем победившее фото непосредственно перед завершающим UPDATE:
    // атомарный CASE WHEN EXISTS должен записать NULL вместо мёртвого ID.
    if (/^UPDATE photo_uploads SET status='completed'/i.test(sql)) {
      const originalBind = stmt.bind.bind(stmt);
      stmt.bind = (...args) => {
        const bound = originalBind(...args);
        const originalFirst = bound.first.bind(bound);
        bound.first = async () => {
          if (!removed) {
            removed = true;
            const photoId = Number(db._db.prepare("SELECT photo_id FROM wishes WHERE id=?").get(wishId).photo_id);
            db._db.prepare("DELETE FROM photos WHERE id=?").run(photoId);
            db._db.prepare("UPDATE wishes SET photo_id=NULL WHERE id=?").run(wishId);
          }
          return originalFirst();
        };
        return bound;
      };
    }
    return stmt;
  };
  const finished = await call(env, "POST", "/api/photos/upload/finish", { upload_id: upload.upload_id });
  equal(finished.status, 200, JSON.stringify(finished.body));
  equal(finished.body.photo, null, "первичный ответ не показывает удалённое фото");
  const row = db._db.prepare("SELECT result_photo_id FROM photo_uploads WHERE id=?").get(upload.upload_id);
  equal(row.result_photo_id, null, "не сохраняем ID удалённой строки");
  const replay = await call(env, "POST", "/api/photos/upload/finish", { upload_id: upload.upload_id });
  equal(replay.status, 200);
  equal(replay.body.photo, null, "повторный ответ не показывает удалённое фото");
});

test("wish replacement with a large original cleans up losing chunks", async () => {
  const { db, env, wishId } = await setup();
  const firstBytes = jpegBytes(1_200_000);
  const secondBytes = jpegBytes(1_300_000);
  const [firstUpload, secondUpload] = await Promise.all([
    prepareChunked(env, "wish", wishId, firstBytes),
    prepareChunked(env, "wish", wishId, secondBytes)
  ]);
  const [first, second] = await Promise.all([
    call(env, "POST", "/api/photos/upload/finish", { upload_id: firstUpload.upload_id }),
    call(env, "POST", "/api/photos/upload/finish", { upload_id: secondUpload.upload_id })
  ]);
  equal(first.status, 200, JSON.stringify(first.body));
  equal(second.status, 200, JSON.stringify(second.body));
  const wish = db._db.prepare("SELECT photo_id FROM wishes WHERE id=?").get(wishId);
  equal(Number(wish.photo_id), Number(first.body.photo.id));
  const survivor = db._db.prepare("SELECT size FROM photos WHERE id=?").get(wish.photo_id);
  ok(Number(survivor.size) === firstBytes.length || Number(survivor.size) === secondBytes.length);
  equal(Number(db._db.prepare("SELECT COUNT(*) AS n FROM photos").get().n), 1);
  const orphanChunks = db._db.prepare("SELECT COUNT(*) AS n FROM photo_data_chunks c WHERE NOT EXISTS (SELECT 1 FROM photos p WHERE p.id=c.photo_id)").get().n;
  equal(Number(orphanChunks), 0);
});

test("direct upload: the same operation_id is idempotent after a lost response", async () => {
  const { db, env, memoryId } = await setup();
  const operationId = "op-direct-123";
  const first = await uploadDirect(env, "memory", memoryId, { operation_id: operationId });
  equal(first.status, 200, JSON.stringify(first.body));
  const replay = await uploadDirect(env, "memory", memoryId, { operation_id: operationId });
  equal(replay.status, 200, JSON.stringify(replay.body));
  equal(replay.body.photo.id, first.body.photo.id);
  equal(Number(db._db.prepare("SELECT COUNT(*) AS n FROM photos").get().n), 1);
});

test("photo deletion is idempotent and a second DELETE keeps state consistent", async () => {
  const { db, env, memoryId } = await setup();
  const first = await uploadDirect(env, "memory", memoryId);
  const second = await uploadDirect(env, "memory", memoryId);
  equal(first.status, 200);
  equal(second.status, 200);
  const firstId = Number(first.body.photo.id);
  const removed = await call(env, "DELETE", `/api/photos/${firstId}`);
  equal(removed.status, 200);
  const repeated = await call(env, "DELETE", `/api/photos/${firstId}`);
  equal(repeated.status, 200, JSON.stringify(repeated.body));
  const memory = repeated.body.memories.find((row) => Number(row.id) === Number(memoryId));
  deepStrictEqual(memory.photo_ids, [Number(second.body.photo.id)]);
  equal(Number(memory.photo_id), Number(second.body.photo.id));
  equal(Number(db._db.prepare("SELECT COUNT(*) AS n FROM photos").get().n), 1);
});

test("photo chunk read: missing photo_data_chunks table returns 503 instead of a raw crash", async () => {
  const { db, env, memoryId } = await setup();
  const uploaded = await uploadDirect(env, "memory", memoryId);
  equal(uploaded.status, 200);
  const photoId = Number(uploaded.body.photo.id);
  db._db.exec("DROP TABLE photo_data_chunks");
  const result = await call(env, "GET", `/api/photos/${photoId}/chunk?offset=0&length=10`);
  equal(result.status, 503);
  equal(result.body.code, "PHOTO_SCHEMA_PENDING");
});

test("state: a real DB error while loading photo lists is not swallowed", async () => {
  const options = { failSql: null };
  const { env } = await setup(options);
  options.failSql = (sql) => /FROM photos WHERE entity_type='memory'/.test(sql);
  const result = await call(env, "GET", "/api/state");
  equal(result.status, 500);
  ok(/database disk image is malformed/.test(result.body.error));
});

test("download ranges: 64/128/256/512 KiB and 1/2/4/8 parallel requests restore the same original", async () => {
  const { env, memoryId } = await setup();
  const bytes = jpegBytes(1_900_000);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const upload = await prepareChunked(env, "memory", memoryId, bytes);
  const finished = await call(env, "POST", "/api/photos/upload/finish", { upload_id: upload.upload_id });
  equal(finished.status, 200, JSON.stringify(finished.body));
  const photoId = Number(finished.body.photo.id);
  for (const chunkKb of [64, 128, 256, 512]) {
    const chunkSize = chunkKb * 1024;
    for (const parallel of [1, 2, 4, 8]) {
      const assembled = new Uint8Array(bytes.length);
      const offsets = [];
      for (let offset = 0; offset < bytes.length; offset += chunkSize) offsets.push(offset);
      for (let start = 0; start < offsets.length; start += parallel) {
        const batch = offsets.slice(start, start + parallel);
        const parts = await Promise.all(batch.map((offset) => call(env, "GET", `/api/photos/${photoId}/chunk?offset=${offset}&length=${Math.min(chunkSize, bytes.length - offset)}`)));
        for (let i = 0; i < batch.length; i += 1) {
          equal(parts[i].status, 200, JSON.stringify(parts[i].body));
          assembled.set(Buffer.from(parts[i].body.data_base64, "base64"), batch[i]);
        }
      }
      equal(createHash("sha256").update(assembled).digest("hex"), sha256, `${chunkKb} KiB × ${parallel}`);
      ok(Buffer.from(assembled).equals(Buffer.from(bytes)), `${chunkKb} KiB × ${parallel}: bytes differ`);
    }
  }
});

test("upload limit: the maximum allowed 16 MB original round-trips byte-for-byte", async () => {
  const { env, memoryId } = await setup();
  const bytes = jpegBytes(16 * 1024 * 1024);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const upload = await prepareChunked(env, "memory", memoryId, bytes);
  const finished = await call(env, "POST", "/api/photos/upload/finish", { upload_id: upload.upload_id });
  equal(finished.status, 200, JSON.stringify(finished.body));
  equal(finished.body.photo.size, bytes.length);
  equal(finished.body.photo.sha256, sha256);
});

test("upload limit: a 16 MB + 1 byte original is accepted through chunked transport", async () => {
  const { env, memoryId } = await setup();
  const bytes = jpegBytes(16 * 1024 * 1024 + 1);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const upload = await prepareChunked(env, "memory", memoryId, bytes);
  const finished = await call(env, "POST", "/api/photos/upload/finish", { upload_id: upload.upload_id });
  equal(finished.status, 200, JSON.stringify(finished.body));
  equal(finished.body.photo.size, bytes.length);
  equal(finished.body.photo.sha256, sha256);
});
