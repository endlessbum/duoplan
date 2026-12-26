// Telegram Serverless triggers: definitions, idempotency and real behaviour in
// an in-memory SQLite database (node:sqlite).
import { test } from "node:test";
import { ok, equal, throws } from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { TRIGGERS, auditTriggerDefinitions } from "../tgcloud/lib/triggers-defs.js";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

const EXPECTED = [
  "cycle_periods_no_overlap_insert",
  "cycle_periods_no_overlap_update",
  "daily_completions_xp_after_insert",
  "savings_deposits_guard_insert",
  "savings_deposits_after_insert",
  "pairs_after_insert_sync",
  "pairs_after_join_sync",
  "pairs_after_leave_sync",
  "pairs_after_delete_cleanup",
  "memories_after_delete_cleanup",
  "wishes_after_delete_cleanup",
  "movies_after_delete_cleanup",
  "movie_groups_after_delete_cleanup",
  "goals_after_delete_cleanup",
  "savings_after_delete_cleanup",
  "contacts_after_delete_cleanup",
  "cycle_meds_after_delete_cleanup",
  "health_meds_after_delete_cleanup",
];

function freshDb() {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE cycle_periods (id INTEGER PRIMARY KEY AUTOINCREMENT, tg_id INTEGER NOT NULL, start_date TEXT NOT NULL, end_date TEXT, end_unknown INTEGER NOT NULL DEFAULT 0, UNIQUE(tg_id, start_date));
    CREATE TABLE users (tg_id INTEGER PRIMARY KEY, points INTEGER NOT NULL DEFAULT 0, streak INTEGER NOT NULL DEFAULT 0, best_streak INTEGER NOT NULL DEFAULT 0, last_activity TEXT, updated_at INTEGER, pair_id INTEGER, role TEXT, partner_custom_name TEXT);
    CREATE TABLE daily_completions (pair_id INTEGER NOT NULL, tg_id INTEGER NOT NULL, day TEXT NOT NULL, completed_at INTEGER NOT NULL, PRIMARY KEY (pair_id, tg_id, day));
    CREATE TABLE savings (id INTEGER PRIMARY KEY AUTOINCREMENT, pair_id INTEGER, collected INTEGER NOT NULL DEFAULT 0, target INTEGER NOT NULL);
    CREATE TABLE savings_deposits (saving_id INTEGER NOT NULL, amount INTEGER NOT NULL, tg_id INTEGER, created_at INTEGER);
    CREATE TABLE pairs (id INTEGER PRIMARY KEY AUTOINCREMENT, code TEXT, name1 TEXT, user_a INTEGER NOT NULL DEFAULT 1, user_b INTEGER NOT NULL DEFAULT 0, started_at TEXT, created_at INTEGER, updated_at INTEGER, awaiting_return INTEGER NOT NULL DEFAULT 0, last_partner INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE pair_members (tg_id INTEGER, pair_id INTEGER, role TEXT, joined_at INTEGER, UNIQUE(pair_id, role));
    CREATE TABLE member_stats (pair_id INTEGER, tg_id INTEGER, points INTEGER, streak INTEGER, best_streak INTEGER, last_activity TEXT, updated_at INTEGER, PRIMARY KEY(pair_id, tg_id));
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
    CREATE TABLE photo_uploads (id TEXT PRIMARY KEY, pair_id INTEGER, expires_at INTEGER);
    CREATE TABLE photo_upload_chunks (upload_id TEXT, chunk_index INTEGER, data BLOB);
    CREATE TABLE memory_attachments (id INTEGER PRIMARY KEY AUTOINCREMENT, pair_id INTEGER, memory_id INTEGER);
    CREATE TABLE memory_attachment_chunks (attachment_id INTEGER, chunk_index INTEGER, data BLOB);
    CREATE TABLE memory_attachment_uploads (id TEXT PRIMARY KEY, pair_id INTEGER, memory_id INTEGER);
    CREATE TABLE memory_attachment_upload_chunks (upload_id TEXT, chunk_index INTEGER, data BLOB);
  `);
  for (const trigger of TRIGGERS) db.exec(trigger.sql);
  return db;
}

test("triggers: exact set of required trigger names", () => {
  equal(TRIGGERS.length, EXPECTED.length);
  equal(new Set(TRIGGERS.map((t) => t.name)).size, TRIGGERS.length, "имена триггеров уникальны");
  for (const name of EXPECTED) ok(TRIGGERS.some((t) => t.name === name), `нет триггера ${name}`);
  for (const trigger of TRIGGERS) ok(trigger.sql.includes("CREATE TRIGGER IF NOT EXISTS"), trigger.name);
});

test("triggers: applying definitions twice is idempotent", () => {
  const db = freshDb();
  for (const trigger of TRIGGERS) db.exec(trigger.sql);
  const count = db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='trigger'").get().n;
  equal(Number(count), TRIGGERS.length);
});

test("triggers: Flo overlap insert/update", () => {
  const db = freshDb();
  db.exec("INSERT INTO cycle_periods(tg_id,start_date,end_date,end_unknown) VALUES(1,'2026-01-01','2026-01-10',0)");
  throws(() => db.exec("INSERT INTO cycle_periods(tg_id,start_date,end_date,end_unknown) VALUES(1,'2026-01-05','2026-01-12',0)"), /PERIOD_OVERLAP/);
  db.exec("INSERT INTO cycle_periods(tg_id,start_date,end_date,end_unknown) VALUES(1,'2026-01-11','2026-01-20',0)");
  throws(() => db.exec("UPDATE cycle_periods SET start_date='2026-01-10', end_date='2026-01-15' WHERE id=2"), /PERIOD_OVERLAP/);
  db.exec("INSERT INTO cycle_periods(tg_id,start_date,end_date,end_unknown) VALUES(2,'2026-01-05','2026-01-12',0)");
});

test("triggers: daily completion awards XP exactly once", () => {
  const db = freshDb();
  db.exec("INSERT INTO users(tg_id,points,streak) VALUES(1,0,0)");
  db.exec("INSERT OR IGNORE INTO daily_completions(pair_id,tg_id,day,completed_at) VALUES(7,1,'2026-12-20',100)");
  db.exec("INSERT OR IGNORE INTO daily_completions(pair_id,tg_id,day,completed_at) VALUES(7,1,'2026-12-20',101)");
  let user = db.prepare("SELECT points, streak, best_streak, last_activity FROM users WHERE tg_id=1").get();
  equal(user.points, 10);
  equal(user.streak, 1);
  equal(user.best_streak, 1);
  equal(user.last_activity, "2026-12-20");
  db.exec("INSERT OR IGNORE INTO daily_completions(pair_id,tg_id,day,completed_at) VALUES(7,1,'2026-12-21',102)");
  user = db.prepare("SELECT points, streak, best_streak FROM users WHERE tg_id=1").get();
  equal(user.points, 20);
  equal(user.streak, 2);
  equal(user.best_streak, 2);
});

test("triggers: savings deposit guard and balance increment", () => {
  const db = freshDb();
  db.exec("INSERT INTO savings(id,target,collected) VALUES(1,100,0)");
  db.exec("INSERT INTO savings_deposits(saving_id,amount) VALUES(1,30)");
  db.exec("INSERT INTO savings_deposits(saving_id,amount) VALUES(1,20)");
  equal(db.prepare("SELECT collected FROM savings WHERE id=1").get().collected, 50);
  db.exec("UPDATE savings SET collected=100 WHERE id=1");
  throws(() => db.exec("INSERT INTO savings_deposits(saving_id,amount) VALUES(1,10)"), /SAVING_NOT_DEPOSITABLE/);
  throws(() => db.exec("INSERT INTO savings_deposits(saving_id,amount) VALUES(999,10)"), /SAVING_NOT_DEPOSITABLE/);
});

test("triggers: pair join syncs membership and user without a transaction", () => {
  const db = freshDb();
  db.exec("INSERT INTO users(tg_id,points,streak,best_streak,last_activity) VALUES(2,50,5,9,'2026-12-01')");
  db.exec("INSERT INTO member_stats(pair_id,tg_id,points,streak,best_streak,last_activity) VALUES(3,2,40,4,7,'2026-12-02')");
  db.exec("INSERT INTO pairs(id,user_b,awaiting_return,updated_at) VALUES(3,0,1,12345)");
  db.exec("UPDATE pairs SET user_b=2, updated_at=12345 WHERE id=3 AND user_b=0");
  const member = db.prepare("SELECT pair_id, role FROM pair_members WHERE tg_id=2").get();
  equal(member.pair_id, 3);
  equal(member.role, "b");
  const user = db.prepare("SELECT pair_id, points, streak, best_streak, last_activity FROM users WHERE tg_id=2").get();
  equal(user.pair_id, 3);
  equal(user.points, 40);
  equal(user.streak, 4);
  equal(user.last_activity, "2026-12-02");
});

test("triggers: parent deletions remove children (no FK enforcement)", () => {
  const db = freshDb();
  db.exec("INSERT INTO movies(id) VALUES(1)");
  db.exec("INSERT INTO movie_ratings(movie_id,tg_id,rating) VALUES(1,2,5)");
  db.exec("INSERT INTO movie_group_items(group_id,movie_id) VALUES('g',1)");
  db.exec("DELETE FROM movies WHERE id=1");
  equal(db.prepare("SELECT COUNT(*) AS n FROM movie_ratings").get().n, 0);
  equal(db.prepare("SELECT COUNT(*) AS n FROM movie_group_items").get().n, 0);

  db.exec("INSERT INTO movie_groups(id) VALUES('g')");
  db.exec("INSERT INTO movie_group_items(group_id,movie_id) VALUES('g',2)");
  db.exec("DELETE FROM movie_groups WHERE id='g'");
  equal(db.prepare("SELECT COUNT(*) AS n FROM movie_group_items").get().n, 0);

  db.exec("INSERT INTO goals(id) VALUES(1)");
  db.exec("INSERT INTO goal_items(goal_id,id) VALUES(1,10)");
  db.exec("DELETE FROM goals WHERE id=1");
  equal(db.prepare("SELECT COUNT(*) AS n FROM goal_items").get().n, 0);

  db.exec("INSERT INTO savings(id,target,collected) VALUES(1,10,0)");
  db.exec("INSERT INTO savings_deposits(saving_id,amount) VALUES(1,5)");
  db.exec("DELETE FROM savings WHERE id=1");
  equal(db.prepare("SELECT COUNT(*) AS n FROM savings_deposits").get().n, 0);

  db.exec("INSERT INTO contacts(id) VALUES(1)");
  db.exec("INSERT INTO contact_phones(contact_id,phone) VALUES(1,'+7')");
  db.exec("DELETE FROM contacts WHERE id=1");
  equal(db.prepare("SELECT COUNT(*) AS n FROM contact_phones").get().n, 0);

  db.exec("INSERT INTO cycle_meds(id) VALUES(1)");
  db.exec("INSERT INTO cycle_med_logs(med_id,date) VALUES(1,'2026-12-25')");
  db.exec("DELETE FROM cycle_meds WHERE id=1");
  equal(db.prepare("SELECT COUNT(*) AS n FROM cycle_med_logs").get().n, 0);

  db.exec("INSERT INTO health_meds(id) VALUES(1)");
  db.exec("INSERT INTO health_med_logs(med_id,date) VALUES(1,'2026-12-25')");
  db.exec("DELETE FROM health_meds WHERE id=1");
  equal(db.prepare("SELECT COUNT(*) AS n FROM health_med_logs").get().n, 0);
});

test("triggers: audit detects missing and outdated definitions", () => {
  const db = freshDb();
  const rows = db.prepare("SELECT name, sql FROM sqlite_master WHERE type='trigger'").all();
  const okAudit = auditTriggerDefinitions(rows);
  equal(okAudit.ok, true);
  equal(okAudit.missing.length, 0);
  equal(okAudit.outdated.length, 0);

  const outdatedRows = rows.map((row) =>
    row.name === "daily_completions_xp_after_insert"
      ? { ...row, sql: "CREATE TRIGGER daily_completions_xp_after_insert AFTER INSERT ON daily_completions BEGIN SELECT 1; END" }
      : row
  ).filter((row) => row.name !== "movies_after_delete_cleanup");
  const badAudit = auditTriggerDefinitions(outdatedRows);
  equal(badAudit.ok, false);
  equal(badAudit.outdated.includes("daily_completions_xp_after_insert"), true);
  equal(badAudit.missing.includes("movies_after_delete_cleanup"), true);
});

test("triggers: pair leave and delete keep dependencies consistent", () => {
  const db = freshDb();
  // Extend minimal schema with tables touched by pairs_after_delete_cleanup.
  db.exec(`
    CREATE TABLE tasks (id INTEGER PRIMARY KEY, pair_id INTEGER);
    CREATE TABLE dates (id INTEGER PRIMARY KEY, pair_id INTEGER);
    CREATE TABLE daily_rolls (pair_id INTEGER, day TEXT);
    CREATE TABLE quotes (id INTEGER PRIMARY KEY, pair_id INTEGER);
    CREATE TABLE places (id INTEGER PRIMARY KEY, pair_id INTEGER);
    CREATE TABLE trips (id INTEGER PRIMARY KEY, pair_id INTEGER);
    CREATE TABLE closed_codes (code TEXT PRIMARY KEY, closed_at INTEGER);
    CREATE TABLE photo_data_chunks (photo_id INTEGER NOT NULL, chunk_index INTEGER NOT NULL, size INTEGER NOT NULL, data BLOB NOT NULL, PRIMARY KEY (photo_id, chunk_index));
  `);
  // Re-apply triggers after new tables are available (the DB cleanup triggers
  // were created before tables existed only if they reference missing tables —
  // SQLite validates at execution, still apply again for clarity).
  for (const trigger of TRIGGERS) db.exec(trigger.sql);

  db.exec("INSERT INTO users(tg_id,points,streak,best_streak,last_activity,pair_id,role) VALUES (1,10,2,2,'2026-12-01',7,'a'), (2,20,3,4,'2026-12-02',7,'b')");
  db.exec("INSERT INTO pairs(id,user_a,user_b,awaiting_return,updated_at) VALUES (7,1,2,0,100)");
  db.exec("INSERT INTO pair_members(tg_id,pair_id,role,joined_at) VALUES (2,7,'b',100)");
  db.exec("UPDATE pairs SET user_b=0, awaiting_return=1, last_partner=2, updated_at=200 WHERE id=7 AND user_a=1 AND user_b=2");
  let member = db.prepare("SELECT role FROM pair_members WHERE pair_id=7").all();
  equal(member.length, 1);
  equal(member[0].role, "a");
  const leaver = db.prepare("SELECT pair_id FROM users WHERE tg_id=2").get();
  equal(leaver.pair_id, null);
  const stats = db.prepare("SELECT points, streak FROM member_stats WHERE pair_id=7 AND tg_id=2").get();
  equal(stats.points, 20);
  equal(stats.streak, 3);

  // Last participant: DELETE pairs removes every pair-owned row.
  db.exec("INSERT INTO tasks(pair_id) VALUES(7)");
  db.exec("INSERT INTO dates(pair_id) VALUES(7)");
  db.exec("INSERT INTO memories(id,pair_id) VALUES(70,7)");
  db.exec("INSERT INTO photos(id,pair_id,entity_type,entity_id) VALUES(71,7,'memory',70)");
  db.exec("INSERT INTO photo_data_chunks(photo_id,chunk_index,size,data) VALUES(71,0,1,X'00')");
  db.exec("INSERT INTO photo_uploads(id,pair_id,expires_at) VALUES('up7',7,9999999999),('up8',8,9999999999)");
  db.exec("INSERT INTO photo_upload_chunks(upload_id,chunk_index,data) VALUES('up7',0,X'00'),('up8',0,X'00')");
  db.exec("INSERT INTO wishes(pair_id) VALUES(7)");
  db.exec("INSERT INTO daily_rolls(pair_id,day) VALUES(7,'2026-12-02')");
  db.exec("INSERT INTO quotes(pair_id) VALUES(7)");
  db.exec("INSERT INTO places(pair_id) VALUES(7)");
  db.exec("INSERT INTO trips(pair_id) VALUES(7)");
  db.exec("INSERT INTO movies(id) VALUES(10)");
  db.exec("UPDATE movies SET pair_id=7 WHERE id=10");
  db.exec("INSERT INTO movie_ratings(movie_id,tg_id,rating) VALUES(10,1,5)");
  db.exec("INSERT INTO movie_groups(id,pair_id) VALUES('g',7)");
  db.exec("INSERT INTO movie_group_items(group_id,movie_id) VALUES('g',10)");
  db.exec("INSERT INTO goals(id,pair_id) VALUES(9,7)");
  db.exec("INSERT INTO goal_items(goal_id,id) VALUES(9,1)");
  db.exec("INSERT INTO savings(id,pair_id,target,collected) VALUES(33,7,100,0)");
  db.exec("INSERT INTO savings_deposits(saving_id,amount) VALUES(33,5)");
  db.exec("DELETE FROM pairs WHERE id=7");
  for (const table of ["tasks", "dates", "memories", "photos", "photo_data_chunks", "wishes", "daily_rolls", "quotes", "places", "trips", "movies", "movie_ratings", "movie_groups", "movie_group_items", "goals", "goal_items", "savings", "savings_deposits", "pair_members"]) {
    equal(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n, 0, `${table} остался после удаления пары`);
  }
  equal(db.prepare("SELECT COUNT(*) AS n FROM photo_uploads WHERE pair_id=7").get().n, 0, "загрузки удалённой пары остались");
  equal(db.prepare("SELECT COUNT(*) AS n FROM photo_upload_chunks WHERE upload_id='up7'").get().n, 0, "чанки удалённой пары остались");
  equal(db.prepare("SELECT COUNT(*) AS n FROM photo_upload_chunks WHERE upload_id='up8'").get().n, 1, "загрузки другой пары затронуты");
  const user = db.prepare("SELECT pair_id FROM users WHERE tg_id=1").get();
  equal(user.pair_id, null);
});

test("triggers: update uses maintenance lock instead of an unprotected DROP/CREATE window", () => {
  const triggers = readFileSync(join(root, "tgcloud/lib/triggers.js"), "utf8");
  const worker = readFileSync(join(root, "tgcloud/lib/worker.js"), "utf8");
  ok(triggers.includes("maintenance_triggers") && triggers.includes("setMaintenance(true)"), "нет maintenance-блокировки");
  ok(worker.includes("TRIGGER_MAINTENANCE"), "worker не проверяет maintenance-флаг");
});
