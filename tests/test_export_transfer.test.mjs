// PD-EXPORT-001: перенос групп кино и копилок.
//
// Аудит 2026-12-13 (B6, B7): экспорт писал group_title и локальный saving_id,
// которые импорт не мог восстановить, а таблицы movie_groups/movie_group_items
// и savings/savings_deposits вообще не участвовали в переносе. Здесь
// проверяется новый контракт: группа едет с составом и порядком частей,
// копилка — с историей взносов, поездка привязывается по ключу из файла.
//
// Запуск: node --test tests/test_export_transfer.test.mjs
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { deepStrictEqual, equal, ok, rejects } from "node:assert/strict";
import { test } from "node:test";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const source = readFileSync(join(root, "tgcloud/lib/worker.js"), "utf8");

function extractBraced(declaration) {
  const start = source.indexOf(declaration);
  if (start === -1) throw new Error(`${declaration} не найдено`);
  let depth = 0;
  for (let j = source.indexOf("{", start); j < source.length; j++) {
    if (source[j] === "{") depth++;
    else if (source[j] === "}") {
      depth--;
      if (depth === 0) return source.slice(start, j + 1);
    }
  }
  throw new Error(`незакрытый блок: ${declaration}`);
}

function extractLine(prefix) {
  const start = source.indexOf(prefix);
  if (start === -1) throw new Error(`${prefix} не найдено`);
  return source.slice(start, source.indexOf("\n", start));
}

const buildApi = new Function(
  "json", "ensureSchemaOnce", "telegramUser", "validTimeZone", "ensureUser",
  "rateLimit", "readJson", "state", "membership", "ownerIds", "telegramForm", "InputFile",
  [
    extractBraced("class HttpError"),
    extractLine("const now = "),
    extractLine("const clean = "),
    extractLine("const DEFAULT_TZ"),
    extractLine("const APP_VERSION"),
    extractLine("const ACCENT_KEYS"),
    extractLine("const STATE_ACTIVE_LIMIT"),
    extractBraced("function validateSchema"),
    extractBraced("function textField"),
    extractBraced("function validDate"),
    extractBraced("function optionalTime"),
    extractBraced("function showYearsValue"),
    extractBraced("function parseUrlString"),
    extractBraced("function wishUrl"),
    extractBraced("function validTimeZone"),
    extractBraced("function contactNewId"),
    extractBraced("function localDay"),
    extractLine("const MOVIE_GROUP_TYPES = "),
    extractLine("const MOVIE_GROUP_TITLE_MAX = "),
    extractLine("const MOVIE_GROUP_MAX_ITEMS = "),
    extractLine("const MOVIE_GROUP_ID_RE = "),
    extractBraced("function movieGroupType"),
    extractBraced("const EXPORT_SECTIONS = {"),
    extractBraced("const EXPORT_LABELS = {"),
    extractBraced("const EXPORT_SQL = {"),
    extractBraced("function exportSectionBinds("),
    extractBraced("function exportSections("),
    extractBraced("function exportMemoryRow"),
    extractBraced("function exportDateRow"),
    extractBraced("const EXPORT_ROW_MAPPERS = {"),
    extractLine("const EXPORT_FILE_SCHEMA = "),
    extractBraced("function buildExportEnvelope"),
    extractBraced("function ownerIds"),
    extractBraced("async function api"),
    "return api;"
  ].join("\n")
);

function resultsFor(sql, rows) {
  if (sql.includes("FROM savings_deposits")) return rows.savingDeposits || [];
  if (sql.includes("FROM savings")) return rows.savings || [];
  // До movies: SQL кино содержит подзапрос по movie_group_items.
  if (sql.includes("FROM movie_groups g")) return rows.movieGroups || [];
  if (sql.includes("FROM movies")) return rows.movies || [];
  if (sql.includes("FROM trips")) return rows.trips || [];
  if (sql.includes("FROM cycle")) return rows.cycle || [];
  return [];
}

// Мок D1: SELECT-ы отдают подготовленные строки, INSERT-ы собираются в
// queries и получают последовательные last_row_id (как настоящий D1).
function makeEnv({ pair, rows = {}, body = {}, tgId = 777, gender = "male", changesFor = () => 1, firstFor = () => undefined, allFor = () => undefined }) {
  const queries = [];
  let rowId = 1000;
  const groupLinks = new Map();
  const applyWrite = (sql, args) => {
    let changes = changesFor(sql, args);
    // Учёт реально вставленных связей группы: импорт сверяет фактическое
    // число связей, а не длину входного массива. Условные DELETE теперь
    // входят в тот же batch, поэтому мок проверяет их условие сам.
    if (changes > 0 && sql.includes("INTO movie_group_items(")) {
      groupLinks.set(args[1], (groupLinks.get(args[1]) || 0) + 1);
    }
    if (sql.includes("DELETE FROM movie_group_items")) {
      changes = groupLinks.get(args[0]) >= 2 ? 0 : 1;
      if (changes > 0) groupLinks.set(args[0], 0);
    }
    if (sql.includes("DELETE FROM movie_groups")) {
      changes = groupLinks.get(args[0]) >= 2 ? 0 : 1;
    }
    return { meta: { changes, last_row_id: ++rowId } };
  };
  const db = {
    // B14: весь импорт исполняется одним batch — мок считает изменения
    // по тем же правилам, что и отдельный run().
    async batch(statements = []) {
      return statements.map((statement) => applyWrite(statement._sql, statement._args));
    },
    prepare(sql) {
      return {
        first: async () => (sql.includes("MAX(id)") ? { max: 1000 } : null),
        bind(...args) {
          queries.push({ sql, args });
          return {
            _sql: sql,
            _args: args,
            run: async () => applyWrite(sql, args),
            all: async () => {
              const custom = allFor(sql, args);
              return { results: custom !== undefined ? custom : resultsFor(sql, rows) };
            },
            first: async () => {
              const custom = firstFor(sql, args);
              if (custom !== undefined) return custom;
              if (sql.includes("MAX(id)")) return { max: 1000 };
              // COUNT связей группы — по факту вставок, а не по моку.
              if (sql.includes("COUNT(*) AS n FROM movie_group_items")) {
                return { n: groupLinks.get(args[0]) || 0 };
              }
              return null;
            }
          };
        }
      };
    }
  };
  const uploads = [];
  const request = { method: "POST", headers: { get: () => null } };
  const api = buildApi(
    (data, status = 200) => ({ data, status }),
    async () => {},
    async () => ({ id: tgId, first_name: "Тест" }),
    new Function(`${extractBraced("function validTimeZone")}; return validTimeZone;`)(),
    async () => ({ tg_id: tgId, gender }),
    async () => {},
    async () => body,
    async () => ({ user: { tg_id: tgId, gender }, pair }),
    async () => pair,
    async () => [],
    async (env, method, form) => {
      uploads.push({ env, method, form });
      return { ok: true };
    },
    class InputFile { constructor(bytes, name, options = {}) { this.bytes = bytes; this.name = name; this.type = options.type; } async text() { return new TextDecoder().decode(this.bytes); } }
  );
  return { api, env: { DB: db }, queries, request, uploads };
}

const exportEnvelope = async (env0) => {
  await env0.api(env0.request, env0.env, new URL("https://duoplan.test/api/data/export"));
  return JSON.parse(await env0.uploads[0].form.get("document").text());
};
const callImport = (env0) => env0.api(env0.request, env0.env, new URL("https://duoplan.test/api/data/import"));

// ------------------------------------------------------------------
// B6 — группы кино
// ------------------------------------------------------------------
test("B6: группа кино выгружается с составом, типом и порядком частей", async () => {
  const env0 = makeEnv({
    pair: { id: 3, timezone: "Europe/Moscow" }, gender: "female",
    body: { sections: { movie_groups: "all" } },
    rows: {
      movieGroups: [
        { id: "g-1", title: "Властелин колец", group_type: "story", created_at: 100, position: 0, imdb_id: "tt0120737", movie_title: "Братство кольца", year: 2001, kind: "movie", watched: 0, watched_at: null, rating: 8.9, rating_source: "imdb", runtime: 178, seasons: null, episodes: null, url: null, resume_position: "0:42:00" },
        { id: "g-1", title: "Властелин колец", group_type: "story", created_at: 100, position: 1, imdb_id: "tt0167261", movie_title: "Две башни", year: 2002, kind: "movie", watched: 1, watched_at: 500, rating: 8.8, rating_source: "imdb", runtime: 179, seasons: null, episodes: null, url: null, resume_position: null }
      ]
    }
  });
  const envelope = await exportEnvelope(env0);
  const group = envelope.sections.movie_groups[0];
  equal(envelope.sections.movie_groups.length, 1, "строки частей не собраны в одну группу");
  equal(group.title, "Властелин колец");
  equal(group.group_type, "story", "тип группы потерян");
  deepStrictEqual(group.items.map((item) => item.imdb_id), ["tt0120737", "tt0167261"], "порядок частей потерян");
  // Просмотренная часть не попадает в секцию «кино», но нужна группе.
  equal(group.items[1].watched, true, "состояние просмотра части потеряно");
  equal(group.items[1].watched_at, 500);
  equal(group.items[0].resume_position, "0:42:00");
});

test("B6: импорт группы создаёт стопку и связи с новыми локальными id", async () => {
  const env0 = makeEnv({
    pair: { id: 3, timezone: "Europe/Moscow" },
    body: { sections: { movie_groups: [{
      id: "g-1", title: "Властелин колец", group_type: "story", created_at: 100,
      items: [
        { imdb_id: "tt0120737", title: "Братство кольца", year: 2001, kind: "movie", watched: false },
        { imdb_id: "tt0167261", title: "Две башни", year: 2002, kind: "movie", watched: true, watched_at: 500 }
      ]
    }] } }
  });
  const response = await callImport(env0);
  const groupInsert = env0.queries.find((q) => q.sql.includes("INTO movie_groups("));
  ok(groupInsert, "группа не создана");
  equal(groupInsert.args[2], "Властелин колец");
  equal(groupInsert.args[3], "story", "тип группы не восстановлен");
  const groupId = groupInsert.args[0];
  const items = env0.queries.filter((q) => q.sql.includes("INSERT OR IGNORE INTO movie_group_items"));
  equal(items.length, 2, "связи группы не созданы");
  const movieIds = env0.queries.filter((q) => q.sql.includes("INTO movies(")).map((q) => q.args[0]);
  deepStrictEqual(items.map((q) => [q.args[1], q.args[2], q.args[3]]), [
    [groupId, movieIds[0], 0],
    [groupId, movieIds[1], 1]
  ], "порядок или id частей неверны");
  // Просмотренная часть создаётся просмотренной, а не сбрасывается в «хочу».
  const watchedInsert = env0.queries.filter((q) => q.sql.includes("INTO movies("))[1];
  // B14: первый bind — заранее зарезервированный локальный id курса/фильма.
  equal(watchedInsert.args[14], 1, "watched части группы потерян");
  equal(watchedInsert.args[15], 500, "дата просмотра части потеряна");
  deepStrictEqual(response.data, { ok: true, counts: { movie_groups: 1 }, skipped: {} });
});

test("B6: неполная группа (меньше двух валидных частей) не создаётся", async () => {
  const env0 = makeEnv({
    pair: { id: 3, timezone: "Europe/Moscow" },
    body: { sections: { movie_groups: [{
      title: "Одна часть", group_type: "collection",
      items: [{ imdb_id: "tt0120737", title: "Братство кольца", year: 2001, kind: "movie" }]
    }] } }
  });
  await rejects(
    callImport(env0),
    (error) => error.status === 400 && error.code === "INVALID_ROW"
  );
  equal(env0.queries.filter((q) => q.sql.includes("INTO movie_groups(")).length, 0, "битая группа записана");
});

test("B6: повторный импорт той же группы не создаёт вторую стопку", async () => {
  const env0 = makeEnv({
    pair: { id: 3, timezone: "Europe/Moscow" },
    body: { sections: { movie_groups: [{
      id: "g-1", title: "Трилогия", group_type: "story",
      items: [
        { imdb_id: "tt0120737", title: "Братство кольца", year: 2001, kind: "movie" },
        { imdb_id: "tt0167261", title: "Две башни", year: 2002, kind: "movie" }
      ]
    }] } },
    // Группа с таким id уже есть: повторная стопка не создаётся.
    firstFor: (sql) => (sql.includes("FROM movie_groups") ? { id: "g-1" } : undefined)
  });
  const response = await callImport(env0);
  equal(env0.queries.filter((q) => q.sql.includes("INTO movie_group_items(")).length, 0, "связи группы продублированы");
  deepStrictEqual(response.data, { ok: true, counts: {}, skipped: { movie_groups: 1 } });
});

test("B6: часть уже в другой группе — стопка не создаётся и фильм не дублируется", async () => {
  const existing = new Map([["tt0120737", { id: 501 }], ["tt0167261", { id: 502 }]]);
  const env0 = makeEnv({
    pair: { id: 3, timezone: "Europe/Moscow" },
    body: { sections: { movie_groups: [{
      id: "g-2", title: "Дилогия", group_type: "collection",
      items: [
        { imdb_id: "tt0120737", title: "Братство кольца", year: 2001, kind: "movie" },
        { imdb_id: "tt0167261", title: "Две башни", year: 2002, kind: "movie" }
      ]
    }] } },
    allFor: (sql) => (sql.includes("FROM movies")
      ? [...existing].map(([imdb_id, row]) => ({ id: row.id, imdb_id }))
      : undefined),
    firstFor: (sql, args) => {
      // 502 уже состоит в другой группе (UNIQUE(movie_id)).
      if (sql.includes("SELECT group_id FROM movie_group_items")) return args[0] === 502 ? { group_id: "other" } : null;
      return undefined;
    }
  });
  const response = await callImport(env0);
  equal(env0.queries.filter((q) => q.sql.includes("INSERT OR IGNORE INTO movies")).length, 0, "существующие фильмы вставлены повторно");
  equal(env0.queries.filter((q) => q.sql.includes("INTO movie_groups(")).length, 0, "создана группа из одной части");
  deepStrictEqual(response.data, { ok: true, counts: {}, skipped: { movie_groups: 1 } });
});

// B10 (аудит 2026-12-13): повтор imdb_id внутри группы и фактические связи.
test("B10: повтор imdb_id внутри группы отклоняет файл до любых вставок", async () => {
  const env0 = makeEnv({
    pair: { id: 3, timezone: "Europe/Moscow" },
    body: { sections: {
      plans: [{ title: "Валидный план", day: "2027-01-01", created_at: 1 }],
      movie_groups: [{
        id: "g-3", title: "Дубль", group_type: "collection",
        items: [
          { imdb_id: "tt0120737", title: "Братство кольца", year: 2001, kind: "movie" },
          { imdb_id: "tt0120737", title: "Братство кольца", year: 2001, kind: "movie" }
        ]
      }]
    } }
  });
  await rejects(
    callImport(env0),
    (error) => error.status === 400 && error.code === "INVALID_ROW"
  );
  // Валидация идёт до записи: не должно быть ни группы, ни плана из того же файла.
  equal(env0.queries.filter((q) => q.sql.includes("INTO movie_groups(")).length, 0, "группа записана");
  equal(env0.queries.filter((q) => q.sql.includes("INTO tasks(")).length, 0, "план из того же файла записан до валидации");
});

test("B10: разные imdb_id, сошедшиеся в один фильм, не дают группу", async () => {
  // Оба входа указывают на одну и ту же запись movies (например, ручная
  // правка файла): локальный id дедуплицируется, частей остаётся одна.
  const env0 = makeEnv({
    pair: { id: 3, timezone: "Europe/Moscow" },
    body: { sections: { movie_groups: [{
      id: "g-4", title: "Слияние", group_type: "collection",
      items: [
        { imdb_id: "tt0120737", title: "Братство кольца", year: 2001, kind: "movie" },
        { imdb_id: "tt0903747", title: "Братство кольца", year: 2001, kind: "movie" }
      ]
    }] } },
    allFor: (sql) => (sql.includes("FROM movies")
      ? [{ id: 700, imdb_id: "tt0120737" }, { id: 700, imdb_id: "tt0903747" }]
      : undefined)
  });
  const response = await callImport(env0);
  equal(env0.queries.filter((q) => q.sql.includes("INTO movie_groups(")).length, 0, "создана группа из одной части");
  deepStrictEqual(response.data, { ok: true, counts: {}, skipped: { movie_groups: 1 } });
});

test("B10: если связей вставилось меньше двух, группа удаляется", async () => {
  const env0 = makeEnv({
    pair: { id: 3, timezone: "Europe/Moscow" },
    body: { sections: { movie_groups: [{
      id: "g-5", title: "Гонка", group_type: "collection",
      items: [
        { imdb_id: "tt0120737", title: "Братство кольца", year: 2001, kind: "movie" },
        { imdb_id: "tt0167261", title: "Две башни", year: 2002, kind: "movie" }
      ]
    }] } },
    // Вторая связь отброшена UNIQUE(movie_id) — партнёр успел сгруппировать.
    changesFor: (sql, args) => (sql.includes("INTO movie_group_items(") && args[3] === 1 ? 0 : 1)
  });
  const response = await callImport(env0);
  equal(env0.queries.filter((q) => q.sql.includes("DELETE FROM movie_group_items")).length, 1, "связи не вычищены");
  equal(env0.queries.filter((q) => q.sql.includes("DELETE FROM movie_groups")).length, 1, "группа осталась в базе");
  deepStrictEqual(response.data, { ok: true, counts: {}, skipped: { movie_groups: 1 } });
});

// ------------------------------------------------------------------
// B7 — копилки и связь поездки
// ------------------------------------------------------------------
test("B7: копилка выгружается с историей взносов, поездка — по ключу", async () => {
  const env0 = makeEnv({
    pair: { id: 3, timezone: "Europe/Moscow" },
    body: { sections: { savings: "all", trips: "all" } },
    rows: {
      savings: [{ id: 12, kind: "shared", title: "На море", target: 100000, collected: 30000, created_at: 100, author: "Аня" }],
      savingDeposits: [{ saving_id: 12, tg_id: 888, amount: 20000, created_at: 110, author: "Боря" }],
      trips: [{ id: 5, title: "Сочи", note: null, saving_id: 12, visited: 0, visited_at: null, created_at: 130, author: "Аня" }]
    }
  });
  const envelope = await exportEnvelope(env0);
  const savingsQuery = env0.queries.find((q) => q.sql.includes("FROM savings "));
  deepStrictEqual(savingsQuery.args, [3, 777], "копилки «all»: нужен фильтр видимости");
  const saving = envelope.sections.savings[0];
  equal(saving.key, "saving:12", "у копилки нет устойчивого ключа");
  equal(saving.collected, 30000);
  deepStrictEqual(saving.deposits.map((d) => [d.amount, d.tg_id, d.author]), [[20000, 888, "Боря"]], "история взносов потеряна");
  const trip = envelope.sections.trips[0];
  equal(trip.saving_key, "saving:12", "связь поездки не сериализована ключом");
  ok(!("saving_id" in trip), "в файле остался локальный saving_id");
});

test("B7: импорт создаёт копилку, взносы и привязывает поездку по ключу", async () => {
  const env0 = makeEnv({
    pair: { id: 3, timezone: "Europe/Moscow", user_a: 777, user_b: 888 },
    body: { sections: {
      savings: [{
        key: "saving:12", title: "На море", kind: "shared", target: 100000, collected: 30000, created_at: 100,
        deposits: [
          { amount: 20000, tg_id: 888, created_at: 110 },
          { amount: 10000, tg_id: 999, created_at: 120 }
        ]
      }],
      trips: [{ title: "Сочи", note: null, visited: false, saving_key: "saving:12", created_at: 130 }]
    } }
  });
  const response = await callImport(env0);
  const savingInsert = env0.queries.find((q) => q.sql.startsWith("INSERT INTO savings("));
  ok(savingInsert, "копилка не создана");
  // id копилки резервируется заранее и становится первым bind-ом.
  const savingId = savingInsert.args[0];
  ok(Number.isInteger(savingId) && savingId > 0, "id копилки не выделен");
  deepStrictEqual(savingInsert.args.slice(1), [3, 777, "shared", "На море", 100000, 0, 100]);
  const collectedUpdate = env0.queries.find((q) => q.sql.startsWith("UPDATE savings SET collected="));
  deepStrictEqual(collectedUpdate.args, [30000, savingId], "итог копилки не выставлен после взносов");
  const deposits = env0.queries.filter((q) => q.sql.includes("INSERT INTO savings_deposits"));
  deepStrictEqual(deposits.map((q) => q.args), [
    [savingId, 888, 20000, 110],
    // 999 — не участник этой пары: автором становится импортёр.
    [savingId, 777, 10000, 120]
  ], "взносы не восстановлены");
  const tripInsert = env0.queries.find((q) => q.sql.startsWith("INSERT INTO trips("));
  ok(tripInsert, "поездка не создана");
  equal(tripInsert.args[8], savingId, "поездка не привязана к новой копилке");
  deepStrictEqual(response.data, { ok: true, counts: { savings: 1, trips: 1 }, skipped: {} });
});

test("B7: без секции копилок поездка остаётся без связи, а не с чужим id", async () => {
  const env0 = makeEnv({
    pair: { id: 3, timezone: "Europe/Moscow" },
    body: { sections: { trips: [{ title: "Сочи", visited: false, saving_key: "saving:12", created_at: 130 }] } }
  });
  await callImport(env0);
  const tripInsert = env0.queries.find((q) => q.sql.startsWith("INSERT INTO trips("));
  equal(tripInsert.args[8], null, "связь восстановлена без копилки в файле");
});

test("B7: legacy saving_id игнорируется — локальный id чужой базы не переносится", async () => {
  const env0 = makeEnv({
    pair: { id: 3, timezone: "Europe/Moscow" },
    body: { sections: { trips: [{ title: "Сочи", visited: false, saving_id: 12, created_at: 130 }] } }
  });
  await callImport(env0);
  const tripInsert = env0.queries.find((q) => q.sql.startsWith("INSERT INTO trips("));
  equal(tripInsert.args[8], null, "raw saving_id из старого файла попал в базу");
});

// ------------------------------------------------------------------
// B9 (аудит 2026-12-13) — связь поездки с копилкой не теряется молча
// ------------------------------------------------------------------
const tripsRow = (savingId) => ([{
  id: 5, title: "Сочи", note: null, saving_id: savingId,
  visited: 0, visited_at: null, created_at: 130, author: "Аня"
}]);

test("B9: экспорт поездок без раздела «Копилки» предупреждает о потерянных связях", async () => {
  const env0 = makeEnv({
    pair: { id: 3, timezone: "Europe/Moscow" },
    body: { sections: { trips: "all" } },
    rows: { trips: tripsRow(12) }
  });
  const response = await env0.api(env0.request, env0.env, new URL("https://duoplan.test/api/data/export"));
  const envelope = JSON.parse(await env0.uploads[0].form.get("document").text());
  equal(envelope.sections.trips[0].saving_key, "saving:12");
  deepStrictEqual(response.data.warnings, [{ code: "TRIPS_SAVINGS_UNLINKED", count: 1 }]);
});

test("B9: экспорт trips+savings=all с нужной копилкой проходит без предупреждений", async () => {
  const env0 = makeEnv({
    pair: { id: 3, timezone: "Europe/Moscow" },
    body: { sections: { trips: "all", savings: "all" } },
    rows: {
      trips: tripsRow(12),
      savings: [{ id: 12, kind: "shared", title: "На море", target: 100000, collected: 30000, created_at: 100, author: "Аня" }]
    }
  });
  const response = await env0.api(env0.request, env0.env, new URL("https://duoplan.test/api/data/export"));
  equal(response.data.warnings, undefined, "ложное предупреждение при полном наборе");
  equal(response.data.ok, true);
});

test("B9: savings=mine не включает общую копилку партнёра — экспорт предупреждает", async () => {
  const env0 = makeEnv({
    pair: { id: 3, timezone: "Europe/Moscow" },
    body: { sections: { trips: "all", savings: "mine" } },
    rows: {
      trips: tripsRow(12),
      // Состав «только мои»: общая копилка №12, созданная партнёром, не попала.
      savings: [{ id: 77, kind: "personal", title: "Моя", target: 5000, collected: 0, created_at: 50, author: "Аня" }]
    }
  });
  const response = await env0.api(env0.request, env0.env, new URL("https://duoplan.test/api/data/export"));
  deepStrictEqual(response.data.warnings, [{ code: "TRIPS_SAVINGS_UNLINKED", count: 1 }]);
});

test("B9: импорт поездок без копилок возвращает счётчик непривязанных", async () => {
  const env0 = makeEnv({
    pair: { id: 3, timezone: "Europe/Moscow" },
    body: { sections: { trips: [{ title: "Сочи", visited: false, saving_key: "saving:12", created_at: 130 }] } }
  });
  const response = await callImport(env0);
  equal(env0.queries.find((q) => q.sql.startsWith("INSERT INTO trips(")).args[8], null);
  deepStrictEqual(response.data.warnings, [{ code: "TRIPS_SAVINGS_UNLINKED", count: 1 }]);
  deepStrictEqual(response.data.skipped, {}, "непривязанная поездка не должна считаться дублем");
});

test("B12: экспорт Фло сохраняет ID курса и ссылку мед-лога", async () => {
  const env0 = makeEnv({
    pair: { id: 3, timezone: "Europe/Moscow" }, gender: "female",
    body: { sections: { cycle: "all" } },
    rows: { cycle: [
      { kind: "med", med_key: "41", day: "2026-10-01", note: "Магний", created_at: 1 },
      { kind: "med_log", med_key: "41", day: "2026-10-02", med_name: "Магний", created_at: 2 }
    ] }
  });
  const envelope = await exportEnvelope(env0);
  deepStrictEqual(envelope.sections.cycle.map((row) => [row.kind, row.med_key]), [["med", "41"], ["med_log", "41"]]);
});

test("B9: импорт поездок вместе с копилкой не даёт предупреждений", async () => {
  const env0 = makeEnv({
    pair: { id: 3, timezone: "Europe/Moscow" },
    body: { sections: {
      savings: [{ key: "saving:12", title: "На море", kind: "shared", target: 100000, collected: 0, created_at: 100, deposits: [] }],
      trips: [{ title: "Сочи", visited: false, saving_key: "saving:12", created_at: 130 }]
    } }
  });
  const response = await callImport(env0);
  equal(response.data.warnings, undefined, "ложное предупреждение при полном наборе");
  const savingId = env0.queries.find((q) => q.sql.startsWith("INSERT INTO savings(")).args[0];
  equal(env0.queries.find((q) => q.sql.startsWith("INSERT INTO trips(")).args[8], savingId);
});
