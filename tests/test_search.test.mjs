import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { equal, ok } from "node:assert/strict";
import { test } from "node:test";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const worker = readFileSync(join(root, "tgcloud/lib/worker.js"), "utf8");
const app = readFileSync(join(root, "public/app.js"), "utf8");
const html = readFileSync(join(root, "public/app.html"), "utf8");

test("серверный поиск: маршрут, rate limit, SQL-фильтры и allowlist", () => {
  ok(worker.includes('url.pathname === "/api/search"'));
  ok(worker.includes('rateLimit(env, `search:${user.tg_id}`, 60, 60)'));
  ok(worker.includes("WHERE ${where.join(\" AND \")}"));
  ok(worker.includes("EXISTS (SELECT 1 FROM memory_tags mt"));
  ok(worker.includes("SEARCH_ATTACHMENT_EXTENSIONS"));
  ok(worker.includes("INVALID_EXTENSION_FILTER"));
  ok(worker.includes("INVALID_KIND_FILTER"));
  ok(worker.includes("searchDateValid"));
  ok(worker.includes("INVALID_SEARCH_RANGE"));
  ok(worker.includes("next_cursor"));
  ok(worker.includes("return (result.results || []).map((row) => ({ id: Number(row.id), label: String(row.label) }))"));
  ok(app.includes("search-attachments"));
  ok(worker.includes('COLLATE NOCASE ASC, m.id ASC'));
});

test("подсветка поиска: escRegExp корректен", () => {
  const line = app.split("\n").find((value) => value.includes("function escRegExp("));
  ok(line, "escRegExp найден");
  const fn = new Function("value", line.slice(line.indexOf("{") + 1, line.lastIndexOf("}")));
  equal(fn("a+b"), "a" + String.fromCharCode(92) + "+b");
  equal(fn("a.b[c]"), "a" + String.fromCharCode(92) + ".b" + String.fromCharCode(92) + "[c" + String.fromCharCode(92) + "]");
});

test("UI поиска: кнопка в верхней панели и отдельное состояние", () => {
  ok(html.includes('id="search-button"'));
  ok(html.includes('aria-label="Поиск по дневнику"'));
  ok(app.includes("const searchState ="));
  ok(app.includes("function renderSearchPanel()"));
  ok(app.includes("function runSearch("));
  ok(app.includes("scheduleSearch"));
  ok(app.includes('data-action="search-more"'));
  ok(app.includes('diaryView === "memories"'));
});
