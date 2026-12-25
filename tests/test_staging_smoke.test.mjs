// Verifies the staging HTTP smoke tool against a local mock server.
import { test } from "node:test";
import { equal, ok } from "node:assert/strict";
import { createServer } from "node:http";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const execFileAsync = promisify(execFile);
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const script = join(root, "scripts", "staging-smoke.mjs");
const CSP = "default-src 'self'; script-src 'self' https://telegram.org; style-src 'self' 'unsafe-inline'";

function handler(req, res) {
  const headers = {
    "Content-Security-Policy": CSP,
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Permissions-Policy": "geolocation=(), camera=(), microphone=()",
    "Cache-Control": req.url.startsWith("/assets/")
      ? "public, max-age=31536000, immutable"
      : "no-cache",
  };
  if (req.url === "/app" || req.url === "/app/" || req.url === "/") {
    res.writeHead(200, { ...headers, "Content-Type": "text/html" });
    res.end('<!doctype html><script src="/assets/app.0123456789ab.js"></script><link rel="stylesheet" href="/assets/app.0123456789ab.css"><script src="/assets/zoom-guard.0123456789ab.js"></script>');
  } else {
    res.writeHead(200, { ...headers, "Content-Type": "application/javascript" });
    res.end("/* asset */");
  }
}

test("staging smoke: local mock domain passes all header and asset checks", async () => {
  const server = createServer(handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  try {
    const { stdout } = await execFileAsync("node", [script, `http://127.0.0.1:${port}`]);
    ok(stdout.includes("STAGING SMOKE OK"));
    ok(stdout.includes("/assets/app.0123456789ab.js"));
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("staging smoke requires an explicit staging base URL", async () => {
  await new Promise((resolve, reject) => {
    execFile("node", [script], { env: { ...process.env, STAGING_BASE_URL: "" } }, (error, stdout, stderr) => {
      try {
        ok(error && error.code === 2, "без URL должен быть exit 2");
        ok(stderr.includes("STAGING_BASE_URL"));
        resolve();
      } catch (assertionError) {
        reject(assertionError);
      }
    });
  });
});
