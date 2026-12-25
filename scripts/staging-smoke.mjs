#!/usr/bin/env node
// Staging HTTP smoke test: verifies actual response headers on a test domain.
// Usage: node scripts/staging-smoke.mjs https://staging.example.tgcloud.ai
// or set STAGING_BASE_URL. Never point this at production without permission.
const base = (process.argv[2] || process.env.STAGING_BASE_URL || "").replace(/\/+$/, "");
if (!base) {
  console.error("Usage: STAGING_BASE_URL=https://staging.example.tgcloud.ai node scripts/staging-smoke.mjs");
  process.exit(2);
}

const failures = [];
function fail(message) { failures.push(message); }
function must(condition, message) { if (!condition) fail(message); }

async function request(path) {
  const response = await fetch(`${base}${path}`, { redirect: "follow" });
  const headers = response.headers;
  return { response, headers, text: await response.text() };
}

async function checkPage(path) {
  const { response, headers, text } = await request(path);
  if (!response.ok) fail(`${path}: HTTP ${response.status}`);
  const csp = headers.get("content-security-policy") || "";
  must(csp.includes("default-src"), `${path}: нет Content-Security-Policy`);
  must(csp.includes("https://telegram.org"), `${path}: CSP не разрешает telegram.org`);
  must(!/frame-ancestors/i.test(csp), `${path}: frame-ancestors может сломать Telegram WebView`);
  must(!headers.get("x-frame-options"), `${path}: X-Frame-Options не должен задаваться`);
  must(headers.get("x-content-type-options") === "nosniff", `${path}: X-Content-Type-Options != nosniff`);
  must(Boolean(headers.get("referrer-policy")), `${path}: нет Referrer-Policy`);
  must(Boolean(headers.get("permissions-policy")), `${path}: нет Permissions-Policy`);
  const cache = headers.get("cache-control") || "";
  must(cache.includes("no-cache") || cache.includes("no-store"), `${path}: HTML закэширован (${cache})`);
  return text;
}

const appHtml = await checkPage("/app");
await checkPage("/app/");
await checkPage("/");
const assets = [...new Set([...appHtml.matchAll(/\/assets\/[A-Za-z0-9._-]+/g)].map((m) => m[0]))];
must(assets.length >= 3, "в /app не найдены hashed-ассеты /assets/*");
for (const asset of assets) {
  const { response, headers } = await request(asset);
  if (!response.ok) fail(`${asset}: HTTP ${response.status}`);
  const cache = headers.get("cache-control") || "";
  must(cache.includes("immutable") && cache.includes("max-age=31536000"), `${asset}: Cache-Control без immutable (${cache})`);
  const csp = headers.get("content-security-policy") || "";
  must(csp.includes("default-src"), `${asset}: нет CSP`);
  must(headers.get("x-content-type-options") === "nosniff", `${asset}: X-Content-Type-Options != nosniff`);
}

if (failures.length) {
  console.error("STAGING SMOKE FAILED");
  for (const message of failures) console.error(`- ${message}`);
  process.exit(1);
}
console.log("STAGING SMOKE OK", JSON.stringify({ base, pages: ["/", "/app", "/app/"], assets }));
