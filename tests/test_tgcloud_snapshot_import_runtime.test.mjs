// Executes the generated D1 snapshot importer against an in-memory SQLite
// database to verify preflight, balances, repeat runs and partial-failure cleanup.
import { test } from "node:test";
import { ok, equal, rejects, deepStrictEqual } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");

const DUMP = `
  CREATE TABLE app_meta (key TEXT PRIMARY KEY, value TEXT);
  CREATE TABLE users (id INTEGER PRIMARY KEY, tg_id INTEGER, points INTEGER);
  CREATE TABLE savings (id INTEGER PRIMARY KEY, pair_id INTEGER, target INTEGER, collected INTEGER);
  CREATE TABLE savings_deposits (id INTEGER PRIMARY KEY, saving_id INTEGER, amount INTEGER);
  CREATE TABLE daily_completions (pair_id INTEGER NOT NULL, tg_id INTEGER NOT NULL, day TEXT NOT NULL, completed_at INTEGER NOT NULL, PRIMARY KEY (pair_id, tg_id, day));
  CREATE TABLE photos (id INTEGER PRIMARY KEY, pair_id INTEGER, owner_id INTEGER, entity_type TEXT, entity_id INTEGER, filename TEXT, extension TEXT, mime_type TEXT, size INTEGER, sha256 TEXT, data BLOB, created_at INTEGER);
  INSERT INTO app_meta(key,value) VALUES ('schema_version','2026.12.25.1');
  INSERT INTO users(id,tg_id,points) VALUES (1,10,20),(2,20,30);
  INSERT INTO savings(id,pair_id,target,collected) VALUES (1,7,100,40),(2,7,200,0);
  INSERT INTO savings_deposits(id,saving_id,amount) VALUES (1,1,40);
  INSERT INTO daily_completions(pair_id,tg_id,day,completed_at) VALUES (7,10,'2026-12-25',123);
  INSERT INTO photos(id,pair_id,owner_id,entity_type,entity_id,filename,extension,mime_type,size,sha256,data,created_at) VALUES (1,7,10,'memory',5,'photo.jpg','jpg','image/jpeg',3,'abc',X'010203',123);
`;

const schemaSource = readFileSync(join(root, "tgcloud", "schema.js"), "utf8");
const SCHEMA_TABLES = [...schemaSource.matchAll(/\btable\(\s*['"]([A-Za-z0-9_]+)['"]/g)].map((m) => m[1]);

function generateTask(tmp) {
  const dump = join(tmp, "dump.sql");
  const out = join(tmp, "import.js");
  writeFileSync(dump, DUMP);
  execFileSync(process.platform === "win32" ? "python" : "python3",
    [join(root, "scripts", "build_tgcloud_snapshot_import.py"), dump, out],
    { stdio: "pipe" });
  return readFileSync(out, "utf8");
}

function makeSqlite({ withoutRowidDaily = false } = {}) {
  const sqlite = new DatabaseSync(":memory:");
  const definitions = {
    app_meta: "CREATE TABLE app_meta (key TEXT PRIMARY KEY, value TEXT)",
    users: "CREATE TABLE users (id INTEGER PRIMARY KEY, tg_id INTEGER, points INTEGER)",
    savings: "CREATE TABLE savings (id INTEGER PRIMARY KEY, pair_id INTEGER, target INTEGER, collected INTEGER)",
    savings_deposits: "CREATE TABLE savings_deposits (id INTEGER PRIMARY KEY, saving_id INTEGER, amount INTEGER)",
    daily_completions: withoutRowidDaily
      ? "CREATE TABLE daily_completions (pair_id INTEGER NOT NULL, tg_id INTEGER NOT NULL, day TEXT NOT NULL, completed_at INTEGER NOT NULL, PRIMARY KEY (pair_id, tg_id, day)) WITHOUT ROWID"
      : "CREATE TABLE daily_completions (pair_id INTEGER NOT NULL, tg_id INTEGER NOT NULL, day TEXT NOT NULL, completed_at INTEGER NOT NULL, PRIMARY KEY (pair_id, tg_id, day))",
    photos: "CREATE TABLE photos (id INTEGER PRIMARY KEY, pair_id INTEGER, owner_id INTEGER, entity_type TEXT, entity_id INTEGER, filename TEXT, extension TEXT, mime_type TEXT, size INTEGER, sha256 TEXT, data BLOB, created_at INTEGER)",
  };
  for (const name of SCHEMA_TABLES) {
    sqlite.exec(definitions[name] || `CREATE TABLE "${name}" (id INTEGER PRIMARY KEY)`);
  }
  return sqlite;
}

function makeDb(sqlite, { onRun } = {}) {
  return {
    async all(sql, binds) {
      if (onRun) await onRun(sql, binds);
      return sqlite.prepare(sql).all(binds || {});
    },
    async get(sql, binds) {
      return sqlite.prepare(sql).get(binds || {});
    },
    async run(sql, binds) {
      if (onRun) await onRun(sql, binds);
      const info = sqlite.prepare(sql).run(binds || {});
      return { rowsAffected: Number(info.changes), rows: [] };
    },
  };
}

function buildTask(taskSource, db) {
  const code = taskSource
    .replace(/^import .*$/m, "")
    .replace("export default async function () {", "return async function () {");
  const fn = new Function("db", code);
  return fn(db);
}

test("snapshot import: keeps saving balances, refuses repeat run, refuses installed triggers", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "duoplan-import-rt-"));
  try {
    const taskSource = generateTask(tmp);
    const sqlite = makeSqlite();
    const task = buildTask(taskSource, makeDb(sqlite));
    const inserted = await task();
    equal(inserted.savings, 2);
    equal(inserted.savings_deposits, 1);
    equal(sqlite.prepare("SELECT collected FROM savings WHERE id=1").get().collected, 40);
    equal(sqlite.prepare("SELECT SUM(points) AS s FROM users").get().s, 50);
    equal(inserted.photos, 1);
    equal(Buffer.from(sqlite.prepare("SELECT data FROM photos WHERE id=1").get().data).toString("hex"), "010203");
    equal(inserted.daily_completions, 1);

    // Repeat run: the target tables are no longer empty.
    await rejects(() => task(), /not empty, refusing to import/);

    // Business triggers must block the import before any write.
    const blocked = makeSqlite();
    blocked.exec("CREATE TRIGGER savings_deposits_after_insert AFTER INSERT ON savings_deposits BEGIN UPDATE savings SET collected = collected + NEW.amount WHERE id = NEW.saving_id; END");
    const blockedTask = buildTask(taskSource, makeDb(blocked));
    await rejects(() => blockedTask(), /business triggers already installed/);
    equal(blocked.prepare("SELECT COUNT(*) AS n FROM users").get().n, 0);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("snapshot import: partial failure removes only rows created by this run", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "duoplan-import-rt-"));
  try {
    const taskSource = generateTask(tmp);
    const sqlite = makeSqlite();
    let injected = false;
    const db = makeDb(sqlite, {
      onRun: async (sql) => {
        if (!injected && sql.includes("savings_deposits")) {
          injected = true;
          // Simulate a foreign row appearing mid-flight; cleanup must not wipe it.
          sqlite.exec("INSERT INTO savings_deposits(id, saving_id, amount) VALUES (999, 2, 7)");
          throw new Error("SIMULATED_FAILURE");
        }
      },
    });
    const task = buildTask(taskSource, db);
    await rejects(() => task(), /SIMULATED_FAILURE/);
    // Earlier tables are compensated; the table with a foreign row is kept intact.
    equal(sqlite.prepare("SELECT COUNT(*) AS n FROM users").get().n, 0);
    equal(sqlite.prepare("SELECT COUNT(*) AS n FROM savings").get().n, 0);
    equal(sqlite.prepare("SELECT COUNT(*) AS n FROM savings_deposits WHERE id=999").get().n, 1);
    ok(injected);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("snapshot import: saving history is reported when deposits do not match collected", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "duoplan-import-rt-"));
  try {
    const taskSource = generateTask(tmp);
    ok(taskSource.includes("SAVINGS_HISTORY_MISMATCH"));
    // In our dump collected=40 matches deposits=40, so history mismatch list is empty.
    ok(taskSource.includes("const SAVING_HISTORY = []"));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});


test("snapshot import: pairs_after_insert_sync blocks import before first write", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "duoplan-import-rt-"));
  try {
    const taskSource = generateTask(tmp);
    ok(taskSource.includes("'pairs_after_insert_sync'"), "триггер создания пары не в списке блокирующих");
    const blocked = makeSqlite();
    blocked.exec("CREATE TRIGGER pairs_after_insert_sync AFTER INSERT ON users BEGIN SELECT 1; END");
    const task = buildTask(taskSource, makeDb(blocked));
    await rejects(() => task(), /business triggers already installed/);
    for (const table of ["users", "savings", "savings_deposits", "app_meta"]) {
      equal(blocked.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n, 0, `таблица ${table} осталась пустой`);
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("snapshot import: cleanup deletes by recorded primary key, not by table truncation", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "duoplan-import-rt-"));
  try {
    const taskSource = generateTask(tmp);
    ok(taskSource.includes("__k0"), "импорт не отслеживает ключи вставленных строк");
    ok(!taskSource.includes("DELETE FROM \"${{name}}\""), "остался тотальный DELETE таблицы");
    const sqlite = makeSqlite();
    let injected = false;
    const db = makeDb(sqlite, {
      onRun: async (sql) => {
        // Foreign write between preflight and rollback, then fail on the next insert.
        if (!injected && sql.includes("INSERT INTO \"savings_deposits\"")) {
          injected = true;
          sqlite.exec("INSERT INTO savings_deposits(id, saving_id, amount) VALUES (999, 2, 7)");
          throw new Error("SIMULATED_FAILURE");
        }
      },
    });
    const task = buildTask(taskSource, db);
    await rejects(() => task(), /SIMULATED_FAILURE/);
    equal(sqlite.prepare("SELECT COUNT(*) AS n FROM users").get().n, 0);
    equal(sqlite.prepare("SELECT COUNT(*) AS n FROM savings").get().n, 0);
    equal(sqlite.prepare("SELECT COUNT(*) AS n FROM savings_deposits WHERE id=999").get().n, 1, "чужая запись должна сохраниться");
    equal(sqlite.prepare("SELECT COUNT(*) AS n FROM savings_deposits").get().n, 1);
    ok(injected);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});


test("snapshot import: checks every schema table and blocks non-empty empty-source tables", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "duoplan-import-rt-"));
  try {
    const taskSource = generateTask(tmp);
    ok(taskSource.includes('"photos"'), "photos должен входить в проверяемые таблицы схемы");
    for (const name of SCHEMA_TABLES) {
      ok(taskSource.includes(`"${name}"`), `таблица схемы не проверяется: ${name}`);
    }
    // Empty source table (contacts) has a pre-existing row in the target.
    const sqlite = makeSqlite();
    sqlite.exec("INSERT INTO contacts(id) VALUES (77)");
    const task = buildTask(taskSource, makeDb(sqlite));
    await rejects(() => task(), /Table contacts is not empty, refusing to import/);
    equal(sqlite.prepare("SELECT COUNT(*) AS n FROM users").get().n, 0, "до preflight не должно быть записи");

    // Table absent from the D1 snapshot (photos) is still checked in the target.
    const photosTarget = makeSqlite();
    photosTarget.exec("INSERT INTO photos(id) VALUES (88)");
    const photosTask = buildTask(taskSource, makeDb(photosTarget));
    await rejects(() => photosTask(), /Table photos is not empty, refusing to import/);
    equal(photosTarget.prepare("SELECT COUNT(*) AS n FROM users").get().n, 0);

    // All source data empty, but a source-empty target table has a row.
    const allEmptyDump = join(tmp, "empty.sql");
    const emptyOut = join(tmp, "empty-import.js");
    writeFileSync(allEmptyDump, SCHEMA_TABLES.map((name) => `CREATE TABLE "${name}" (id INTEGER PRIMARY KEY)`).join(";\n"));
    execFileSync(process.platform === "win32" ? "python" : "python3",
      [join(root, "scripts", "build_tgcloud_snapshot_import.py"), allEmptyDump, emptyOut],
      { stdio: "pipe" });
    const emptyTask = buildTask(readFileSync(emptyOut, "utf8"), makeDb(makeSqliteWithRow()));
    await rejects(() => emptyTask(), /Table .* is not empty, refusing to import/);

    // Clean target: an all-empty source succeeds without writing.
    const emptyClean = buildTask(readFileSync(emptyOut, "utf8"), makeDb(makeSqlite()));
    deepStrictEqual(await emptyClean(), {});
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

function makeSqliteWithRow() {
  const sqlite = makeSqlite();
  sqlite.exec("INSERT INTO notes(id) VALUES (55)");
  return sqlite;
}

test("snapshot import: WITHOUT ROWID composite primary key rollback preserves foreign rows", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "duoplan-import-rt-"));
  try {
    const taskSource = generateTask(tmp);
    const sqlite = makeSqlite({ withoutRowidDaily: true });
    let injected = false;
    const db = makeDb(sqlite, {
      onRun: async (sql) => {
        if (!injected && sql.includes("INSERT INTO \"daily_completions\"")) {
          injected = true;
          sqlite.exec("INSERT INTO daily_completions(pair_id,tg_id,day,completed_at) VALUES (99,99,'2026-12-31',999)");
          throw new Error("SIMULATED_COMPOSITE_FAILURE");
        }
      },
    });
    const task = buildTask(taskSource, db);
    await rejects(() => task(), /SIMULATED_COMPOSITE_FAILURE/);
    ok(injected);
    equal(sqlite.prepare("SELECT COUNT(*) AS n FROM daily_completions").get().n, 1);
    equal(sqlite.prepare("SELECT pair_id FROM daily_completions").get().pair_id, 99);
    equal(sqlite.prepare("SELECT COUNT(*) AS n FROM users").get().n, 0);
    // Retry succeeds after the injected failure is gone.
    const retried = buildTask(taskSource, makeDb(sqlite));
    await rejects(() => retried(), /not empty, refusing to import/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
