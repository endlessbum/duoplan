// Unlimited attachment storage: воспоминание хранит все оригиналы без квоты,
// а state отдаёт их полный упорядоченный список.
import { test } from "node:test";
import { deepStrictEqual, equal, ok } from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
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
  const headers = { "content-length": String(Buffer.byteLength(text)), "x-timezone": "Europe/Moscow" };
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
  await call(env, "GET", "/api/state");
  for (const trigger of TRIGGERS) db._db.exec(trigger.sql);
  await call(env, "POST", "/api/pair/create", {});
  const created = await call(env, "POST", "/api/memories", { title: "Альбом", body: "Пять кадров", day: "2026-12-25" });
  equal(created.status, 200);
  return { db, env, memoryId: created.body.memory_id };
}

async function upload(env, memoryId, suffix = "") {
  return await call(env, "POST", "/api/photos", {
    entity_type: "memory", entity_id: memoryId, filename: `photo${suffix}.jpg`, mime_type: "image/jpeg", data_base64: photoBase64
  });
}

test("memory photos: more than five originals are stored and returned in order", async () => {
  const { env, memoryId } = await setup();
  const ids = [];
  for (let i = 0; i < 8; i += 1) {
    const uploaded = await upload(env, memoryId, String(i));
    equal(uploaded.status, 200, JSON.stringify(uploaded.body));
    ids.push(uploaded.body.photo.id);
  }
  const state = await call(env, "GET", "/api/state");
  const memory = state.body.memories.find((row) => Number(row.id) === Number(memoryId));
  deepStrictEqual(memory.photo_ids, ids.slice(0, 5));
  equal(Number(memory.photo_count), ids.length);
  equal(Number(memory.photo_id), ids[0]);
  const manifest = await call(env, "GET", `/api/memories/${memoryId}/attachments?limit=5`);
  equal(manifest.status, 200);
  equal(manifest.body.total, ids.length);
  deepStrictEqual(manifest.body.items.map((entry) => Number(entry.id)), ids.slice(0, 5));
  const rest = await call(env, "GET", `/api/memories/${memoryId}/attachments?limit=5&cursor=${encodeURIComponent(manifest.body.next_cursor)}`);
  deepStrictEqual(rest.body.items.map((entry) => Number(entry.id)), ids.slice(5));
});

test("memory photos: upload init accepts the sixth photo without a product quota", async () => {
  const { env, memoryId } = await setup();
  for (let i = 0; i < 5; i += 1) equal((await upload(env, memoryId, String(i))).status, 200);
  const init = await call(env, "POST", "/api/photos/upload/init", {
    entity_type: "memory", entity_id: memoryId, filename: "six.jpg", mime_type: "image/jpeg",
    size: photoBytes.length, sha256: "0".repeat(64)
  });
  equal(init.status, 200, JSON.stringify(init.body));
  ok(init.body.upload_id);
  equal(init.body.max_file_bytes, undefined, "сервер не должен объявлять продуктовый лимит размера");
});

test("memory photos: deleting one keeps the rest and repairs the legacy photo_id", async () => {
  const { env, memoryId } = await setup();
  const ids = [];
  for (let i = 0; i < 3; i += 1) {
    const uploaded = await upload(env, memoryId, String(i));
    equal(uploaded.status, 200);
    ids.push(uploaded.body.photo.id);
  }
  const removed = await call(env, "DELETE", `/api/photos/${ids[0]}`, undefined, 1);
  equal(removed.status, 200, JSON.stringify(removed.body));
  const memory = removed.body.memories.find((row) => Number(row.id) === Number(memoryId));
  deepStrictEqual(memory.photo_ids, ids.slice(1));
  equal(Number(memory.photo_id), ids[1]);
});

test("memory photos: schema without photo_ids support falls back to the legacy single id", async () => {
  const { db, env, memoryId } = await setup();
  const uploaded = await upload(env, memoryId);
  equal(uploaded.status, 200);
  db._db.exec("DROP TRIGGER IF EXISTS memories_after_delete_cleanup");
  db._db.exec("ALTER TABLE memories DROP COLUMN photo_id");
  db._db.exec("DROP TABLE photos");
  const state = await call(env, "GET", "/api/state");
  equal(state.status, 200, JSON.stringify(state.body));
  const memory = state.body.memories.find((row) => Number(row.id) === Number(memoryId));
  ok(memory && memory.photo_id === null);
  ok(Array.isArray(memory.photo_ids) && memory.photo_ids.length === 0);
});
