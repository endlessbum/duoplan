// Ссылка желания: серверная валидация (http/https) и отрисовка кнопки «Ссылка».
//
// wishUrl извлекается из worker.js как есть; HttpError подменяется, D1 не нужен.
//
// Запуск: node --test tests/test_wish_url.test.mjs
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { equal, ok, throws } from "node:assert/strict";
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

const HttpError = new Function(`${extractBraced("class HttpError")}\nreturn HttpError;`)();
const loadWishUrl = new Function("HttpError", "clean", `${extractBraced("function decodeQueryComponent")}
${extractBraced("function parseUrlString")}
${extractBraced("function wishUrl")}
return { wishUrl, parseUrlString };`);
const { wishUrl, parseUrlString } = loadWishUrl(HttpError, value => String(value ?? "").trim());

test("пустая ссылка у желания допустима и означает «без ссылки»", () => {
  equal(wishUrl(""), "");
  equal(wishUrl(null), "");
});

test("валидный http/https адрес проходит и сохраняется как есть", () => {
  equal(wishUrl("https://example.com/gifts"), "https://example.com/gifts");
  equal(wishUrl("http://example.com/gifts"), "http://example.com/gifts");
});

test("не-http(s) схемы отклоняются: javascript: и прочие опасные варианты", () => {
  throws(() => wishUrl("javascript:alert(1)"), (error) => error instanceof HttpError);
  throws(() => wishUrl("data:text/html,<script>"), (error) => error instanceof HttpError);
  throws(() => wishUrl("example.com/not-a-url"), (error) => error instanceof HttpError);
});

test("слишком длинная ссылка отклоняется", () => {
  throws(() => wishUrl("https://example.com/" + "a".repeat(2100)), (error) => error instanceof HttpError);
});

test("A-3: некорректный percent-encoding даёт 400 INVALID_URL, а не URIError/500", () => {
  for (const url of [
    "https://example.com/?a=%ZZ",
    "https://example.com/?%ZZ=1",
    "https://example.com/?a=%E0%A4%A",
    "https://example.com/?a=%",
    "https://example.com/?a=1&b=%2"
  ]) {
    equal(parseUrlString(url), null, `парсер должен мягко отклонять ${url}`);
    throws(() => wishUrl(url), (error) =>
      error instanceof HttpError && error.status === 400 && error.code === "INVALID_URL", url);
  }
});

test("A-3: корректный percent-encoding, unicode, '+' и повторяющиеся параметры сохраняются", () => {
  const parsed = parseUrlString("https://example.com/path?q=a%20b&x=1&x=2&u=%D0%BF%D1%80%D0%B8%D0%B2%D0%B5%D1%82");
  ok(parsed);
  equal(parsed.searchParams.get("q"), "a b");
  equal(parsed.searchParams.get("u"), "привет");
  // Существующий контракт: параметры хранятся в Map, повтор перезаписывает значение.
  equal(parsed.searchParams.get("x"), "2");
  // decodeURIComponent не превращает '+' в пробел — значение сохраняется как есть.
  equal(parseUrlString("https://example.com/?q=a+b").searchParams.get("q"), "a+b");
  equal(wishUrl("https://example.com/?q=a%20b&u=%D0%BF%D1%80%D0%B8%D0%B2%D0%B5%D1%82"),
    "https://example.com/?q=a%20b&u=%D0%BF%D1%80%D0%B8%D0%B2%D0%B5%D1%82");
});
