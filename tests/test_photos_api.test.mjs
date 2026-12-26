// Original photo storage: upload/download through the real Serverless API.
// Bytes are kept in SQLite BLOB unchanged, so SHA-256 must match after the
// round-trip; access control and cleanup are verified too.
import { test } from "node:test";
import { equal, ok, rejects } from "node:assert/strict";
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

function createD1() {
  const db = new DatabaseSync(":memory:");
  const wrap = (sql, args = []) => ({
    async first() {
      const row = db.prepare(sql).get(...args);
      return row === undefined ? null : row;
    },
    async all() {
      return { results: db.prepare(sql).all(...args) };
    },
    async run() {
      const result = db.prepare(sql).run(...args);
      return { meta: { changes: Number(result.changes), last_row_id: Number(result.lastInsertRowid) } };
    },
  });
  return {
    _db: db,
    prepare(sql) {
      return {
        bind(...args) { return wrap(sql, args); },
        ...wrap(sql),
      };
    },
  };
}

function makeRequest(method, pathname, body, userId) {
  const text = body === undefined ? "" : JSON.stringify(body);
  const headers = {
    "content-length": String(Buffer.byteLength(text)),
    "x-timezone": "Europe/Moscow",
  };
  return {
    method,
    tgUser: { id: userId, first_name: `User${userId}`, username: `user${userId}` },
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
  const createdPair = await call(env, "POST", "/api/pair/create", {});
  equal(createdPair.status, 200);
  const created = await call(env, "POST", "/api/memories", { title: "Фото", body: "Оригинал", day: "2026-12-25" });
  equal(created.status, 200);
  return { db, env, memoryId: created.body.memory_id };
}

const fixture = (name) => new Uint8Array(readFileSync(join(root, "tests/fixtures/photos", name)));

function dimensions(bytes, ext) {
  const b = Buffer.from(bytes);
  if (ext === "png") return [b.readUInt32BE(16), b.readUInt32BE(20)];
  if (ext === "gif") return [b.readUInt16LE(6), b.readUInt16LE(8)];
  if (ext === "jpg") {
    let pos = 2;
    while (pos + 9 < b.length) {
      if (b[pos] !== 0xff) { pos += 1; continue; }
      const marker = b[pos + 1];
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
        return [b.readUInt16BE(pos + 7), b.readUInt16BE(pos + 5)];
      }
      const length = b.readUInt16BE(pos + 2);
      pos += 2 + length;
    }
    throw new Error("JPEG SOF not found");
  }
  if (ext === "webp") {
    const chunk = b.toString("ascii", 12, 16);
    if (chunk === "VP8X") return [1 + b.readUIntBE(24, 3), 1 + b.readUIntBE(27, 3)];
    if (chunk === "VP8L") {
      const bits = b.readUInt32LE(21);
      return [(bits & 0x3fff) + 1, ((bits >> 14) & 0x3fff) + 1];
    }
    if (chunk === "VP8 ") return [b.readUInt16LE(26) & 0x3fff, b.readUInt16LE(28) & 0x3fff];
  }
  throw new Error(`unsupported dimension probe: ${ext}`);
}

const FORMATS = [
  { name: "Виктор (1).JPG", mime: "image/jpeg", bytes: fixture("sample.jpg"), ext: "jpg", width: 32, height: 24 },
  { name: "photo.png", mime: "image/png", bytes: fixture("sample.png"), ext: "png", width: 32, height: 24 },
  { name: "photo.webp", mime: "image/webp", bytes: fixture("sample.webp"), ext: "webp", width: 32, height: 24 },
  { name: "photo.gif", mime: "image/gif", bytes: fixture("sample.gif"), ext: "gif", width: 32, height: 24 },
  { name: "photo.heic", mime: "image/heic", bytes: fixture("sample.heic"), ext: "heic", width: 32, height: 24 },
  { name: "photo.heif", mime: "image/heif", bytes: fixture("sample.heif"), ext: "heif", width: 32, height: 24 },
];

test("photos: original bytes survive upload and download with matching SHA-256", async () => {
  const { env, memoryId } = await setup();
  for (const format of FORMATS) {
    const memory = await call(env, "POST", "/api/memories", { title: "Фото", body: "Оригинал", day: "2026-12-25" });
    equal(memory.status, 200);
    const expected = createHash("sha256").update(format.bytes).digest("hex");
    const uploaded = await call(env, "POST", "/api/photos", {
      entity_type: "memory",
      entity_id: memory.body.memory_id,
      filename: format.name,
      mime_type: format.mime,
      data_base64: Buffer.from(format.bytes).toString("base64"),
    });
    equal(uploaded.status, 200, JSON.stringify(uploaded.body));
    equal(uploaded.body.photo.filename, format.name);
    equal(uploaded.body.photo.extension, format.ext);
    equal(uploaded.body.photo.mime_type, format.mime);
    equal(uploaded.body.photo.sha256, expected);
    equal(uploaded.body.photo.size, format.bytes.length);
    if (format.ext === "heic" || format.ext === "heif") {
      ok(format.bytes.length > 100, "нужен настоящий HEIC/HEIF, а не только заголовок");
      ok(Buffer.from(format.bytes).includes(Buffer.from("ftypheic")), "нет ftyp-контейнера HEIC");
      ok(Buffer.from(format.bytes).includes(Buffer.from("ispe")), "нет ispe-бокса изображения");
    } else {
      equal(dimensions(format.bytes, format.ext).join("x"), `${format.width}x${format.height}`);
    }
    const downloaded = await downloadPhoto(env, uploaded.body.photo.id);
    equal(downloaded.status, 200);
    equal(downloaded.body.filename, format.name);
    equal(downloaded.body.mime_type, format.mime);
    equal(downloaded.body.size, format.bytes.length);
    equal(downloaded.body.sha256, expected);
    const returned = Buffer.from(downloaded.body.data_base64, "base64");
    ok(returned.equals(Buffer.from(format.bytes)));
    if (format.ext !== "heic" && format.ext !== "heif") {
      equal(dimensions(returned, format.ext).join("x"), `${format.width}x${format.height}`);
    }
  }
});

test("photos: mismatched content or extension is rejected and non-image files never pass as photos", async () => {
  const { env, memoryId } = await setup();
  const png = FORMATS[1].bytes;
  const wrongMime = await call(env, "POST", "/api/photos", {
    entity_id: memoryId, filename: "x.png", mime_type: "image/jpeg", data_base64: Buffer.from(png).toString("base64"),
  });
  equal(wrongMime.status, 400);
  equal(wrongMime.body.code, "PHOTO_TYPE_MISMATCH");
  const wrongExt = await call(env, "POST", "/api/photos", {
    entity_id: memoryId, filename: "x.jpg", mime_type: "image/png", data_base64: Buffer.from(png).toString("base64"),
  });
  equal(wrongExt.status, 400);
  equal(wrongExt.body.code, "PHOTO_EXTENSION_MISMATCH");
  for (const [name, signature] of [
    ["doc.jpg", "%PDF-1.7"],
    ["archive.jpg", "PK\u0003\u0004"],
    ["movie.jpg", "\u0000\u0000\u0000\u0018ftypmp42"],
    ["active.svg", "<svg xmlns=\"http://www.w3.org/2000/svg\"><script>alert(1)</script></svg>"],
  ]) {
    const disguised = await call(env, "POST", "/api/photos", {
      entity_id: memoryId, filename: name, mime_type: "image/jpeg",
      data_base64: Buffer.from(signature, "utf8").toString("base64"),
    });
    equal(disguised.status, 415, `${name} не должен приниматься как фото`);
    equal(disguised.body.code, "PHOTO_TYPE_UNSUPPORTED");
  }
});

test("photos: foreign users cannot read or delete, memory deletion removes the photo", async () => {
  const { db, env, memoryId } = await setup();
  const upload = await call(env, "POST", "/api/photos", {
    entity_id: memoryId, filename: "photo.jpg", mime_type: "image/jpeg",
    data_base64: Buffer.from(FORMATS[0].bytes).toString("base64"),
  });
  equal(upload.status, 200);
  const photoId = upload.body.photo.id;
  await call(env, "GET", "/api/state", undefined, 2);
  const foreignRead = await call(env, "GET", `/api/photos/${photoId}`, undefined, 2);
  equal(foreignRead.status, 404);
  const foreignDelete = await call(env, "DELETE", `/api/photos/${photoId}`, undefined, 2);
  equal(foreignDelete.status, 404);
  for (const trigger of TRIGGERS) db._db.exec(trigger.sql);
  const removed = await call(env, "DELETE", `/api/memories/${memoryId}`);
  ok(removed.status === 200 || removed.status === 204);
  const rows = db._db.prepare("SELECT COUNT(*) AS n FROM photos WHERE entity_type='memory' AND entity_id=?").get(memoryId);
  equal(Number(rows.n), 0);
});

test("photos: владелец, вышедший из пары, теряет доступ к её фото", async () => {
  const { db, env, memoryId } = await setup();
  const upload = await call(env, "POST", "/api/photos", {
    entity_id: memoryId, filename: "photo.jpg", mime_type: "image/jpeg",
    data_base64: Buffer.from(FORMATS[0].bytes).toString("base64"),
  });
  equal(upload.status, 200);
  const photoId = upload.body.photo.id;
  // Выход из пары: членство пользователя 1 снято, пространство осталось у партнёра.
  db._db.prepare("DELETE FROM pair_members WHERE tg_id=?").run(1);
  const meta = await call(env, "GET", `/api/photos/${photoId}`, undefined, 1);
  equal(meta.status, 404, "вышедший участник не должен читать фото пары");
  const deleted = await call(env, "DELETE", `/api/photos/${photoId}`, undefined, 1);
  equal(deleted.status, 404, "вышедший участник не должен удалять фото пары");
  equal(Number(db._db.prepare("SELECT COUNT(*) AS n FROM photos WHERE id=?").get(photoId).n), 1, "фото должно остаться в паре");
});
