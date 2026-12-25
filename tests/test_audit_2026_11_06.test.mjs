// Регрессии к дефектам аудита 2026-11-06 (worker.js / public/app.js).
//
// Проверки уровня исходника — в стиле остальных тестов tests/*.test.mjs:
//
// * joinPair: batch коммитит все операторы даже при changes=0 у UPDATE pairs —
//   pair_members/users.pair_id писались «фантомно». Теперь они условны на
//   EXISTS(SELECT 1 FROM pairs WHERE id=? AND user_b=?) внутри того же batch.
// * Пустой PATCH несуществующей записи возвращал 200 — теперь 404.
// * PATCH savings принимал target < collected — теперь TARGET_BELOW_COLLECTED.
// * wishes.url писался как '' вместо NULL — нормализовано в обоих местах.
// * Окно ежегодного повтора дат на клиенте было +9 лет, на сервере/боте +8.
// * goal-item-done/goal-item-reopen отсутствовали в PARTNER_LOCKED_ACTIONS.
// * Вкладка «Дни рождения» не имела archiveMoreHtml — архив недостижим.
//
// Запуск: node --test tests/test_audit_2026_11_06.test.mjs
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { match, ok } from "node:assert/strict";
import { test } from "node:test";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const worker = readFileSync(join(root, "tgcloud/lib/worker.js"), "utf8");
const appJs = readFileSync(join(root, "public", "app.js"), "utf8");
const triggers = readFileSync(join(root, "tgcloud/lib/triggers-defs.js"), "utf8");

test("joinPair: membership и роль следуют за UPDATE pairs через триггер", () => {
  const start = worker.indexOf("async function joinPair(");
  const body = worker.slice(start, worker.indexOf("async function leavePair", start));
  ok(body.includes("UPDATE pairs SET user_b=?"), "joinPair должен заполнять пару одной командой");
  ok(!body.includes("INSERT INTO pair_members"), "членство создаёт триггер, а не второй запрос");
  ok(triggers.includes("pairs_after_join_sync") && triggers.includes("INSERT INTO pair_members"), "нет триггера join");
});

test("leavePair: связанные данные удаляет триггер удаления пары", () => {
  const start = worker.indexOf("async function leavePair(");
  const body = worker.slice(start, worker.indexOf("async function dailyFor", start));
  ok(body.includes("UPDATE pairs SET") && body.includes("DELETE FROM pairs WHERE id=?"), "leavePair должен менять/удалять пару одной командой");
  ok(triggers.includes("pairs_after_delete_cleanup") && triggers.includes("DELETE FROM movie_ratings") && triggers.includes("DELETE FROM savings_deposits"),
    "каскад пары должен быть в триггере");
});

test("пустой PATCH несуществующей записи — 404, а не 200", () => {
  const start = worker.indexOf("async function itemRoute(");
  const body = worker.slice(start, worker.indexOf("async function api(", start));
  match(body, /if \(!fields\.length\) \{[\s\S]*?NOT_FOUND/);
});

test("PATCH savings: цель не ниже собранной суммы", () => {
  match(worker, /TARGET_BELOW_COLLECTED/);
  match(worker, /SELECT id,collected,created_by,kind FROM savings/);
});

test("wishes.url нормализуется к NULL при POST и PATCH", () => {
  const post = worker.indexOf('INSERT INTO wishes(pair_id,owner_id,body,url,comment,created_at,is_private,shared_at)');
  ok(post !== -1, "POST wishes не найден");
  match(worker, /const wishLink = wishUrl\(body\.url\) \|\| null/);
  // Уточнение к желанию пишется тем же INSERT, пустое значение — NULL.
  match(worker, /const wishComment = clean\(body\.comment\) \|\| null/);
  // В PATCH ветке wishes — тоже || null (places уже так делал).
  const patchStart = worker.indexOf("async function itemRoute(");
  const patchBody = worker.slice(patchStart, worker.indexOf("async function api(", patchStart));
  ok(
    (patchBody.match(/field\("url", wishUrl\(body\.url\) \|\| null\)/g) || []).length >= 1,
    "PATCH wishes должен писать url как NULL, а не ''"
  );
});

test("PD-DATES-001: yearlyNext и nextOccurrence используют одно окно", () => {
  // BUG-3-02 (аудит 2026-11-23): окно начинается от max(текущий, исходный год)
  // — паттерн общий для планов и дат, по-прежнему ровно два цикла.
  const loops = appJs.match(/for \(let year = startYear; year < startYear \+ RECURRENCE_YEARS; year\+\+\)/g) || [];
  ok(loops.length === 2, "планы и даты должны использовать единое annual-окно");
  ok(appJs.includes("const RECURRENCE_YEARS = 10;"), "нет общей константы окна");
});

test("goal-item действия заблокированы при отсутствующем партнёре", () => {
  const set = appJs.match(/const PARTNER_LOCKED_ACTIONS = new Set\(\[([\s\S]*?)\]\)/);
  ok(set, "PARTNER_LOCKED_ACTIONS не найден");
  ok(set[1].includes('"goal-item-done"'), "goal-item-done должен быть в списке");
  ok(set[1].includes('"goal-item-reopen"'), "goal-item-reopen должен быть в списке");
});

test("вкладка «Дни рождения» имеет пагинацию архива", () => {
  const birthdaysBranch = appJs.match(/if \(datesView === "birthdays"\) \{[\s\S]*?\n    \}/);
  ok(birthdaysBranch, "ветка birthdays не найдена");
  ok(
    birthdaysBranch[0].includes('archiveMoreHtml("birthdays"'),
    "PD-DATES-001: у дней рождения должен быть свой archive-тип"
  );
});
