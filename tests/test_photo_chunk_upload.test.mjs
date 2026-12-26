// Chunked photo upload above the Serverless.call input limit.
// Temporary chunks live in SQLite BLOBs, so the upload path has no KV
// dependency, no listing calls and no eventual-consistency window.
import { test } from "node:test";
import { deepStrictEqual, equal, ok } from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { TRIGGERS } from "../tgcloud/lib/triggers-defs.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const store = new Map();
globalThis.__testKv = {
  async get() { throw Object.assign(new Error("kv must not be read"), { type: "UNAVAILABLE" }); },
  async set() { throw Object.assign(new Error("kv must not be written"), { type: "RATE_LIMITED" }); },
  async delete() { throw Object.assign(new Error("kv must not be deleted"), { type: "LIMIT_EXCEEDED" }); },
  async list() { throw Object.assign(new Error("kv listing must not be used"), { type: "RATE_LIMITED" }); },
  async getMany() { throw Object.assign(new Error("kv getMany must not be used"), { type: "UNAVAILABLE" }); },
};
const base64Source = readFileSync(join(root, "tgcloud/lib/base64.js"), "utf8").replace(/^export /gm, "");
const workerSource = readFileSync(join(root, "tgcloud/lib/worker.js"), "utf8")
  .replace(/^import \{ decodeBase64Bytes, encodeBase64Bytes \} from '\.\/base64\.js';?\s*$/m, () => base64Source)
  .replace(/^import .* from 'sdk';?\s*$/m, `const botApi = new Proxy({}, { get: () => async () => ({ message_id: 1 }) });
class InputFile { constructor(bytes, name, options = {}) { this.bytes = bytes; this.name = name; this.type = options.type; } }
const sdkFetch = async () => ({});
const kv = globalThis.__testKv;`);
const { api, HttpError } = await import(`data:text/javascript;base64,${Buffer.from(workerSource).toString("base64")}`);

function createD1() {
  const db = new DatabaseSync(":memory:");
  const bindArgs = (args = []) => args.map((value) => value instanceof Uint8Array ? Buffer.from(value) : value);
  const wrap = (sql, args = []) => ({
    async first() { const row = db.prepare(sql).get(...bindArgs(args)); return row === undefined ? null : row; },
    async all() { return { results: db.prepare(sql).all(...bindArgs(args)) }; },
    async run() {
      if (/RETURNING/i.test(sql)) {
        const rows = db.prepare(sql).all(...bindArgs(args));
        return { results: rows, meta: { changes: rows.length, last_row_id: Number(rows[0]?.id ?? 0) } };
      }
      const result = db.prepare(sql).run(...bindArgs(args));
      return { meta: { changes: Number(result.changes), last_row_id: Number(result.lastInsertRowid) } };
    },
  });
  return { _db: db, prepare(sql) { return { bind(...args) { return wrap(sql, args); }, ...wrap(sql) }; } };
}

function makeRequest(method, body, userId = 1) {
  const text = body === undefined ? "" : JSON.stringify(body);
  const headers = { "content-length": String(Buffer.byteLength(text)), "x-timezone": "Europe/Moscow", "x-request-id": "test-request-id" };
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
    return { status: 500, body: { code: "RAW_ERROR", error: String(error?.message || error) } };
  }
}


async function downloadPhoto(env, photoId, userId = 1) {
  const meta = await call(env, "GET", `/api/photos/${photoId}`, undefined, userId);
  if (meta.status !== 200) return meta;
  const pieces = [];
  let offset = 0;
  const total = Number(meta.body.size);
  const chunkSize = Number(meta.body.chunk_size) || 64 * 1024;
  while (offset < total) {
    const length = Math.min(chunkSize, total - offset);
    const part = await call(env, "GET", `/api/photos/${photoId}/chunk?offset=${offset}&length=${length}`, undefined, userId);
    if (part.status !== 200) return part;
    if (Number(part.body.offset) !== offset || Number(part.body.length) !== length) {
      throw new Error("unexpected chunk range");
    }
    pieces.push(Buffer.from(part.body.data_base64, "base64"));
    offset += length;
  }
  return { status: 200, body: { ...meta.body, data_base64: Buffer.concat(pieces).toString("base64") } };
}

async function setup() {
  const db = createD1();
  const env = { DB: db, PRIVATE_BOT: "false", OWNER_IDS: "" };
  await call(env, "GET", "/api/state");
  for (const trigger of TRIGGERS) db._db.exec(trigger.sql);
  await call(env, "POST", "/api/pair/create", {});
  const created = await call(env, "POST", "/api/memories", { title: "Фото", body: "Оригинал", day: "2026-12-25" });
  equal(created.status, 200);
  return { db, env, memoryId: created.body.memory_id };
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

async function initUpload(env, memoryId, bytes, options = {}) {
  const sha256 = options.sha256 === undefined ? createHash("sha256").update(bytes).digest("hex") : options.sha256;
  return await call(env, "POST", "/api/photos/upload/init", {
    entity_type: "memory", entity_id: memoryId, filename: options.filename || "IMG_1314.jpeg",
    mime_type: options.mime || "image/jpeg", size: bytes.length, ...(sha256 ? { sha256 } : {}),
  });
}

function chunkBody(upload, index, base64) {
  return { upload_id: upload.upload_id, index, data_base64: base64.slice(index * upload.chunk_size, (index + 1) * upload.chunk_size) };
}

async function uploadChunkedWith(env, memoryId, bytes, options = {}) {
  const init = await initUpload(env, memoryId, bytes, options);
  equal(init.status, 200, JSON.stringify(init.body));
  const base64 = Buffer.from(bytes).toString("base64");
  for (let index = 0; index < init.body.total_chunks; index += 1) {
    const chunk = await call(env, "POST", "/api/photos/upload/chunk", chunkBody(init.body, index, base64));
    equal(chunk.status, 200, JSON.stringify(chunk.body));
  }
  return await call(env, "POST", "/api/photos/upload/finish", { upload_id: init.body.upload_id });
}

async function uploadChunked(env, memoryId, bytes, options = {}) {
  return await uploadChunkedWith(env, memoryId, bytes, options);
}

test("chunked upload: 1.9 MB JPEG survives with matching SHA-256 and download bytes", async () => {
  const { db, env, memoryId } = await setup();
  const bytes = jpegBytes(1_900_000);
  const expected = createHash("sha256").update(bytes).digest("hex");
  const finished = await uploadChunked(env, memoryId, bytes);
  equal(finished.status, 200, JSON.stringify(finished.body));
  equal(finished.body.photo.size, bytes.length);
  equal(finished.body.photo.sha256, expected);
  const download = await downloadPhoto(env, finished.body.photo.id);
  equal(download.status, 200);
  ok(Buffer.from(download.body.data_base64, "base64").equals(Buffer.from(bytes)));
  equal(db._db.prepare("SELECT COUNT(*) AS n FROM photo_uploads WHERE status='completed'").get().n, 1, "завершённая операция хранится для идемпотентного повтора");
  equal(db._db.prepare("SELECT COUNT(*) AS n FROM photo_upload_chunks").get().n, 0, "временные части должны быть удалены");
  equal(store.size, 0);
});

test("temporary storage does not use KV: RATE_LIMITED, UNAVAILABLE and LIMIT_EXCEEDED are irrelevant", async () => {
  const { env, memoryId } = await setup();
  const finished = await uploadChunked(env, memoryId, jpegBytes(600_000));
  equal(finished.status, 200, JSON.stringify(finished.body));
  equal(store.size, 0, "KV не должен использоваться ни при init, ни при chunk, ни при finish");
});

test("chunked upload: INSERT failure leaves chunks for retry and retry succeeds", async () => {
  const { db, env, memoryId } = await setup();
  const bytes = jpegBytes(1_900_000);
  const base64 = Buffer.from(bytes).toString("base64");
  const init = await initUpload(env, memoryId, bytes);
  for (let index = 0; index < init.body.total_chunks; index += 1) {
    equal((await call(env, "POST", "/api/photos/upload/chunk", chunkBody(init.body, index, base64))).status, 200);
  }
  db._db.exec("CREATE TRIGGER test_photo_fail BEFORE INSERT ON photos BEGIN SELECT RAISE(ABORT, 'PHOTO_INSERT_FAIL'); END");
  const failed = await call(env, "POST", "/api/photos/upload/finish", { upload_id: init.body.upload_id });
  equal(failed.status, 500);
  equal(db._db.prepare("SELECT COUNT(*) AS n FROM photos").get().n, 0);
  equal(db._db.prepare("SELECT photo_id FROM memories WHERE id=?").get(memoryId).photo_id, null);
  equal(db._db.prepare("SELECT COUNT(*) AS n FROM photo_upload_chunks").get().n, init.body.total_chunks, "части не удаляются до успешного сохранения");
  db._db.exec("DROP TRIGGER test_photo_fail");
  const retried = await call(env, "POST", "/api/photos/upload/finish", { upload_id: init.body.upload_id });
  equal(retried.status, 200, JSON.stringify(retried.body));
  equal(db._db.prepare("SELECT COUNT(*) AS n FROM photos").get().n, 1);
  const linked = db._db.prepare("SELECT photo_id FROM memories WHERE id=?").get(memoryId).photo_id;
  ok(Number(linked) > 0);
});

test("chunked upload: UPDATE memories failure compensates inserted photo", async () => {
  const { db, env, memoryId } = await setup();
  const bytes = jpegBytes(1_900_000);
  db._db.exec("CREATE TRIGGER test_memory_photo_update_fail BEFORE UPDATE OF photo_id ON memories WHEN NEW.photo_id IS NOT NULL BEGIN SELECT RAISE(ABORT, 'MEMORY_UPDATE_FAIL'); END");
  const failed = await uploadChunked(env, memoryId, bytes);
  equal(failed.status, 500);
  equal(db._db.prepare("SELECT COUNT(*) AS n FROM photos").get().n, 0, "вставленное фото должно быть компенсировано");
  equal(db._db.prepare("SELECT photo_id FROM memories WHERE id=?").get(memoryId).photo_id, null);
  equal(db._db.prepare("SELECT COUNT(*) AS n FROM photo_upload_chunks").get().n > 0, true, "временные части остаются для повторной попытки");
});

test("chunked upload: missing part, wrong size and duplicate conflict are rejected", async () => {
  const { env, memoryId } = await setup();
  const bytes = jpegBytes(600_000);
  const base64 = Buffer.from(bytes).toString("base64");
  const init = await initUpload(env, memoryId, bytes);
  ok(init.body.total_chunks > 1);

  const missing = await call(env, "POST", "/api/photos/upload/finish", { upload_id: init.body.upload_id });
  equal(missing.status, 400);
  equal(missing.body.code, "PHOTO_UPLOAD_INCOMPLETE");

  const first = chunkBody(init.body, 0, base64);
  equal((await call(env, "POST", "/api/photos/upload/chunk", first)).status, 200);
  const retry = await call(env, "POST", "/api/photos/upload/chunk", first);
  equal(retry.status, 200);
  equal(retry.body.retry, true);

  const conflictBody = { ...first, data_base64: "A".repeat(first.data_base64.length) };
  const conflict = await call(env, "POST", "/api/photos/upload/chunk", conflictBody);
  equal(conflict.status, 409);
  equal(conflict.body.code, "PHOTO_CHUNK_CONFLICT");

  const wrongSize = { ...chunkBody(init.body, 1, base64) };
  wrongSize.data_base64 = wrongSize.data_base64.slice(0, -4);
  const wrong = await call(env, "POST", "/api/photos/upload/chunk", wrongSize);
  equal(wrong.status, 400);
  equal(wrong.body.code, "PHOTO_CHUNK_SIZE_MISMATCH");

  const outOfRange = await call(env, "POST", "/api/photos/upload/chunk", { ...chunkBody(init.body, 0, base64), index: init.body.total_chunks });
  equal(outOfRange.status, 400);
  equal(outOfRange.body.code, "INVALID_UPLOAD_CHUNK");
});

test("chunked upload: expired session and cancellation remove temporary chunks", async () => {
  const { db, env, memoryId } = await setup();
  const bytes = jpegBytes(600_000);
  const base64 = Buffer.from(bytes).toString("base64");
  const init = await initUpload(env, memoryId, bytes);
  equal((await call(env, "POST", "/api/photos/upload/chunk", chunkBody(init.body, 0, base64))).status, 200);

  db._db.prepare("UPDATE photo_uploads SET expires_at=0 WHERE id=?").run(init.body.upload_id);
  const expired = await call(env, "POST", "/api/photos/upload/finish", { upload_id: init.body.upload_id });
  equal(expired.status, 404);
  equal(expired.body.code, "PHOTO_UPLOAD_NOT_FOUND");
  equal(db._db.prepare("SELECT COUNT(*) AS n FROM photo_upload_chunks WHERE upload_id=?").get(init.body.upload_id).n, 0);

  const second = await initUpload(env, memoryId, bytes);
  equal((await call(env, "POST", "/api/photos/upload/chunk", chunkBody(second.body, 0, base64))).status, 200);
  const cancelled = await call(env, "POST", "/api/photos/upload/cancel", { upload_id: second.body.upload_id });
  equal(cancelled.status, 200);
  equal(db._db.prepare("SELECT COUNT(*) AS n FROM photo_upload_chunks WHERE upload_id=?").get(second.body.upload_id).n, 0);
  equal(db._db.prepare("SELECT COUNT(*) AS n FROM photo_uploads WHERE id=?").get(second.body.upload_id).n, 0);
});

test("chunked upload: checksum mismatch saves nothing and keeps session for retry", async () => {
  const { db, env, memoryId } = await setup();
  const bytes = jpegBytes(600_000);
  const failed = await uploadChunked(env, memoryId, bytes, { sha256: "0".repeat(64) });
  equal(failed.status, 400);
  equal(failed.body.code, "PHOTO_CHECKSUM_MISMATCH");
  equal(db._db.prepare("SELECT COUNT(*) AS n FROM photos").get().n, 0);
  ok(db._db.prepare("SELECT COUNT(*) AS n FROM photo_upload_chunks").get().n > 0);
});

test("chunked upload: second photo appends to the memory without a duplicate memory", async () => {
  const { db, env, memoryId } = await setup();
  const first = await uploadChunked(env, memoryId, jpegBytes(600_000));
  equal(first.status, 200);
  const second = await uploadChunked(env, memoryId, jpegBytes(700_000));
  equal(second.status, 200);
  equal(db._db.prepare("SELECT COUNT(*) AS n FROM photos").get().n, 2);
  equal(db._db.prepare("SELECT COUNT(*) AS n FROM memories").get().n, 1);
  const state = await call(env, "GET", "/api/state");
  const memory = state.body.memories.find((row) => Number(row.id) === Number(memoryId));
  deepStrictEqual(memory.photo_ids, [first.body.photo.id, second.body.photo.id]);
});

test("chunked upload: two photos upload concurrently without mixing parts", async () => {
  const { db, env, memoryId } = await setup();
  const secondMemory = await call(env, "POST", "/api/memories", { title: "Второе", body: "Тоже фото", day: "2026-12-25" });
  equal(secondMemory.status, 200);
  const firstBytes = jpegBytes(800_000);
  const secondBytes = jpegBytes(950_000);
  const firstInit = await initUpload(env, memoryId, firstBytes);
  const secondInit = await initUpload(env, secondMemory.body.memory_id, secondBytes);
  const firstBase64 = Buffer.from(firstBytes).toString("base64");
  const secondBase64 = Buffer.from(secondBytes).toString("base64");
  const max = Math.max(firstInit.body.total_chunks, secondInit.body.total_chunks);
  for (let index = 0; index < max; index += 1) {
    if (index < firstInit.body.total_chunks) equal((await call(env, "POST", "/api/photos/upload/chunk", chunkBody(firstInit.body, index, firstBase64))).status, 200);
    if (index < secondInit.body.total_chunks) equal((await call(env, "POST", "/api/photos/upload/chunk", chunkBody(secondInit.body, index, secondBase64))).status, 200);
  }
  const firstDone = await call(env, "POST", "/api/photos/upload/finish", { upload_id: firstInit.body.upload_id });
  const secondDone = await call(env, "POST", "/api/photos/upload/finish", { upload_id: secondInit.body.upload_id });
  equal(firstDone.status, 200, JSON.stringify(firstDone.body));
  equal(secondDone.status, 200, JSON.stringify(secondDone.body));
  const firstPhoto = await downloadPhoto(env, firstDone.body.photo.id);
  const secondPhoto = await downloadPhoto(env, secondDone.body.photo.id);
  ok(Buffer.from(firstPhoto.body.data_base64, "base64").equals(Buffer.from(firstBytes)));
  ok(Buffer.from(secondPhoto.body.data_base64, "base64").equals(Buffer.from(secondBytes)));
  equal(db._db.prepare("SELECT COUNT(*) AS n FROM photos").get().n, 2);
  equal(db._db.prepare("SELECT COUNT(*) AS n FROM photo_uploads WHERE status='completed'").get().n, 2);
  equal(db._db.prepare("SELECT COUNT(*) AS n FROM photo_upload_chunks").get().n, 0);
});

test("pure-JS Base64: works with no atob/btoa and rejects invalid data", async () => {
  const pure = await import("../tgcloud/lib/base64.js");
  const sample = Uint8Array.from([0, 1, 2, 250, 251, 252, 253, 254, 255, 65, 66, 67]);
  const encoded = pure.encodeBase64Bytes(sample);
  equal(encoded, Buffer.from(sample).toString("base64"));
  ok(Buffer.from(pure.decodeBase64Bytes(encoded)).equals(Buffer.from(sample)));
  equal(pure.detectBase64DecoderRuntime().decoder, "pure-js");

  for (const bad of ["A", "AAA", "A===", "AA=A", "@@@@", "AB=C", "AA==AA=="]) {
    let caught = null;
    try { pure.decodeBase64Bytes(bad); } catch (error) { caught = error; }
    ok(caught && caught.name === "Base64DecodeError", `Base64 ${bad} must be rejected`);
  }

  const savedAtob = globalThis.atob;
  const savedBtoa = globalThis.btoa;
  try {
    globalThis.atob = undefined;
    globalThis.btoa = undefined;
    const { env, memoryId } = await setup();
    const bytes = jpegBytes(1_900_000);
    const finished = await uploadChunked(env, memoryId, bytes);
    equal(finished.status, 200, JSON.stringify(finished.body));
    const download = await downloadPhoto(env, finished.body.photo.id);
    equal(download.status, 200);
    ok(Buffer.from(download.body.data_base64, "base64").equals(Buffer.from(bytes)));
  } finally {
    globalThis.atob = savedAtob;
    globalThis.btoa = savedBtoa;
  }
});

test("chunked upload: invalid Base64, bad padding and a corrupted valid symbol are rejected", async () => {
  const { env, memoryId } = await setup();
  const bytes = jpegBytes(600_000);
  const base64 = Buffer.from(bytes).toString("base64");
  const init = await initUpload(env, memoryId, bytes);
  const first = chunkBody(init.body, 0, base64);

  const invalidChar = { ...first, data_base64: first.data_base64.slice(0, 500) + "!" + first.data_base64.slice(501) };
  const invalid = await call(env, "POST", "/api/photos/upload/chunk", invalidChar);
  equal(invalid.status, 400);
  equal(invalid.body.code, "INVALID_PHOTO_DATA");

  const badPadding = { ...first, data_base64: "====" + first.data_base64.slice(4) };
  const padding = await call(env, "POST", "/api/photos/upload/chunk", badPadding);
  equal(padding.status, 400);
  equal(padding.body.code, "INVALID_PHOTO_DATA");

  const alteredChar = first.data_base64[1000] === "A" ? "B" : "A";
  const corrupted = { ...first, data_base64: first.data_base64.slice(0, 1000) + alteredChar + first.data_base64.slice(1001) };
  equal((await call(env, "POST", "/api/photos/upload/chunk", corrupted)).status, 200);
  for (let index = 1; index < init.body.total_chunks; index += 1) {
    equal((await call(env, "POST", "/api/photos/upload/chunk", chunkBody(init.body, index, base64))).status, 200);
  }
  const finished = await call(env, "POST", "/api/photos/upload/finish", { upload_id: init.body.upload_id });
  equal(finished.status, 400);
  equal(finished.body.code, "PHOTO_CHECKSUM_MISMATCH");
  equal((await call(env, "GET", "/api/photos/1")).status, 404);
});

test("chunked upload: 5 MB JPEG preserves exact bytes and SHA-256", async () => {
  const { env, memoryId } = await setup();
  const bytes = jpegBytes(5 * 1024 * 1024);
  const expected = createHash("sha256").update(bytes).digest("hex");
  const finished = await uploadChunked(env, memoryId, bytes);
  equal(finished.status, 200, JSON.stringify(finished.body));
  equal(finished.body.photo.size, bytes.length);
  equal(finished.body.photo.sha256, expected);
  const download = await downloadPhoto(env, finished.body.photo.id);
  equal(download.status, 200);
  ok(Buffer.from(download.body.data_base64, "base64").equals(Buffer.from(bytes)));
});

test("chunked upload: PNG, WebP and GIF fixtures preserve original bytes", async () => {
  const { env, memoryId } = await setup();
  for (const [name, mime] of [["sample.png", "image/png"], ["sample.webp", "image/webp"], ["sample.gif", "image/gif"]]) {
    const bytes = readFileSync(join(root, "tests/fixtures/photos", name));
    const finished = await uploadChunkedWith(env, memoryId, bytes, { filename: name, mime });
    const withMime = finished;
    equal(withMime.status, 200, `${name}: ${JSON.stringify(withMime.body)}`);
    const download = await downloadPhoto(env, withMime.body.photo.id);
    equal(download.status, 200);
    equal(download.body.mime_type, mime);
    ok(Buffer.from(download.body.data_base64, "base64").equals(bytes), `${name} bytes differ`);
  }
});

test("photo storage: originals over 1 MiB are split into binary chunks and restored byte-for-byte", async () => {
  const { db, env, memoryId } = await setup();
  const bytes = jpegBytes(1_900_000);
  const expected = createHash("sha256").update(bytes).digest("hex");
  const finished = await uploadChunked(env, memoryId, bytes);
  equal(finished.status, 200, JSON.stringify(finished.body));
  const photoId = Number(finished.body.photo.id);
  const photo = db._db.prepare("SELECT data FROM photos WHERE id=?").get(photoId);
  equal(photo.data.length, 0, "большой оригинал не должен лежать одной строкой в photos.data");
  const chunks = db._db.prepare("SELECT chunk_index,size,data FROM photo_data_chunks WHERE photo_id=? ORDER BY chunk_index").all(photoId);
  equal(chunks.length, Math.ceil(bytes.length / (512 * 1024)));
  ok(chunks.every((row) => row.size <= 1024 * 1024));
  const download = await downloadPhoto(env, photoId);
  equal(download.status, 200);
  equal(download.body.sha256, expected);
  equal(download.body.size, bytes.length);
  ok(Buffer.from(download.body.data_base64, "base64").equals(Buffer.from(bytes)));
  await call(env, "DELETE", `/api/photos/${photoId}`);
  equal(db._db.prepare("SELECT COUNT(*) AS n FROM photo_data_chunks WHERE photo_id=?").get(photoId).n, 0);
  equal(db._db.prepare("SELECT COUNT(*) AS n FROM photos WHERE id=?").get(photoId).n, 0);
});

test("photo storage: failure while writing a large original rolls back photo, chunks and memory link", async () => {
  const { db, env, memoryId } = await setup();
  const bytes = jpegBytes(1_900_000);
  db._db.exec("CREATE TRIGGER test_photo_chunk_fail BEFORE INSERT ON photo_data_chunks BEGIN SELECT RAISE(ABORT, 'PHOTO_CHUNK_STORE_FAIL'); END");
  const failed = await uploadChunked(env, memoryId, bytes);
  equal(failed.status, 500);
  equal(db._db.prepare("SELECT COUNT(*) AS n FROM photos").get().n, 0);
  equal(db._db.prepare("SELECT COUNT(*) AS n FROM photo_data_chunks").get().n, 0);
  equal(db._db.prepare("SELECT photo_id FROM memories WHERE id=?").get(memoryId).photo_id, null);
  db._db.exec("DROP TRIGGER test_photo_chunk_fail");
  const retried = await uploadChunked(env, memoryId, bytes);
  equal(retried.status, 200, JSON.stringify(retried.body));
  equal(db._db.prepare("SELECT COUNT(*) AS n FROM photo_data_chunks").get().n, Math.ceil(bytes.length / (512 * 1024)));
});

test("photo storage: deleting a memory also removes its large photo chunks via trigger", async () => {
  const { db, env, memoryId } = await setup();
  const finished = await uploadChunked(env, memoryId, jpegBytes(1_900_000));
  equal(finished.status, 200);
  equal(db._db.prepare("SELECT COUNT(*) AS n FROM photo_data_chunks").get().n, Math.ceil(1_900_000 / (512 * 1024)));
  const deleted = await call(env, "DELETE", `/api/memories/${memoryId}`);
  equal(deleted.status, 200);
  equal(db._db.prepare("SELECT COUNT(*) AS n FROM photos").get().n, 0);
  equal(db._db.prepare("SELECT COUNT(*) AS n FROM photo_data_chunks").get().n, 0);
});

test("photo download: metadata is separate from bytes and chunk ranges cover first and last parts", async () => {
  const { env, memoryId } = await setup();
  const bytes = jpegBytes(1_900_000);
  const finished = await uploadChunked(env, memoryId, bytes);
  equal(finished.status, 200);
  const photoId = Number(finished.body.photo.id);
  const meta = await call(env, "GET", `/api/photos/${photoId}`);
  equal(meta.status, 200);
  equal(meta.body.data_base64, undefined, "метаданные не должны содержать весь оригинал");
  equal(meta.body.size, bytes.length);
  equal(meta.body.mime_type, "image/jpeg");
  equal(meta.body.chunk_size, 512 * 1024);
  equal(meta.body.total_chunks, Math.ceil(bytes.length / meta.body.chunk_size));

  const first = await call(env, "GET", `/api/photos/${photoId}/chunk?offset=0&length=${meta.body.chunk_size}`);
  equal(first.status, 200);
  equal(first.body.offset, 0);
  equal(first.body.length, meta.body.chunk_size);
  ok(Buffer.from(first.body.data_base64, "base64").equals(Buffer.from(bytes.slice(0, meta.body.chunk_size))));

  const lastOffset = (meta.body.total_chunks - 1) * meta.body.chunk_size;
  const lastLength = bytes.length - lastOffset;
  const last = await call(env, "GET", `/api/photos/${photoId}/chunk?offset=${lastOffset}&length=${lastLength}`);
  equal(last.status, 200);
  equal(last.body.length, lastLength);
  ok(Buffer.from(last.body.data_base64, "base64").equals(Buffer.from(bytes.slice(lastOffset))));
});

test("photo download: small inline photo is served from photos.data in ranges", async () => {
  const { env, memoryId } = await setup();
  const bytes = jpegBytes(200_000);
  const uploaded = await call(env, "POST", "/api/photos", {
    entity_id: memoryId, filename: "small.jpg", mime_type: "image/jpeg",
    data_base64: Buffer.from(bytes).toString("base64"),
  });
  equal(uploaded.status, 200, JSON.stringify(uploaded.body));
  const photoId = uploaded.body.photo.id;
  const part = await call(env, "GET", `/api/photos/${photoId}/chunk?offset=1000&length=4096`);
  equal(part.status, 200);
  ok(Buffer.from(part.body.data_base64, "base64").equals(Buffer.from(bytes.slice(1000, 5096))));
  const whole = await downloadPhoto(env, photoId);
  ok(Buffer.from(whole.body.data_base64, "base64").equals(Buffer.from(bytes)));
});

test("photo download: range crossing an internal 1 MiB storage chunk boundary", async () => {
  const { env, memoryId } = await setup();
  const bytes = jpegBytes(1_900_000);
  const finished = await uploadChunked(env, memoryId, bytes);
  const photoId = finished.body.photo.id;
  const offset = 1024 * 1024 - 32_768;
  const length = 64 * 1024;
  const part = await call(env, "GET", `/api/photos/${photoId}/chunk?offset=${offset}&length=${length}`);
  equal(part.status, 200, JSON.stringify(part.body));
  equal(part.body.length, length);
  ok(Buffer.from(part.body.data_base64, "base64").equals(Buffer.from(bytes.slice(offset, offset + length))));
});

test("photo download: invalid ranges and oversized chunks are rejected", async () => {
  const { env, memoryId } = await setup();
  const finished = await uploadChunked(env, memoryId, jpegBytes(200_000));
  const photoId = finished.body.photo.id;
  for (const query of [
    "offset=-1&length=10",
    "offset=0&length=0",
    "offset=0&length=-5",
    "offset=0&length=524289",
    "offset=abc&length=10",
    "offset=200000&length=10",
  ]) {
    const result = await call(env, "GET", `/api/photos/${photoId}/chunk?${query}`);
    equal(result.status, 400, query);
  }
});

test("photo download: foreign user cannot request metadata or a binary chunk", async () => {
  const { env, memoryId } = await setup();
  const finished = await uploadChunked(env, memoryId, jpegBytes(200_000));
  const photoId = finished.body.photo.id;
  await call(env, "GET", "/api/state", undefined, 2);
  equal((await call(env, "GET", `/api/photos/${photoId}`, undefined, 2)).status, 404);
  equal((await call(env, "GET", `/api/photos/${photoId}/chunk?offset=0&length=1024`, undefined, 2)).status, 404);
});

test("photo download: missing or corrupted internal chunk and size mismatch fail safely", async () => {
  const { db, env, memoryId } = await setup();
  const bytes = jpegBytes(1_900_000);
  const finished = await uploadChunked(env, memoryId, bytes);
  const photoId = Number(finished.body.photo.id);

  db._db.prepare("UPDATE photos SET size=? WHERE id=?").run(bytes.length + 1, photoId);
  equal((await call(env, "GET", `/api/photos/${photoId}/chunk?offset=0&length=1024`)).status, 500);
  db._db.prepare("UPDATE photos SET size=? WHERE id=?").run(bytes.length, photoId);

  db._db.prepare("UPDATE photo_data_chunks SET size=size+1 WHERE photo_id=? AND chunk_index=1").run(photoId);
  const corrupted = await call(env, "GET", `/api/photos/${photoId}/chunk?offset=1048576&length=1024`);
  equal(corrupted.status, 500);
  equal(corrupted.body.code, "PHOTO_STORAGE_CORRUPTED");

  db._db.prepare("DELETE FROM photo_data_chunks WHERE photo_id=? AND chunk_index=1").run(photoId);
  const missing = await call(env, "GET", `/api/photos/${photoId}/chunk?offset=1048576&length=1024`);
  equal(missing.status, 500);
  equal(missing.body.code, "PHOTO_STORAGE_CORRUPTED");
});

test("photo download: two photos can be fetched concurrently without mixing bytes", async () => {
  const { env, memoryId } = await setup();
  const second = await call(env, "POST", "/api/memories", { title: "Второе", body: "Фото", day: "2026-12-25" });
  const firstBytes = jpegBytes(700_000);
  const secondBytes = jpegBytes(900_000);
  const first = await uploadChunked(env, memoryId, firstBytes);
  const other = await uploadChunked(env, second.body.memory_id, secondBytes);
  const [firstDown, secondDown] = await Promise.all([
    downloadPhoto(env, first.body.photo.id),
    downloadPhoto(env, other.body.photo.id),
  ]);
  ok(Buffer.from(firstDown.body.data_base64, "base64").equals(Buffer.from(firstBytes)));
  ok(Buffer.from(secondDown.body.data_base64, "base64").equals(Buffer.from(secondBytes)));
});
