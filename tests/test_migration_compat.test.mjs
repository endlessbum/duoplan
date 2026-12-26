// Code pushed before `tgcloud migrate` must stay compatible with the old schema.
import { test } from "node:test";
import { equal, ok } from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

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
    async all() { return { results: db.prepare(sql).all(...args) }; },
    async run() {
      const result = db.prepare(sql).run(...args);
      return { meta: { changes: Number(result.changes), last_row_id: Number(result.lastInsertRowid) } };
    },
  });
  return {
    _db: db,
    prepare(sql) {
      return { bind(...args) { return wrap(sql, args); }, ...wrap(sql) };
    },
  };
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

test("old schema before migrate: state and archive work without photo_id/photos", async () => {
  const db = createD1();
  const env = { DB: db, PRIVATE_BOT: "false", OWNER_IDS: "" };
  await call(env, "GET", "/api/state");
  await call(env, "POST", "/api/pair/create", {});
  const pairId = db._db.prepare("SELECT id FROM pairs LIMIT 1").get().id;
  db._db.prepare("INSERT INTO pair_members(tg_id,pair_id,role,joined_at) VALUES(1,?,'a',1)").run(pairId);
  db._db.prepare("UPDATE users SET pair_id=? WHERE tg_id=1").run(pairId);
  let created;
  for (let i = 0; i < 11; i += 1) {
    created = await call(env, "POST", "/api/memories", { title: `До миграции ${i}`, body: "Текст", day: "2026-12-25" });
    equal(created.status, 200);
  }

  // Mimic the schema deployed before `tgcloud migrate` (old production DB).
  db._db.exec("DROP TRIGGER IF EXISTS memories_after_delete_cleanup");
  db._db.exec("DROP TRIGGER IF EXISTS wishes_after_delete_cleanup");
  db._db.exec("DROP TABLE photos");
  db._db.exec("ALTER TABLE memories DROP COLUMN photo_id");

  const state = await call(env, "GET", "/api/state");
  equal(state.status, 200, JSON.stringify(state.body));
  equal(state.body.memories.length, 10);
  equal(state.body.memories[0].photo_id, null);

  const archive = await call(env, "GET", "/api/archive?type=memories&page=0");
  equal(archive.status, 200, JSON.stringify(archive.body));
  equal(archive.body.items.length, 1);
  equal(archive.body.items[0].photo_id, null);

  const photoRead = await call(env, "GET", "/api/photos/1");
  equal(photoRead.status, 503);
  equal(photoRead.body.code, "PHOTO_SCHEMA_PENDING");
  const photoUpload = await call(env, "POST", "/api/photos", {
    entity_type: "memory", entity_id: created.body.memory_id, filename: "x.jpg", mime_type: "image/jpeg",
    data_base64: Buffer.from([0xff, 0xd8, 0xff]).toString("base64"),
  });
  equal(photoUpload.status, 503);
  equal(photoUpload.body.code, "PHOTO_SCHEMA_PENDING");

  // Migrate forward in the test database and verify photo access resumes.
  db._db.exec("CREATE TABLE photos (id INTEGER PRIMARY KEY, pair_id INTEGER, owner_id INTEGER, entity_type TEXT, entity_id INTEGER, filename TEXT, extension TEXT, mime_type TEXT, size INTEGER, sha256 TEXT, data BLOB, created_at INTEGER)");
  db._db.exec("ALTER TABLE memories ADD COLUMN photo_id INTEGER");
  const stateAfter = await call(env, "GET", "/api/state");
  equal(stateAfter.status, 200);
  ok(Array.isArray(stateAfter.body.memories));
});
