// Serverless integrity: pair lifecycle through triggers and safe import rollback.
import { test } from "node:test";
import { equal, ok } from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { TRIGGERS } from "../tgcloud/lib/triggers-defs.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const base64Source = readFileSync(join(root, "tgcloud/lib/base64.js"), "utf8").replace(/^export /gm, "");
const workerSource = readFileSync(join(root, "tgcloud/lib/worker.js"), "utf8")
  .replace(/^import \{ decodeBase64Bytes, encodeBase64Bytes \} from '\.\/base64\.js';?\s*$/m, () => base64Source)
  .replace(/^import .* from 'sdk';?\s*$/m, `const botApi = new Proxy({}, { get: () => async () => ({ message_id: 1 }) });
class InputFile { constructor(bytes, name, options = {}) { this.bytes = bytes; this.name = name; this.type = options.type; } }`);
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
      if (/RETURNING/i.test(sql)) {
        const rows = db.prepare(sql).all(...args);
        return { results: rows, meta: { changes: rows.length, last_row_id: Number(rows[0]?.rowid ?? rows[0]?.id ?? 0) } };
      }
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

function makeRequest(method, body, userId) {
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
  const pair = db._db.prepare("SELECT id, code, user_a FROM pairs").get();
  return { db, env, pair };
}

test("pair lifecycle: create, join, leave and return stay consistent", async () => {
  const { db, env, pair } = await setup();
  equal(db._db.prepare("SELECT COUNT(*) AS n FROM pair_members WHERE pair_id=?").get(pair.id).n, 1);
  equal(db._db.prepare("SELECT pair_id FROM users WHERE tg_id=1").get().pair_id, pair.id);

  await call(env, "GET", "/api/state", undefined, 2);
  const joined = await call(env, "POST", "/api/pair/join", { code: pair.code }, 2);
  equal(joined.status, 200, JSON.stringify(joined.body));
  equal(db._db.prepare("SELECT user_b FROM pairs WHERE id=?").get(pair.id).user_b, 2);
  equal(db._db.prepare("SELECT role FROM pair_members WHERE pair_id=? AND tg_id=2").get(pair.id).role, "b");
  equal(db._db.prepare("SELECT pair_id FROM users WHERE tg_id=2").get().pair_id, pair.id);

  const left = await call(env, "POST", "/api/pair/leave", {}, 2);
  equal(left.status, 200, JSON.stringify(left.body));
  equal(db._db.prepare("SELECT awaiting_return FROM pairs WHERE id=?").get(pair.id).awaiting_return, 1);
  equal(db._db.prepare("SELECT COUNT(*) AS n FROM pair_members WHERE pair_id=?").get(pair.id).n, 1);
  equal(db._db.prepare("SELECT pair_id FROM users WHERE tg_id=2").get().pair_id, null);

  const returned = await call(env, "POST", "/api/pair/join", { code: pair.code }, 2);
  equal(returned.status, 200, JSON.stringify(returned.body));
  equal(db._db.prepare("SELECT COUNT(*) AS n FROM pair_members WHERE pair_id=?").get(pair.id).n, 2);

  await call(env, "POST", "/api/memories", { body: "Общая запись", day: "2026-12-25" });
  const leaveOwner = await call(env, "POST", "/api/pair/leave", {}, 1);
  equal(leaveOwner.status, 200);
  const leavePartner = await call(env, "POST", "/api/pair/leave", {}, 2);
  equal(leavePartner.status, 200);
  equal(db._db.prepare("SELECT COUNT(*) AS n FROM pairs WHERE id=?").get(pair.id).n, 0);
  equal(db._db.prepare("SELECT COUNT(*) AS n FROM pair_members WHERE pair_id=?").get(pair.id).n, 0);
  equal(db._db.prepare("SELECT COUNT(*) AS n FROM memories WHERE pair_id=?").get(pair.id).n, 0);
});

test("import rollback removes only rows inserted by this import", async () => {
  const { db, env } = await setup();
  const seeded = await call(env, "POST", "/api/data/import", {
    sections: { plans: [{ title: "Существующий план", day: "2027-01-01", created_at: 1 }] },
  });
  equal(seeded.status, 200, JSON.stringify(seeded.body));
  equal(db._db.prepare("SELECT COUNT(*) AS n FROM tasks").get().n, 1);
  // Сбой на последнем шаге поставки: контакт вставлен, номера — нет.
  db._db.exec("CREATE TRIGGER test_fail_contacts BEFORE INSERT ON contact_phones BEGIN SELECT RAISE(ABORT, 'TEST_FAIL'); END");
  let failureCode = 0;
  try {
    await call(env, "POST", "/api/data/import", {
      sections: {
        plans: [{ title: "Импортируемый план", day: "2027-02-02", created_at: 2 }],
        contacts: [{ name: "Маша", phones: ["+7 900 000-00-00"] }],
      },
    });
  } catch (error) {
    failureCode = error instanceof HttpError ? error.status : 500;
    equal(error.message, "TEST_FAIL");
  }
  equal(failureCode, 500);
  equal(db._db.prepare("SELECT COUNT(*) AS n FROM tasks").get().n, 1, "частично вставленный план откатан");
  equal(db._db.prepare("SELECT title FROM tasks").get().title, "Существующий план", "чуж/старый план не удалён");
  equal(db._db.prepare("SELECT COUNT(*) AS n FROM contacts").get().n, 0, "контакт откатан");
  equal(db._db.prepare("SELECT COUNT(*) AS n FROM contact_phones").get().n, 0);
  // Повторная поставка после устранения сбоя проходит целиком.
  db._db.exec("DROP TRIGGER test_fail_contacts");
  const retried = await call(env, "POST", "/api/data/import", {
    sections: {
      plans: [{ title: "Импортируемый план", day: "2027-02-02", created_at: 2 }],
      contacts: [{ name: "Маша", phones: ["+7 900 000-00-00"] }],
    },
  });
  equal(retried.status, 200, JSON.stringify(retried.body));
  equal(db._db.prepare("SELECT COUNT(*) AS n FROM tasks").get().n, 2);
  equal(db._db.prepare("SELECT COUNT(*) AS n FROM contacts").get().n, 1);
  equal(db._db.prepare("SELECT COUNT(*) AS n FROM contact_phones").get().n, 1);
});


test("user data import: concurrent foreign row survives rollback and retry works", async () => {
  const { db, env, pair } = await setup();
  db._db.exec("CREATE TRIGGER test_concurrent_fail BEFORE INSERT ON contact_phones BEGIN SELECT RAISE(ABORT, 'CONCURRENT_FAIL'); END");
  let injected = false;
  const base = env.DB;
  env.DB = {
    ...base,
    prepare(sql) {
      const stmt = base.prepare(sql);
      return {
        ...stmt,
        bind(...args) {
          const bound = stmt.bind(...args);
          return {
            ...bound,
            async run() {
              if (!injected && sql.includes("INTO contact_phones")) {
                injected = true;
                // A concurrent user writes a plan between import start and failure.
                db._db.prepare("INSERT INTO tasks(pair_id,title,status,created_by,created_at) VALUES(?,?,?,?,?)")
                  .run(pair.id, "Чужой план", "open", 777, 1);
              }
              return bound.run();
            },
          };
        },
      };
    },
  };
  let failed = false;
  try {
    await call(env, "POST", "/api/data/import", {
      sections: {
        plans: [{ title: "Наш импорт", day: "2027-02-02", created_at: 2 }],
        contacts: [{ name: "Маша", phones: ["+7 900 000-00-00"] }],
      },
    });
  } catch (error) {
    failed = true;
    equal(error.message, "CONCURRENT_FAIL");
  }
  ok(failed);
  ok(injected, "конкурентная запись должна была произойти");
  const titles = db._db.prepare("SELECT title FROM tasks ORDER BY title").all().map((r) => r.title);
  equal(titles.includes("Чужой план"), true, "чужая запись не должна удаляться rollback-ом");
  equal(titles.includes("Наш импорт"), false, "частично вставленный план должен быть удалён");
  equal(db._db.prepare("SELECT COUNT(*) AS n FROM contacts").get().n, 0);
  db._db.exec("DROP TRIGGER test_concurrent_fail");
  env.DB = base;
  const retried = await call(env, "POST", "/api/data/import", {
    sections: {
      plans: [{ title: "Наш импорт", day: "2027-02-02", created_at: 2 }],
      contacts: [{ name: "Маша", phones: ["+7 900 000-00-00"] }],
    },
  });
  equal(retried.status, 200, JSON.stringify(retried.body));
  equal(db._db.prepare("SELECT COUNT(*) AS n FROM tasks").get().n, 2);
  equal(db._db.prepare("SELECT COUNT(*) AS n FROM contacts").get().n, 1);
});

test("Flo delete: share and notifications are disabled before every failing delete step", async () => {
  const tables = ["cycle_logs", "cycle_periods", "cycle_med_logs", "cycle_meds", "cycle_measurements"];
  for (const failTable of tables) {
    const { db, env, pair } = await setup();
    await call(env, "GET", "/api/state", undefined, 2);
    const joined = await call(env, "POST", "/api/pair/join", { code: pair.code }, 2);
    equal(joined.status, 200);
    db._db.prepare("UPDATE users SET gender='female' WHERE tg_id=1").run();
    db._db.prepare("INSERT INTO cycle_profiles(tg_id,share_enabled,share_level,share_sex,share_mood,share_sleep,share_bbt,share_confirmed,context,notify_enabled,notify_period,share_notify,created_at,updated_at) VALUES(1,1,'full',1,1,1,1,1,'pregnancy',1,1,1,1,1)").run();
    db._db.prepare("INSERT INTO cycle_logs(tg_id,date,mood,created_at,updated_at) VALUES(1,'2026-12-20','calm',1,1)").run();
    db._db.prepare("INSERT INTO cycle_periods(tg_id,start_date,end_date,created_at,updated_at) VALUES(1,'2026-12-18','2026-12-22',1,1)").run();
    db._db.prepare("INSERT INTO cycle_meds(tg_id,name,start_date,status,created_at,updated_at) VALUES(1,'Магний','2026-12-01','active',1,1)").run();
    const medId = db._db.prepare("SELECT id FROM cycle_meds WHERE tg_id=1").get().id;
    db._db.prepare("INSERT INTO cycle_med_logs(med_id,tg_id,date,status,created_at,updated_at) VALUES(?,1,'2026-12-20','taken',1,1)").run(medId);
    db._db.prepare("INSERT INTO cycle_measurements(tg_id,date,kind,value,created_at,updated_at) VALUES(1,'2026-12-20','bbt',36.6,1,1)").run();
    db._db.exec(`CREATE TRIGGER test_fail_flo BEFORE DELETE ON ${failTable} BEGIN SELECT RAISE(ABORT, 'FLO_FAIL'); END`);
    let error;
    try {
      await call(env, "POST", "/api/cycle/delete", { confirm: "DELETE" }, 1);
    } catch (caught) {
      error = caught;
    }
    ok(error, `${failTable}: искусственный сбой должен прервать удаление`);
    const profile = db._db.prepare("SELECT share_enabled,share_sex,share_mood,share_sleep,share_bbt,share_confirmed,share_notify,notify_enabled,notify_period,context FROM cycle_profiles WHERE tg_id=1").get();
    equal(profile.share_enabled, 0);
    for (const col of ["share_sex", "share_mood", "share_sleep", "share_bbt", "share_confirmed", "share_notify", "notify_enabled", "notify_period"]) {
      equal(profile[col], 0, `${failTable}: ${col} должен быть выключен первым действием`);
    }
    const partnerView = await call(env, "GET", "/api/cycle/partner", undefined, 2);
    equal(partnerView.status, 200);
    equal(partnerView.body.shared, false, `${failTable}: партнёр не должен видеть личные данные после сбоя`);
  }
});
