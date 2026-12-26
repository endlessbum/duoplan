// A-2: expired photo upload chunks have a finite lifetime and pair deletion
// removes temporary upload sessions/chunks without touching completed photos.
import { test } from "node:test";
import { equal, ok } from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { TRIGGERS } from "../tgcloud/lib/triggers-defs.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const base64Source = readFileSync(join(root, "tgcloud/lib/base64.js"), "utf8").replace(/^export /gm, "");
const workerSource = readFileSync(join(root, "tgcloud/lib/worker.js"), "utf8")
  .replace(/^import \{ decodeBase64Bytes, encodeBase64Bytes \} from '\.\/base64\.js';?\s*$/m, () => base64Source)
  .replace(/^import .* from 'sdk';?\s*$/m, "const sdkTasks = { enqueue: async () => {} };");
const { photoUploadCleanupExpired, HttpError } = await import(
  `data:text/javascript;base64,${Buffer.from(workerSource).toString("base64")}`
);

function makeStore(withPhotoTables = true) {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(`
    CREATE TABLE app_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE cycle_periods (id INTEGER PRIMARY KEY AUTOINCREMENT, tg_id INTEGER NOT NULL, start_date TEXT NOT NULL, end_date TEXT, end_unknown INTEGER NOT NULL DEFAULT 0, UNIQUE(tg_id, start_date));
    CREATE TABLE users (tg_id INTEGER PRIMARY KEY, points INTEGER DEFAULT 0, streak INTEGER DEFAULT 0, best_streak INTEGER DEFAULT 0, last_activity TEXT, pair_id INTEGER, role TEXT, partner_custom_name TEXT, updated_at INTEGER);
    CREATE TABLE daily_completions (pair_id INTEGER, tg_id INTEGER, day TEXT, completed_at INTEGER, PRIMARY KEY(pair_id,tg_id,day));
    CREATE TABLE savings (id INTEGER PRIMARY KEY AUTOINCREMENT, pair_id INTEGER, collected INTEGER DEFAULT 0, target INTEGER);
    CREATE TABLE savings_deposits (saving_id INTEGER, amount INTEGER, tg_id INTEGER, created_at INTEGER);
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
    CREATE TABLE pairs (id INTEGER PRIMARY KEY AUTOINCREMENT, code TEXT, name1 TEXT, user_a INTEGER, user_b INTEGER DEFAULT 0, started_at TEXT, created_at INTEGER, updated_at INTEGER, awaiting_return INTEGER DEFAULT 0, last_partner INTEGER DEFAULT 0);
    CREATE TABLE pair_members (tg_id INTEGER, pair_id INTEGER, role TEXT, joined_at INTEGER, UNIQUE(pair_id, role));
    CREATE TABLE member_stats (pair_id INTEGER, tg_id INTEGER, points INTEGER, streak INTEGER, best_streak INTEGER, last_activity TEXT, updated_at INTEGER, PRIMARY KEY(pair_id, tg_id));
    CREATE TABLE tasks (id INTEGER PRIMARY KEY AUTOINCREMENT, pair_id INTEGER);
    CREATE TABLE dates (id INTEGER PRIMARY KEY AUTOINCREMENT, pair_id INTEGER);
    CREATE TABLE daily_rolls (pair_id INTEGER, day TEXT);
    CREATE TABLE quotes (id INTEGER PRIMARY KEY AUTOINCREMENT, pair_id INTEGER);
    CREATE TABLE places (id INTEGER PRIMARY KEY AUTOINCREMENT, pair_id INTEGER);
    CREATE TABLE trips (id INTEGER PRIMARY KEY AUTOINCREMENT, pair_id INTEGER);
    CREATE TABLE memories (id INTEGER PRIMARY KEY, pair_id INTEGER, photo_id INTEGER);
    CREATE TABLE wishes (id INTEGER PRIMARY KEY, pair_id INTEGER, photo_id INTEGER);
    CREATE TABLE photos (id INTEGER PRIMARY KEY, pair_id INTEGER, entity_type TEXT, entity_id INTEGER);
    CREATE TABLE photo_data_chunks (photo_id INTEGER, chunk_index INTEGER, size INTEGER, data BLOB);
    CREATE TABLE photo_uploads (id TEXT PRIMARY KEY, owner_id INTEGER, pair_id INTEGER, entity_type TEXT, entity_id INTEGER, filename TEXT, extension TEXT, mime_type TEXT, size INTEGER, chunk_size INTEGER, total_chunks INTEGER, sha256 TEXT, operation_id TEXT, status TEXT, result_photo_id INTEGER, result_json TEXT, started_at INTEGER, completed_at INTEGER, created_at INTEGER, expires_at INTEGER);
    CREATE TABLE memory_attachments (id INTEGER PRIMARY KEY AUTOINCREMENT, pair_id INTEGER, memory_id INTEGER);
    CREATE TABLE memory_attachment_chunks (attachment_id INTEGER, chunk_index INTEGER, data BLOB);
    CREATE TABLE memory_attachment_uploads (id TEXT PRIMARY KEY, pair_id INTEGER, memory_id INTEGER, expires_at INTEGER);
    CREATE TABLE memory_attachment_upload_chunks (upload_id TEXT, chunk_index INTEGER, data BLOB);
    CREATE TABLE photo_upload_chunks (upload_id TEXT, chunk_index INTEGER, size INTEGER, data BLOB, PRIMARY KEY(upload_id, chunk_index));
    CREATE INDEX idx_photo_uploads_expires ON photo_uploads(expires_at);
  `);
  const wrap = (sql, args = []) => ({
    async first() { return sqlite.prepare(sql).get(...args) ?? null; },
    async all() { return { results: sqlite.prepare(sql).all(...args) }; },
    async run() {
      const r = sqlite.prepare(sql).run(...args);
      return { meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } };
    }
  });
  const env = { DB: { prepare(sql) { return { bind(...args) { return wrap(sql, args); }, ...wrap(sql) }; } } };
  return { sqlite, env, count: (table) => Number(sqlite.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n) };
}

function seedUpload(store, id, pairId, expiresAt, chunkIndexes = [0]) {
  store.sqlite.prepare(`INSERT INTO photo_uploads(id,owner_id,pair_id,entity_type,entity_id,filename,extension,mime_type,size,chunk_size,total_chunks,status,created_at,expires_at)
    VALUES(?,?,?,'memory',1,'a.jpg','jpg','image/jpeg',1024,512,2,'pending',?,?)`).run(id, 1, pairId, expiresAt - 3600, expiresAt);
  for (const index of chunkIndexes) {
    store.sqlite.prepare("INSERT INTO photo_upload_chunks(upload_id,chunk_index,size,data) VALUES(?,?,?,?)").run(id, index, 4, Buffer.from([1, 2, 3, 4]));
  }
}

test("A-2: cleanup removes expired uploads/chunks, keeps active and completed photos", async () => {
  const store = makeStore();
  const past = Math.floor(Date.now() / 1000) - 10;
  const future = Math.floor(Date.now() / 1000) + 3600;
  seedUpload(store, "expired", 1, past, [0, 1]);
  seedUpload(store, "active", 2, future, [0]);
  store.sqlite.prepare("INSERT INTO photo_upload_chunks(upload_id,chunk_index,size,data) VALUES('ghost',0,4,X'01020304')").run();
  store.sqlite.prepare("INSERT INTO photos(id,pair_id,entity_type,entity_id) VALUES(50,1,'memory',1)").run();
  store.sqlite.prepare("INSERT INTO photo_data_chunks(photo_id,chunk_index,size,data) VALUES(50,0,4,X'01020304')").run();
  store.sqlite.prepare("INSERT INTO photo_data_chunks(photo_id,chunk_index,size,data) VALUES(999,0,4,X'01020304')").run();

  const result = await photoUploadCleanupExpired(store.env, { rethrow: true });
  equal(result.uploads, 1);
  equal(result.chunks, 4, "2 чанка просроченной сессии + 1 сиротский upload + 1 сиротский photo");
  equal(store.count("photo_uploads"), 1);
  equal(store.sqlite.prepare("SELECT id FROM photo_uploads").get().id, "active");
  equal(store.count("photo_upload_chunks"), 1);
  equal(store.count("photos"), 1);
  equal(store.count("photo_data_chunks"), 1);

  const again = await photoUploadCleanupExpired(store.env, { rethrow: true });
  equal(again.uploads, 0);
  equal(again.chunks, 0, "очистка идемпотентна");
});

test("A-2: missing photo schema produces PHOTO_SCHEMA_PENDING", async () => {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec("CREATE TABLE app_meta (key TEXT PRIMARY KEY, value TEXT);");
  const wrap = (sql) => ({
    async first() { return sqlite.prepare(sql).get() ?? null; },
    async all() { return { results: sqlite.prepare(sql).all() }; },
    async run() { return sqlite.prepare(sql).run(); }
  });
  const env = { DB: { prepare(sql) { return { bind() { return wrap(sql); }, ...wrap(sql) }; } } };
  try {
    await photoUploadCleanupExpired(env);
    equal(true, false, "ожидался PHOTO_SCHEMA_PENDING");
  } catch (error) {
    ok(error instanceof HttpError && error.code === "PHOTO_SCHEMA_PENDING" && error.status === 503);
  }
});

test("A-2: pair deletion removes only its upload sessions and chunks", () => {
  const store = makeStore();
  for (const trigger of TRIGGERS) store.sqlite.exec(trigger.sql);
  store.sqlite.exec(`
    INSERT INTO pairs(id,code,name1,user_a,user_b,started_at,created_at,updated_at) VALUES(7,'AAAAAAAA','A',1,2,'2026-12-20',1,1);
    INSERT INTO pairs(id,code,name1,user_a,user_b,started_at,created_at,updated_at) VALUES(8,'BBBBBBBB','B',3,0,'2026-12-20',1,1);
    INSERT INTO users(tg_id,pair_id) VALUES(1,7),(2,7),(3,8);
    INSERT INTO photos(id,pair_id,entity_type,entity_id) VALUES(70,7,'memory',1),(80,8,'memory',2);
    INSERT INTO photo_data_chunks(photo_id,chunk_index,size,data) VALUES(70,0,1,X'00'),(80,0,1,X'00');
  `);
  seedUpload(store, "u7", 7, 9999999999, [0, 1]);
  seedUpload(store, "u8", 8, 9999999999, [0]);
  store.sqlite.exec("DELETE FROM pairs WHERE id=7");
  equal(store.sqlite.prepare("SELECT COUNT(*) AS n FROM photo_uploads WHERE pair_id=7").get().n, 0);
  equal(store.sqlite.prepare("SELECT COUNT(*) AS n FROM photo_upload_chunks WHERE upload_id='u7'").get().n, 0);
  equal(store.sqlite.prepare("SELECT COUNT(*) AS n FROM photo_uploads WHERE pair_id=8").get().n, 1);
  equal(store.sqlite.prepare("SELECT COUNT(*) AS n FROM photo_upload_chunks WHERE upload_id='u8'").get().n, 1);
  equal(store.sqlite.prepare("SELECT COUNT(*) AS n FROM photos WHERE id=80").get().n, 1);
  equal(store.sqlite.prepare("SELECT COUNT(*) AS n FROM photo_data_chunks WHERE photo_id=80").get().n, 1);
});
