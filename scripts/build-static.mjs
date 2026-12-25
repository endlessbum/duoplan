#!/usr/bin/env node
// Build the Telegram Serverless static bundle with content-hashed Mini App assets.
// Usage: node scripts/build-static.mjs [sourceDir] [outDir]
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

const root = process.cwd();
const sourceDir = path.resolve(root, process.argv[2] || "public");
const outDir = path.resolve(root, process.argv[3] || "dist");
const ASSET_FILES = ["app.js", "app.css", "nav.js", "zoom-guard.js"];

if (!fs.existsSync(sourceDir) || !fs.statSync(sourceDir).isDirectory()) {
  console.error(`Static source folder not found: ${sourceDir}`);
  process.exit(1);
}

fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(outDir, { recursive: true });

function walk(dir, rel = "") {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const childRel = rel ? path.join(rel, entry.name) : entry.name;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full, childRel));
    else if (entry.isFile()) out.push(childRel);
  }
  return out;
}

const hashed = new Map();
for (const name of ASSET_FILES) {
  const full = path.join(sourceDir, name);
  if (!fs.existsSync(full)) {
    console.error(`Required static asset not found: ${name}`);
    process.exit(1);
  }
  const bytes = fs.readFileSync(full);
  const hash = crypto.createHash("sha256").update(bytes).digest("hex").slice(0, 12);
  const ext = path.extname(name);
  const base = name.slice(0, -ext.length);
  const targetName = `${base}.${hash}${ext}`;
  fs.mkdirSync(path.join(outDir, "assets"), { recursive: true });
  fs.writeFileSync(path.join(outDir, "assets", targetName), bytes);
  hashed.set(name, `/assets/${targetName}`);
}

function rewriteHtml(html) {
  let out = html;
  for (const [name, target] of hashed) {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(`(["'])(/?)${escaped}(?:\\?[^"']*)?\\1`, "g");
    out = out.replace(re, (_match, quote) => `${quote}${target}${quote}`);
  }
  return out;
}

for (const rel of walk(sourceDir)) {
  const posix = rel.split(path.sep).join("/");
  if (posix === "_headers" || ASSET_FILES.includes(posix)) continue;
  const source = path.join(sourceDir, rel);
  const target = path.join(outDir, rel);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  if (rel.endsWith(".html")) {
    fs.writeFileSync(target, rewriteHtml(fs.readFileSync(source, "utf8")), "utf8");
  } else {
    fs.copyFileSync(source, target);
  }
}

console.log("STATIC BUILT", JSON.stringify({ source: sourceDir, out: outDir, assets: Object.fromEntries(hashed) }));
