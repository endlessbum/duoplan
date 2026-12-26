// Telegram Serverless static headers (tgcloud.jsonc) and Mini App asset versions.
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { createHash } from "node:crypto";
import { ok, equal } from "node:assert/strict";
import { test } from "node:test";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");

function stripJsonc(text) {
  let out = "";
  let inString = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      out += ch;
      if (ch === "\\") { out += text[++i] ?? ""; continue; }
      if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') { inString = true; out += ch; continue; }
    if (ch === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i += 1;
      out += "\n";
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      const stop = end === -1 ? text.length : end + 2;
      out += text.slice(i, stop).replace(/[^\n]/g, " ");
      i = stop - 1;
      continue;
    }
    out += ch;
  }
  return out.replace(/,(\s*[}\]])/g, "$1");
}

const config = JSON.parse(stripJsonc(readFileSync(join(root, "tgcloud.jsonc"), "utf8")));
const rules = config.static?.headers || [];

function headerFor(path, name) {
  let value;
  for (const rule of rules) {
    const match = rule.path === "/*" || rule.path === path || (rule.path.endsWith("/*") && path.startsWith(rule.path.slice(0, -1)));
    if (!match) continue;
    const entry = Object.entries(rule.set || {}).find(([key]) => key.toLowerCase() === name.toLowerCase());
    if (entry) value = entry[1];
  }
  return value;
}

test("_headers из Cloudflare удалён, правила живут в tgcloud.jsonc", () => {
  ok(!existsSync(join(root, "public", "_headers")), "public/_headers должен быть удалён после переноса");
  ok(rules.length > 0, "в tgcloud.jsonc нет static.headers");
  ok(config.static.source === "dist", "статика должна собираться в dist с hashed-ассетами");
});

test("глобальные защитные заголовки заданы и не ломают Telegram WebView", () => {
  const csp = headerFor("/index.html", "Content-Security-Policy") || "";
  ok(csp.includes("default-src 'self'"));
  ok(csp.includes("https://telegram.org"), "CSP должен разрешать telegram-web-app.js");
  ok(!/frame-ancestors/i.test(csp), "frame-ancestors не должен ограничивать Telegram iframe");
  ok(!rules.some((rule) => Object.keys(rule.set || {}).some((key) => key.toLowerCase() === "x-frame-options")), "X-Frame-Options запрещён для Mini App");
  ok(!rules.some((rule) => Object.keys(rule.set || {}).some((key) => key.toLowerCase() === "x-content-type-options")), "X-Content-Type-Options управляется платформой и не задаётся в static.headers");
  equal(headerFor("/app", "Referrer-Policy"), "no-referrer");
  ok((headerFor("/app", "Permissions-Policy") || "").includes("camera=()"));
});

test("A-5: устаревший setup-экран не входит в public и dist", () => {
  for (const file of ["setup.html", "setup.js", "setup.css"]) {
    equal(existsSync(join(root, "public", file)), false, `public/${file} всё ещё публикуется`);
    equal(existsSync(join(root, "dist", file)), false, `dist/${file} всё ещё в сборке`);
  }
});

test("HTML, /app и неверсионированные файлы не кэшируются, версионированные ассеты — кэшируются", () => {
  for (const path of ["/", "/index.html", "/app", "/app.html", "/demo.js"]) {
    equal(headerFor(path, "Cache-Control"), "no-cache", path);
  }
  for (const asset of ["/assets/app.0123456789ab.js", "/assets/app.0123456789ab.css", "/assets/nav.0123456789ab.js", "/assets/zoom-guard.0123456789ab.js"]) {
    equal(headerFor(asset, "Cache-Control"), "public, max-age=31536000, immutable", asset);
  }
  equal(headerFor("/app.js", "Cache-Control"), "no-cache", "фиксированные имена не получают immutable");
  equal(headerFor("/favicon.svg", "Cache-Control"), "public, max-age=86400");
});

test("CSP не расширяет script-src и default-src для blob:", () => {
  const csp = headerFor("/app", "Content-Security-Policy");
  ok(!/default-src[^;]*blob:/i.test(csp), "blob: не нужен в default-src");
  ok(!/script-src[^;]*blob:/i.test(csp), "blob: не нужен в script-src");
});

test("все локальные JS/CSS Mini App версионированы и совпадают с APP_VERSION", () => {
  const appHtml = readFileSync(join(root, "public", "app.html"), "utf8");
  const workerSource = readFileSync(join(root, "tgcloud/lib/worker.js"), "utf8");
  const version = workerSource.match(/const APP_VERSION = "([^"]+)";/)?.[1];
  ok(version, "APP_VERSION в worker.js не найден");
  for (const asset of ["app.js", "app.css", "zoom-guard.js"]) {
    const ext = asset.split(".").pop();
    const attr = ext === "css" ? "href" : "src";
    const re = new RegExp(`${attr}="/${asset.replace(".", "\\.")}\\?v=${version.replace(/\./g, "\\.")}"`);
    ok(re.test(appHtml), `${asset} должен иметь ?v=${version}`);
  }
});

test("изменение содержимого ассета без изменения версии обнаруживается", () => {
  const manifestPath = join(here, "asset-hashes.json");
  const assets = ["app.js", "app.css", "nav.js", "zoom-guard.js"];
  let manifest = {};
  try {
    manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  } catch {
    manifest = {};
  }
  for (const asset of assets) {
    const buf = readFileSync(join(root, "public", asset));
    const hash = createHash("sha256").update(buf).digest("hex");
    if (manifest[asset]) {
      equal(hash, manifest[asset], `${asset}: содержимое изменилось, но версия/хеш не обновлены`);
    } else {
      manifest[asset] = hash;
    }
  }
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n");
});

test("лендинг index.html использует актуальную версию ассетов (CACHE-01)", () => {
  const indexHtml = readFileSync(join(root, "public", "index.html"), "utf8");
  const workerSource = readFileSync(join(root, "tgcloud/lib/worker.js"), "utf8");
  const version = workerSource.match(/const APP_VERSION = "([^"]+)";/)?.[1];
  ok(version, "APP_VERSION в worker.js не найден");
  const refs = [...indexHtml.matchAll(/[?&]v=([0-9]{4}\.[0-9]{2}\.[0-9]{2}\.[0-9]+)/g)];
  ok(refs.length > 0, "в index.html нет версионированных ссылок");
  for (const ref of refs) {
    equal(ref[1], version, "index.html: ?v=" + ref[1] + " устарел, актуально " + version);
  }
});
