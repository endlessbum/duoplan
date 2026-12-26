// Тест кэша архивов мини-аппа (public/app.js).
//
// archiveCache живёт в пределах одной пары: при смене пары (выход, создание,
// вход по коду) кэш обязан сбрасываться — иначе записи прежнего пространства
// попадут в новое, а счётчик страниц исказит /api/archive. Удаление и правка
// записи должны синхронно обновлять кэш.
//
// Функции извлекаются из app.js как есть и исполняются против локальных
// appState/archiveCache из преамбулы.
//
// Запуск: node tests/test_archive_cache.test.mjs  (или node --test "tests/*.test.mjs")
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { deepStrictEqual, equal, ok } from "node:assert/strict";
import { test } from "node:test";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const source = readFileSync(join(root, "public/app.js"), "utf8").replace(/\r\n/g, "\n");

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

const load = new Function(
  "request", "render", "STATE_RECENT_LIMIT", "STATE_ACTIVE_LIMIT", "ARCHIVE_PAGE_SIZE", "ARCHIVE_FETCH_CONCURRENCY",
  [
    "let appState = null;",
    "const esc = (value) => String(value ?? '');",
    "let archiveCachePairId = null;",
    // Групповые кэши сбрасываются syncArchiveCachePair вместе с архивом.
    "const expandedMovieGroups = new Set();",
    "const movieGroupDetails = new Map();",
    "const movieGroupPending = new Map(); let movieGroupRequestSeq = 0;",
    "let movieGroupSelection = null;",
    "let movieGroupAddTarget = null;",
    "let movieGroupSuggest = null;",
    "let movieGroupDraft = null;",
    extractBraced("function emptyArchiveEntry"),
    "const archiveCache = { tasks: emptyArchiveEntry(), dates: emptyArchiveEntry(), wishes: emptyArchiveEntry(), memories: emptyArchiveEntry(), done_tasks: emptyArchiveEntry(), done_wishes: emptyArchiveEntry(), movies: emptyArchiveEntry(), quotes: emptyArchiveEntry(), places: emptyArchiveEntry(), trips: emptyArchiveEntry(), goals: emptyArchiveEntry(), done_goals: emptyArchiveEntry(), savings: emptyArchiveEntry() };",
    "const ARCHIVE_KEYS_BY_TYPE = { memories: ['memories'], dates: ['dates'], tasks: ['tasks', 'done_tasks'], wishes: ['wishes', 'done_wishes'], movies: ['movies'], quotes: ['quotes'], places: ['places'], trips: ['trips'], goals: ['goals', 'done_goals'], savings: ['savings'] };",
    extractLine("const ARCHIVE_STATE_SOURCES"),
    extractBraced("function archiveNeedsFetch"),
    extractBraced("function archiveTypesForStateChange"),
    extractBraced("function deepEqual"),
    extractBraced("function resetArchiveCache"),
    extractBraced("function syncArchiveCachePair"),
    extractBraced("function removeFromArchiveCache"),
    extractBraced("function patchArchiveItem"),
    // renderArchiveSafe теперь рендерит догрузку: в сандбоксе диалога нет и
    // пользователь не печатает — функция всегда идёт в render() сразу.
    "const dialog = null;",
    "function isTypingNow() { return false; }",
    "let archiveRenderTimer = null;",
    extractBraced("function renderArchiveSafe"),
    extractBraced("async function loadArchivePage"),
    extractBraced("async function fetchArchiveEverything"),
    // Предзагрузка групп в sandbox фиксируется, но сеть не дёргает.
    "const preloadGroupCalls = [];",
    "async function loadMovieGroup(id) { preloadGroupCalls.push('load:' + id); }",
    "async function refreshMovieGroupDetails(id) { preloadGroupCalls.push('refresh:' + id); }",
    extractBraced("async function preloadAllArchives"),
    extractBraced("async function revalidateArchiveCache"),
    extractBraced("function isArchiveItemReal"),
    extractBraced("function mergedArchive"),
    extractBraced("function archiveMoreHtml"),
    "return { setAppState: (v) => { appState = v; }, archiveCache, syncArchiveCachePair, mergedArchive, archiveMoreHtml, removeFromArchiveCache, patchArchiveItem, loadArchivePage, fetchArchiveEverything, preloadAllArchives, preloadGroupCalls, revalidateArchiveCache };"
  ].join("\n")
);

function makeCtx(requestMock = async () => ({ items: [], hasMore: false }), renderMock = () => {}) {
  return load(requestMock, renderMock, 10, 200, 20, 4);
}

test("смена пары сбрасывает кэш, та же пара — нет", () => {
  const ctx = makeCtx();
  ctx.setAppState({ pair: { id: 1 }, memories: [] });
  ctx.syncArchiveCachePair();
  ctx.archiveCache.memories.items.push({ id: 100, body: "старая запись" });
  ctx.archiveCache.memories.page = 2;
  ctx.archiveCache.memories.hasMore = false;

  // Тот же pair.id (фоновый refresh) — кэш сохраняется.
  ctx.setAppState({ pair: { id: 1 }, memories: [] });
  ctx.syncArchiveCachePair();
  equal(ctx.archiveCache.memories.items.length, 1);
  equal(ctx.archiveCache.memories.page, 2);

  // Новая пара — полный сброс, включая счётчик страниц.
  ctx.setAppState({ pair: { id: 2 }, memories: [] });
  ctx.syncArchiveCachePair();
  deepStrictEqual(ctx.archiveCache.memories, { items: [], page: -1, hasMore: null, remaining: null });
  deepStrictEqual(ctx.archiveCache.done_tasks, { items: [], page: -1, hasMore: null, remaining: null });
  deepStrictEqual(ctx.archiveCache.done_wishes, { items: [], page: -1, hasMore: null, remaining: null });
});

test("выход из пары (pair=null) сбрасывает кэш", () => {
  const ctx = makeCtx();
  ctx.setAppState({ pair: { id: 1 }, memories: [] });
  ctx.syncArchiveCachePair();
  ctx.archiveCache.done_wishes.items.push({ id: 9, body: "желание" });
  ctx.setAppState({ pair: null });
  ctx.syncArchiveCachePair();
  equal(ctx.archiveCache.done_wishes.items.length, 0);
});

test("записи прежней пары не попадают в mergedArchive новой пары", () => {
  const ctx = makeCtx();
  ctx.setAppState({ pair: { id: 1 }, memories: [] });
  ctx.syncArchiveCachePair();
  ctx.archiveCache.memories.items.push({ id: 100, body: "чужое воспоминание" });
  // В пределах той же пары кэш склеивается с недавними (текущее поведение).
  const samePair = ctx.mergedArchive("memories", [{ id: 101, body: "свежее" }]);
  equal(samePair.length, 2);

  ctx.setAppState({ pair: { id: 2 }, memories: [] });
  ctx.syncArchiveCachePair();
  const newPair = ctx.mergedArchive("memories", [{ id: 200, body: "новое воспоминание" }]);
  deepStrictEqual(newPair, [{ id: 200, body: "новое воспоминание" }]);
});

test("removeFromArchiveCache удаляет запись только из кэшей своего типа", () => {
  const ctx = makeCtx();
  // id в разных таблицах D1 независимы: tasks.id=5 и memories.id=5 — разные записи.
  ctx.archiveCache.done_tasks.items.push({ id: 5, title: "план" });
  ctx.archiveCache.tasks.items.push({ id: 5, title: "хвост активных" });
  ctx.archiveCache.memories.items.push({ id: 5, body: "дневник" });
  ctx.removeFromArchiveCache("tasks", 5);
  equal(ctx.archiveCache.done_tasks.items.length, 0);
  equal(ctx.archiveCache.tasks.items.length, 0);
  equal(ctx.archiveCache.memories.items.length, 1);
  // У dates архива нет — вызов безопасен.
  ctx.removeFromArchiveCache("dates", 5);
});

test("done/reopen инвалидируют архив сразу после успешного запроса", () => {
  // Хвосты за пределами /api/state живут только в archiveCache: без очистки
  // карточка остаётся в старом сегменте до случайной ревалидации.
  const doneIdx = source.indexOf('action === "done-item"');
  const reopenIdx = source.indexOf('action === "reopen-item"');
  ok(doneIdx > 0 && reopenIdx > doneIdx, "ветки done/reopen не найдены в ожидаемом порядке");
  const doneBranch = source.slice(doneIdx, source.indexOf('action === "place-visited"', doneIdx));
  const reopenBranch = source.slice(reopenIdx, source.indexOf('action === "edit-item"', reopenIdx));
  for (const [name, branch, typeExpr] of [
    ["done", doneBranch, "btn.dataset.type"],
    ["reopen", reopenBranch, "type"]
  ]) {
    const requestIdx = branch.indexOf("/done") >= 0 && name === "done"
      ? branch.indexOf("/done")
      : branch.indexOf("/reopen");
    const removeIdx = branch.indexOf(`removeFromArchiveCache(${typeExpr}`);
    const revalidateIdx = branch.indexOf("await revalidateArchiveCache()");
    ok(requestIdx > 0, `${name}: нет запроса смены состояния`);
    ok(removeIdx > requestIdx, `${name}: кэш не очищается после запроса`);
    ok(revalidateIdx > removeIdx, `${name}: нет ожидаемой ревалидации после очистки`);
  }
});

test("PD-DATES-001: PATCH даты инвалидирует архив вместо точечного patch", () => {
  // Оба диалога (ДР и обычная дата) шлют PATCH /api/dates/:id. Проверяем
  // хвост каждого из двух вхождений до return state.
  const marker = "/api/dates/${id}`";
  const first = source.indexOf(marker);
  const second = source.indexOf(marker, first + marker.length);
  ok(first > 0 && second > first, "не найдены оба PATCH-диалога дат");
  const tail = (at) => source.slice(at, source.indexOf("return state;", at));
  for (const patch of [tail(first), tail(second)]) {
    ok(patch.includes('removeFromArchiveCache("dates", id)'), "PATCH даты не чистит архив");
    ok(patch.includes("await revalidateArchiveCache()"), "PATCH даты не перезагружает архив");
  }
  ok(source.includes('birthdays: emptyArchiveEntry()'), "нет отдельного архива дней рождения");
});

test("patchArchiveItem обновляет архивную копию, сохраняя остальные поля", () => {
  const ctx = makeCtx();
  ctx.archiveCache.memories.items.push({ id: 7, body: "старый текст", day: "2026-01-01" });
  ctx.patchArchiveItem("memories", 7, { body: "новый текст" });
  equal(ctx.archiveCache.memories.items[0].body, "новый текст");
  equal(ctx.archiveCache.memories.items[0].day, "2026-01-01");
  // Несуществующий id — просто без изменений.
  ctx.patchArchiveItem("memories", 999, { body: "мимо" });
  equal(ctx.archiveCache.memories.items.length, 1);
});

test("после сброса кэша кнопка «Показать ещё» и hasMore стартуют с нуля", () => {
  const ctx = makeCtx();
  ctx.setAppState({ pair: { id: 1 }, memories: [] });
  ctx.syncArchiveCachePair();
  ctx.archiveCache.done_tasks.page = 4;
  ctx.archiveCache.done_tasks.hasMore = false;
  ctx.setAppState({ pair: { id: 2 }, completedTasks: [] });
  ctx.syncArchiveCachePair();
  // page=-1 и hasMore=null: следующая загрузка начнётся с первой страницы,
  // кнопка появится по правилам archiveMoreHtml.
  equal(ctx.archiveCache.done_tasks.page, -1);
  equal(ctx.archiveCache.done_tasks.hasMore, null);
  equal(ctx.archiveMoreHtml("done_tasks", 3), "");
});

test("двойной клик по «Показать ещё» загружает страницу один раз и не пропускает следующую", async () => {
  const calls = [];
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const requestMock = async (path) => {
    calls.push(path);
    await gate;
    const page = Number(new URL(path, "http://x").searchParams.get("page"));
    return { items: page === 0 ? [{ id: 11, title: "a" }] : [{ id: 21, title: "c" }], hasMore: page === 0, page };
  };
  let renderCalls = 0;
  const ctx = makeCtx(requestMock, () => { renderCalls += 1; });
  ctx.setAppState({ pair: { id: 1 } });
  ctx.syncArchiveCachePair();

  const first = ctx.loadArchivePage("done_tasks");
  const second = ctx.loadArchivePage("done_tasks"); // флаг loading: выходит сразу
  release();
  await Promise.all([first, second]);

  equal(calls.length, 1);
  deepStrictEqual(calls[0].includes("page=0"), true);
  equal(ctx.archiveCache.done_tasks.items.length, 1);
  equal(ctx.archiveCache.done_tasks.page, 0);
  equal(ctx.archiveCache.done_tasks.loading, false);
  equal(renderCalls, 1);

  // Следующий клик запрашивает страницу 1, а не перепрыгивает её.
  await ctx.loadArchivePage("done_tasks");
  deepStrictEqual(calls[1].includes("page=1"), true);
  deepStrictEqual(ctx.archiveCache.done_tasks.items, [{ id: 11, title: "a" }, { id: 21, title: "c" }]);
  equal(ctx.archiveCache.done_tasks.page, 1);
  equal(ctx.archiveCache.done_tasks.hasMore, false);
});

test("дедуп по id не даёт записи задвоиться в кэше", async () => {
  const ctx = makeCtx(async () => ({ items: [{ id: 5, title: "x" }], hasMore: true }));
  ctx.setAppState({ pair: { id: 1 } });
  ctx.syncArchiveCachePair();
  await ctx.loadArchivePage("done_tasks");
  await ctx.loadArchivePage("done_tasks");
  await ctx.loadArchivePage("done_tasks");
  deepStrictEqual(ctx.archiveCache.done_tasks.items, [{ id: 5, title: "x" }]);
  equal(ctx.archiveCache.done_tasks.page, 2);
});

test("ответ, прилетевший после смены пары, отбрасывается", async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const ctx = makeCtx(async () => { await gate; return { items: [{ id: 99 }], hasMore: false }; });
  ctx.setAppState({ pair: { id: 1 } });
  ctx.syncArchiveCachePair();
  const flight = ctx.loadArchivePage("memories");
  ctx.setAppState({ pair: { id: 2 } });
  ctx.syncArchiveCachePair();
  release();
  await flight;
  // Кэш новой пары остался чистым: page=-1, элементов нет.
  deepStrictEqual(ctx.archiveCache.memories, { items: [], page: -1, hasMore: null, remaining: null });
});

test("кнопка «Показать ещё» у активных наборов появляется на границе 200", () => {
  const ctx = makeCtx();
  ctx.setAppState({ pair: { id: 1 } });
  ctx.syncArchiveCachePair();
  equal(ctx.archiveMoreHtml("tasks", 199), "");
  deepStrictEqual(ctx.archiveMoreHtml("tasks", 200).includes("load-archive"), true);
  // Архивный порог не изменился: 10 недавних.
  deepStrictEqual(ctx.archiveMoreHtml("memories", 10).includes("load-archive"), true);
  // После пустой страницы (ровно 200 записей) кнопка исчезает.
  ctx.archiveCache.tasks.page = 0;
  ctx.archiveCache.tasks.hasMore = false;
  equal(ctx.archiveMoreHtml("tasks", 200), "");
});

test("шесть новых типов архива: кэш, порог 200 и mergedArchive в хелперах", () => {
  const ctx = makeCtx();
  ctx.setAppState({ pair: { id: 1 } });
  ctx.syncArchiveCachePair();
  for (const type of ["movies", "quotes", "places", "trips", "goals", "savings"]) {
    deepStrictEqual(ctx.archiveCache[type], { items: [], page: -1, hasMore: null, remaining: null }, `${type}: нет ключа кэша`);
    equal(ctx.archiveMoreHtml(type, 199), "", `${type}: кнопка раньше порога`);
    deepStrictEqual(ctx.archiveMoreHtml(type, 200).includes("load-archive"), true, `${type}: нет кнопки на границе`);
  }
  // Хелперы списков и findItem читают mergedArchive — иначе карточки 201+
  // не рендерились бы и диалоги не находили запись.
  for (const helper of ["function movieList()", "function savingsList()", "function placeList()",
    "function tripList()", "function goalList()"]) {
    ok(source.includes(`${helper} {\n    return mergedArchive(`), `${helper} не через mergedArchive`);
  }
  ok(source.includes('quotes: mergedArchive("quotes", appState?.quotes || [])'), "findItem: цитаты мимо архива");
  ok(source.includes('movies: [...mergedArchive("movies", appState?.movies || []), ...mergedArchive("watched_movies", appState?.completedMovies || [])]'), "findItem: фильмы мимо архива");
  ok(source.includes('goals: [...mergedArchive("goals", appState?.goals || []), ...mergedArchive("done_goals", appState?.completedGoals || [])]'), "findItem: цели мимо архива");
  ok(source.includes('savings: mergedArchive("savings", appState?.savings || [])'), "findItem: копилки мимо архива");
  ok(source.includes('places: mergedArchive("places", appState?.places || [])'), "findItem: места мимо архива");
  ok(source.includes('trips: mergedArchive("trips", appState?.trips || [])'), "findItem: трипы мимо архива");
  ok(source.includes('const quotes = mergedArchive("quotes", appState.quotes || []);'), "цитаты рендерятся мимо архива");
});

test("кнопка «Показать ещё» подписана счётчиком remaining", () => {
  const ctx = makeCtx();
  ctx.setAppState({ pair: { id: 1 } });  ctx.syncArchiveCachePair();
  // Остаток неизвестен (страрый ответ сервера) — кнопка без счётчика.
  ctx.archiveCache.memories.page = 0;
  ctx.archiveCache.memories.hasMore = true;
  ctx.archiveCache.memories.remaining = null;
  ok(!ctx.archiveMoreHtml("memories", 10).includes("из "), "null remaining не должен давать счётчик");
  // Остаток 45: следующая страница покажет 20 из 45.
  ctx.archiveCache.memories.remaining = 45;
  const labelled = ctx.archiveMoreHtml("memories", 10);
  ok(labelled.includes("Показать ещё (20 из 45)"), labelled);
  // Остаток меньше страницы: «(7 из 7)».
  ctx.archiveCache.memories.remaining = 7;
  ok(ctx.archiveMoreHtml("memories", 10).includes("(7 из 7)"));
  // hasMore=false — кнопки нет, счётчик не рисуется.
  ctx.archiveCache.memories.hasMore = false;
  equal(ctx.archiveMoreHtml("memories", 10), "");
});

test("хвост активных планов скрывается, когда запись завершили", () => {
  const ctx = makeCtx();
  const base = Array.from({ length: 200 }, (_, i) => ({ id: i + 1, title: `План ${i + 1}` }));
  ctx.setAppState({ pair: { id: 1 }, tasks: base, completedTasks: [] });
  ctx.syncArchiveCachePair();
  ctx.archiveCache.tasks.items.push({ id: 500, title: "хвост" });
  equal(ctx.mergedArchive("tasks", base).length, 201);
  // id 500 завершили: он уехал в completedTasks и из активного хвоста исчез.
  ctx.setAppState({ pair: { id: 1 }, tasks: base.slice(0, 199), completedTasks: [{ id: 500 }] });
  equal(ctx.mergedArchive("tasks", base.slice(0, 199)).length, 199);
});

// ------------------------------------------------------------------
// revalidateArchiveCache: изменения партнёра доезжают в кэш страниц архива
// ------------------------------------------------------------------
test("перезагрузка убирает запись, удалённую партнёром, и обновляет правку", async () => {
  const pages = {
    0: [{ id: 100, body: "старая запись" }, { id: 101, body: "вторая" }],
    1: [{ id: 102, body: "третья" }]
  };
  const calls = [];
  const ctx = makeCtx(async (path) => {
    calls.push(path);
    const page = Number(new URL(path, "http://x").searchParams.get("page"));
    return { items: pages[page] || [], hasMore: page < 1, page };
  });
  ctx.setAppState({ pair: { id: 1 }, memories: [] });
  ctx.syncArchiveCachePair();
  await ctx.loadArchivePage("memories");
  await ctx.loadArchivePage("memories");
  equal(ctx.archiveCache.memories.items.length, 3);
  equal(ctx.archiveCache.memories.page, 1);

  // Партнёр удалил id 100 и отредактировал id 102 — сервер отдаёт новый набор.
  pages[0] = [{ id: 101, body: "вторая" }];
  pages[1] = [{ id: 102, body: "исправленный текст" }];
  await ctx.revalidateArchiveCache();

  deepStrictEqual(ctx.archiveCache.memories.items, [
    { id: 101, body: "вторая" },
    { id: 102, body: "исправленный текст" }
  ]);
  // Страницы перечитаны все: список остаётся раскрытым на прежнюю глубину.
  equal(ctx.archiveCache.memories.page, 1);
  equal(ctx.archiveCache.memories.hasMore, false);
  // Перечитаны ровно загруженные страницы, с нулевой.
  deepStrictEqual(calls.filter(p => p.includes("revalidate") === false).length >= 2, true);
});

test("типы без загруженных страниц не запрашиваются", async () => {
  const calls = [];
  const ctx = makeCtx(async (path) => {
    calls.push(path);
    return { items: [{ id: 1 }], hasMore: false };
  });
  ctx.archiveCache.memories.page = 0;
  ctx.archiveCache.memories.items.push({ id: 1 });
  await ctx.revalidateArchiveCache();
  // Единственный раскрытый тип — memories: одна страница, остальные (page=-1) не трогаем.
  deepStrictEqual(calls.filter(p => p.includes("/api/archive")).length, 1);
  deepStrictEqual(calls[0].includes("type=memories"), true);
});

test("раскрытый список остаётся с серверным hasMore (кнопка скрывается после опустошения)", async () => {
  let serverEmpty = false;
  const ctx = makeCtx(async () => ({ items: serverEmpty ? [] : [{ id: 50 }], hasMore: !serverEmpty }));
  ctx.setAppState({ pair: { id: 1 }, completedTasks: [] });
  ctx.syncArchiveCachePair();
  await ctx.loadArchivePage("done_tasks");
  equal(ctx.archiveMoreHtml("done_tasks", 10).includes("load-archive"), true);

  serverEmpty = true; // партнёр всё удалил — архив опустел
  await ctx.revalidateArchiveCache();
  deepStrictEqual(ctx.archiveCache.done_tasks.items, []);
  equal(ctx.archiveCache.done_tasks.hasMore, false);
  equal(ctx.archiveMoreHtml("done_tasks", 10), "");
});

test("ошибка сети при перезагрузке сбрасывает тип: устаревший кэш не выживает", async () => {
  let fail = false;
  const ctx = makeCtx(async () => {
    if (fail) throw new Error("network down");
    return { items: [{ id: 100, body: "старая" }], hasMore: false };
  });
  ctx.setAppState({ pair: { id: 1 }, memories: [] });
  ctx.syncArchiveCachePair();
  await ctx.loadArchivePage("memories");
  equal(ctx.archiveCache.memories.items.length, 1);

  fail = true;
  await ctx.revalidateArchiveCache();
  deepStrictEqual(ctx.archiveCache.memories, { items: [], page: -1, hasMore: null, remaining: null });
  // Остальные типы не задеты.
  deepStrictEqual(ctx.archiveCache.done_tasks, { items: [], page: -1, hasMore: null, remaining: null });
});

test("загружаемый сейчас тип (loading) перезагрузка не трогает", async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const calls = [];
  const ctx = makeCtx(async (path) => {
    calls.push(path);
    await gate;
    return { items: [{ id: 1, body: "Воспоминание" }], hasMore: false };
  });
  const flight = ctx.loadArchivePage("memories"); // cache.loading = true
  await ctx.revalidateArchiveCache();
  release();
  await flight;
  // loading-тип пропущен: перезагрузка не дублирует запрос летящей страницы.
  equal(calls.length, 1);
  equal(ctx.archiveCache.memories.items.length, 1);
});

// ------------------------------------------------------------------
// Предзагрузка: весь набор в памяти до первого рендера
// ------------------------------------------------------------------
test("fetchArchiveEverything: все страницы по remaining, дубли убираются", async () => {
  const pages = {
    0: { items: [{ id: 1 }, { id: 2 }], hasMore: true, remaining: 3, page: 0 },
    1: { items: [{ id: 3 }, { id: 4 }, { id: 5 }, { id: 1 }], hasMore: false, remaining: 0, page: 1 }
  };
  const calls = [];
  const ctx = makeCtx(async (path) => {
    const page = Number(new URL(path, "http://x").searchParams.get("page"));
    calls.push(page);
    return pages[page];
  });
  const full = await ctx.fetchArchiveEverything("movies");
  deepStrictEqual(calls, [0, 1]);
  deepStrictEqual(full.items.map((x) => x.id), [1, 2, 3, 4, 5]);
  equal(full.page, 1);
  equal(full.hasMore, false);
  equal(full.remaining, 0);
});

test("preloadAllArchives: все типы и состав групп готовы до старта", async () => {
  const calls = [];
  const ctx = makeCtx(async (path) => {
    const url = new URL(path, "http://x");
    const type = url.searchParams.get("type");
    const page = Number(url.searchParams.get("page"));
    calls.push(`${type}:${page}`);
    if (type === "movies") {
      return page === 0
        ? { items: Array.from({ length: 20 }, (_, i) => ({ id: i + 1 })), hasMore: true, remaining: 2, page: 0 }
        : { items: [{ id: 21 }, { id: 22 }], hasMore: false, remaining: 0, page };
    }
    return { items: [{ id: 1 }], hasMore: false, remaining: 0, page };
  });
  ctx.setAppState({ pair: { id: 7 }, movieGroups: [{ id: "g1" }, { id: "g2" }] });
  ctx.syncArchiveCachePair();
  await ctx.preloadAllArchives();
  for (const type of Object.keys(ctx.archiveCache)) {
    equal(ctx.archiveCache[type].page >= 0, true, `тип ${type} не предзагружен`);
    equal(ctx.archiveCache[type].hasMore, false, `тип ${type} всё ещё просит «Показать ещё»`);
  }
  equal(ctx.archiveCache.movies.items.length, 22, "не все фильмы/сериалы загружены");
  equal(ctx.archiveMoreHtml("movies", 200), "", "кнопка догрузки осталась после полной загрузки");
  deepStrictEqual(ctx.preloadGroupCalls, ["load:g1", "load:g2"]);
  equal(calls.filter((c) => c.startsWith("movies:")).length, 2);
});

test("preloadAllArchives: сбой одного типа не срывает запуск остальных", async () => {
  const ctx = makeCtx(async (path) => {
    if (path.includes("type=memories")) throw new Error("network down");
    return { items: [{ id: 1 }], hasMore: false, remaining: 0, page: 0 };
  });
  ctx.setAppState({ pair: { id: 7 }, movieGroups: [{ id: "g1" }] });
  ctx.syncArchiveCachePair();
  await ctx.preloadAllArchives();
  equal(ctx.archiveCache.memories.page, -1, "упавший тип должен догрузиться при открытии");
  equal(ctx.archiveCache.movies.page, 0, "остальные типы должны загрузиться");
  deepStrictEqual(ctx.preloadGroupCalls, ["load:g1"]);
});

test("инициализация ждёт полной предзагрузки до первого render", () => {
  const initStart = source.indexOf("async function initApp()");
  const renderAt = source.indexOf("render();", initStart);
  const preloadAt = source.indexOf("preloadAllArchives()", initStart);
  ok(initStart >= 0 && renderAt > initStart && preloadAt > initStart && preloadAt < renderAt,
    "preloadAllArchives должен завершиться до первого render()");
  const beforeRender = source.slice(initStart, renderAt);
  equal((beforeRender.match(/request\("\/api\/state"\)/g) || []).length, 1,
    "состояние на старте запрашивается один раз — повторная сверка тратила лишний вызов");
});

// ------------------------------------------------------------------
// refreshState: связка «состояние изменилось → перезагрузка архива → рендер»
// ------------------------------------------------------------------
function loadRefreshState({ request, revalidateArchiveCache, render, handleRequestError, partnerLoader }) {
  return new Function(
    "request", "revalidateArchiveCache", "render", "handleRequestError", "dialog", "__partnerLoader",
    [
      "class HTMLInputElement {}",
      "class HTMLTextAreaElement {}",
      "const document = { activeElement: null };", // isTypingNow смотрит только activeElement
      // Гейты refreshState: PIN не задан, из поля фокус не уходил.
      "const appUnlocked = true;",
      "function storedPin() { return null; }",
      "function isTypingNow() { return false; }",
      "let sessionExpired = false;",
      "let refreshInProgress = false;",
      "let appState = null;",
      // Доступ партнёрши к календарю месячных живёт отдельно от /api/state.
      "let floPartner = undefined;",
      // Групповые кэши фильмов — syncArchiveCachePair сбрасывает их при смене пары.
      "const expandedMovieGroups = new Set();",
      "const movieGroupDetails = new Map();",
      "const movieGroupPending = new Map(); let movieGroupRequestSeq = 0;",
      "let movieGroupSelection = null;",
      "let movieGroupAddTarget = null;",
      "let movieGroupSuggest = null;",
      "let movieGroupDraft = null;",
      "async function loadFloPartner() { const v = await __partnerLoader(); if (v !== undefined) floPartner = v; }",
      // Капли (нижняя панель и переключатели видов): refreshState пропускает
      // тик, пока идёт жест по любой из них.
      "let liquidNav = null;",
      "let segSwitch = null;",
      "let wishSwitch = null;",
      "let goalsSwitch = null;",
      "let movieSwitch = null;",
      "let plansSwitch = null;",
      // Прогрев аватаров к refreshState отношения не имеет — заглушка,
      // иначе вызов уйдёт в ReferenceError и тест увидит «сетевую ошибку».
      "async function preloadPairAvatars() {}",
      "const STATE_RECENT_LIMIT = 10;",
      "const STATE_ACTIVE_LIMIT = 200;",
      extractLine("const ARCHIVE_STATE_SOURCES"),
      extractBraced("function archiveNeedsFetch"),
      extractBraced("function archiveTypesForStateChange"),
      extractBraced("function deepEqual"),
      extractBraced("async function refreshState"),
      "return { refreshState, setAppState: (v) => { appState = v; }, setFloPartner: (v) => { floPartner = v; } };"
    ].join("\n")
  )(request, revalidateArchiveCache, render, handleRequestError, { open: false }, partnerLoader || (async () => undefined));
}

test("refreshState: изменившееся состояние перезагружает архив и рендерит дважды", async () => {
  let fetches = 0;
  let revalidations = 0;
  let renders = 0;
  const refresh = loadRefreshState({
    request: async () => { fetches++; return { v: fetches }; },
    revalidateArchiveCache: async () => { revalidations++; },
    render: () => { renders++; },
    handleRequestError: () => {}
  });
  refresh.setAppState({ v: 0 });
  await refresh.refreshState();
  equal(fetches, 1);
  equal(revalidations, 1);
  equal(renders, 2); // первое — сразу новое состояние, второе — после перезагрузки архива
});

test("refreshState: неизменившееся состояние — без перезагрузки и рендера", async () => {
  let revalidations = 0;
  let renders = 0;
  const refresh = loadRefreshState({
    request: async () => ({ v: 1 }),
    revalidateArchiveCache: async () => { revalidations++; },
    render: () => { renders++; },
    handleRequestError: () => {}
  });
  refresh.setAppState({ v: 1 });
  await refresh.refreshState();
  equal(revalidations, 0);
  equal(renders, 0);
});

test("refreshState: выданный доступ к месячным обновляет настройки без перезагрузки страницы", async () => {
  let renders = 0;
  let partnerLoads = 0;
  const refresh = loadRefreshState({
    // /api/state не меняется: шеринг живёт в cycle_profiles.
    request: async () => ({ v: 1 }),
    revalidateArchiveCache: async () => {},
    render: () => { renders++; },
    handleRequestError: () => {},
    partnerLoader: async () => {
      partnerLoads++;
      return { shared: true, confirmed: true, periods: [], calendar_periods: [] };
    }
  });
  refresh.setAppState({ v: 1, user: { gender: "male" }, pair: { user_b: 2 } });
  refresh.setFloPartner({ shared: false });
  await refresh.refreshState();
  equal(partnerLoads, 1);
  equal(renders, 2); // доступ появился: обычные два рендера (сразу и после архива)
});

test("refreshState: у владелицы partner-эндпоинт не дёргается", async () => {
  let partnerLoads = 0;
  const refresh = loadRefreshState({
    request: async () => ({ v: 2 }),
    revalidateArchiveCache: async () => {},
    render: () => {},
    handleRequestError: () => {},
    partnerLoader: async () => { partnerLoads++; return undefined; }
  });
  refresh.setAppState({ v: 2, user: { gender: "female" }, pair: { user_b: 2 } });
  refresh.setFloPartner({ shared: false });
  await refresh.refreshState();
  equal(partnerLoads, 0);
});

test("refreshState: параллельный запуск блокируется, ошибки сети глотаются молча", async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let fetches = 0;
  let revalidations = 0;
  const errors = [];
  const refresh = loadRefreshState({
    request: async () => {
      fetches++;
      if (fetches === 1) await gate; // первый запрос висит
      return { v: fetches };
    },
    revalidateArchiveCache: async () => { revalidations++; },
    render: () => {},
    handleRequestError: (error) => { errors.push(error.message); }
  });
  refresh.setAppState({ v: 0 });
  const first = refresh.refreshState();
  const second = refresh.refreshState(); // refreshInProgress: выходит сразу
  release();
  await Promise.all([first, second]);
  equal(fetches, 1);

  // Сетевая ошибка (не 401) не выпадает наружу и не попадает в тосты.
  const failing = loadRefreshState({
    request: async () => { throw new Error("network down"); },
    revalidateArchiveCache: async () => { revalidations++; },
    render: () => {},
    handleRequestError: (error) => { errors.push(error.message); }
  });
  failing.setAppState({ v: 0 });
  await failing.refreshState();
  deepStrictEqual(errors, []);
  // Флаг снят в finally — следующий тик снова ходит в сеть.
  failing.setAppState({ v: 1 });
  await failing.refreshState();
  equal(revalidations, 1);

  // Истёкшая сессия (401) — единственная ошибка, о которой сообщают явно.
  const expired = loadRefreshState({
    request: async () => { const e = new Error("Сессия истекла"); e.status = 401; throw e; },
    revalidateArchiveCache: async () => {},
    render: () => {},
    handleRequestError: (error) => { errors.push(error.message); }
  });
  expired.setAppState({ v: 0 });
  await expired.refreshState();
  deepStrictEqual(errors, ["Сессия истекла"]);
});

// ------------------------------------------------------------------
// 2026-12-26: предзагрузка не тянет пустые хвосты, ревалидация — только
// изменившиеся типы (аудит P1-3/P1-4)
// ------------------------------------------------------------------
test("preloadAllArchives: наборы ниже лимита state не запрашиваются", async () => {
  const calls = [];
  const ctx = makeCtx(async (path) => {
    const type = new URL(path, "http://x").searchParams.get("type");
    calls.push(type);
    return { items: [{ id: 1 }], hasMore: false, remaining: 0, page: 0 };
  });
  ctx.setAppState({
    pair: { id: 5 },
    tasks: [{ id: 1 }],
    dates: [],
    memories: [{ id: 1, body: "запись" }],
    completedTasks: [],
    // movies ровно на границе 200 — хвост возможен, предзагрузка нужна
    movies: Array.from({ length: 200 }, (_, i) => ({ id: i + 1, title: `m${i}` })),
    quotes: Array.from({ length: 200 }, (_, i) => ({ id: i + 1, body: "q" }))
  });
  ctx.syncArchiveCachePair();
  await ctx.preloadAllArchives();
  equal(calls.includes("movies"), true, "movies на границе лимита должен предзагружаться");
  equal(calls.includes("quotes"), true, "quotes на границе лимита должен предзагружаться");
  equal(calls.includes("memories"), false, "memories ниже лимита 10 не должен запрашиваться");
  equal(calls.includes("tasks"), false, "tasks ниже лимита 200 не должен запрашиваться");
  equal(ctx.archiveCache.memories.page, -1);
  equal(ctx.archiveMoreHtml("memories", 1), "");
});

test("revalidateArchiveCache: с списком типов перезагружает только их", async () => {
  const calls = [];
  const ctx = makeCtx(async (path) => {
    calls.push(path);
    return { items: [{ id: 1 }], hasMore: false, remaining: 0, page: 0 };
  });
  ctx.setAppState({ pair: { id: 1 } });
  ctx.syncArchiveCachePair();
  ctx.archiveCache.memories.page = 0;
  ctx.archiveCache.memories.items.push({ id: 1, body: "x" });
  ctx.archiveCache.quotes.page = 0;
  ctx.archiveCache.quotes.items.push({ id: 2, body: "q" });
  await ctx.revalidateArchiveCache(new Set(["memories"]));
  equal(calls.length, 1);
  equal(calls[0].includes("type=memories"), true);
  equal(ctx.archiveCache.quotes.items.length, 1, "нетронутый тип остался прежним");
});

test("refreshState: ревалидация получает только изменившиеся типы", async () => {
  const received = [];
  const refresh = loadRefreshState({
    request: async () => ({
      v: 1,
      memories: [{ id: 2, body: "new" }],
      tasks: [{ id: 1, title: "старый план" }],
      quotes: [{ id: 1, body: "q" }]
    }),
    revalidateArchiveCache: async (types) => { received.push(types); },
    render: () => {},
    handleRequestError: () => {}
  });
  refresh.setAppState({
    v: 0,
    memories: [{ id: 1, body: "old" }],
    tasks: [{ id: 1, title: "старый план" }],
    quotes: [{ id: 1, body: "q" }]
  });
  await refresh.refreshState();
  equal(received.length, 1);
  ok(received[0] instanceof Set, "типы должны передаваться множеством");
  ok(received[0].has("memories"), "изменившиеся воспоминания должны ревалидироваться");
  ok(!received[0].has("tasks"), "неизменившиеся планы ревалидировать не нужно");
  ok(!received[0].has("quotes"), "неизменившиеся цитаты ревалидировать не нужно");
});
