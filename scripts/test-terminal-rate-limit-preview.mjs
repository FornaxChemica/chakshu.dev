#!/usr/bin/env node
/**
 * Exercises POST /api/terminal through a local OpenNext/Wrangler Worker preview.
 * Production limit constants stay unchanged; this script only asserts HTTP behavior.
 */
import { spawn } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import {
  copyFileSync,
  existsSync,
  readFileSync,
  writeFileSync,
  unlinkSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PREVIEW_PORT = Number(process.env.TERMINAL_PREVIEW_PORT || 8799);
const COMPANION_PORT = Number(process.env.TERMINAL_COMPANION_PORT || 8800);
const BASE = `http://127.0.0.1:${PREVIEW_PORT}`;
const DEV_VARS = path.join(root, ".dev.vars");
const DEV_VARS_BACKUP = path.join(root, ".dev.vars.preview-backup");
const HASH_KEY =
  process.env.TERMINAL_RATE_LIMIT_HASH_KEY ||
  "preview-test-hash-key-not-for-production";

function run(command, args, opts = {}) {
  return spawn(command, args, {
    cwd: root,
    stdio: opts.silent ? "pipe" : "inherit",
    env: { ...process.env, ...opts.env },
    shell: process.platform === "win32",
  });
}

function upsertDevVars() {
  let previous = "";
  if (existsSync(DEV_VARS)) {
    previous = readFileSync(DEV_VARS, "utf8");
    copyFileSync(DEV_VARS, DEV_VARS_BACKUP);
  }
  const lines = previous
    .split(/\r?\n/)
    .filter(
      (line) =>
        line &&
        !line.startsWith("TERMINAL_RATE_LIMIT_") &&
        !line.startsWith("USE_D1_HIKES=")
    );
  lines.push(`TERMINAL_RATE_LIMIT_HASH_KEY=${HASH_KEY}`);
  lines.push("TERMINAL_RATE_LIMIT_BACKEND=durable");
  lines.push("USE_D1_HIKES=0");
  writeFileSync(DEV_VARS, `${lines.join("\n")}\n`);
}

function restoreDevVars() {
  if (existsSync(DEV_VARS_BACKUP)) {
    copyFileSync(DEV_VARS_BACKUP, DEV_VARS);
    unlinkSync(DEV_VARS_BACKUP);
  }
}

async function waitForTerminal(timeoutMs = 180_000) {
  const start = Date.now();
  let lastStatus = null;
  let lastBody = "";
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(`${BASE}/api/terminal`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "cf-connecting-ip": "203.0.113.250",
        },
        body: JSON.stringify({ query: "hi" }),
      });
      lastStatus = res.status;
      lastBody = await res.text();
      if (res.status === 200 || res.status === 429 || res.status === 503) {
        return { status: res.status, body: lastBody };
      }
    } catch {
      // keep waiting
    }
    await sleep(1_000);
  }
  throw new Error(
    `Preview terminal not ready (lastStatus=${lastStatus}, body=${lastBody.slice(0, 200)})`
  );
}

async function postTerminal(ip, query = "hi", extraHeaders = {}) {
  return fetch(`${BASE}/api/terminal`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "cf-connecting-ip": ip,
      ...extraHeaders,
    },
    body: JSON.stringify({ query }),
  });
}

async function main() {
  if (!existsSync(path.join(root, ".open-next", "worker.js"))) {
    console.log("Building OpenNext worker for preview…");
    const build = run("npx", ["opennextjs-cloudflare", "build"]);
    const buildCode = await new Promise((resolve) => build.on("close", resolve));
    if (buildCode !== 0) process.exit(buildCode ?? 1);
  }

  upsertDevVars();

  // Separate processes so script_name Durable Object bindings can connect locally.
  const companion = run("npx", [
    "wrangler",
    "dev",
    "-c",
    "workers/terminal-rate-limit/wrangler.jsonc",
    "--ip",
    "127.0.0.1",
    "--port",
    String(COMPANION_PORT),
    "--local",
  ]);

  await sleep(2_000);

  const preview = run("npx", [
    "wrangler",
    "dev",
    "-c",
    "wrangler.jsonc",
    "--ip",
    "127.0.0.1",
    "--port",
    String(PREVIEW_PORT),
    "--local",
  ]);

  let failed = false;
  try {
    const first = await waitForTerminal();
    if (first.status === 503) {
      throw new Error(
        `Preview returned 503 on first probe (binding/secret issue): ${first.body.slice(0, 300)}`
      );
    }

    const ip = `203.0.113.${Math.floor(Math.random() * 200) + 1}`;
    const statuses = [];
    for (let i = 0; i < 9; i += 1) {
      const res = await postTerminal(ip, "hi");
      statuses.push(res.status);
      if (i < 8 && res.status !== 200) {
        const body = await res.text();
        throw new Error(
          `Expected status 200 for request ${i + 1}, got ${res.status}: ${body.slice(0, 200)}`
        );
      }
    }

    if (statuses[8] !== 429) {
      throw new Error(
        `Expected 9th request to be 429, got ${statuses[8]} (${statuses.join(",")})`
      );
    }

    const blocked = await postTerminal(ip, "hi");
    if (blocked.status !== 429) {
      throw new Error(`Expected cooldown 429, got ${blocked.status}`);
    }
    const retryAfter = Number(blocked.headers.get("retry-after") || "0");
    if (!(retryAfter > 0 && retryAfter <= 300)) {
      throw new Error(`Unexpected Retry-After: ${retryAfter}`);
    }

    const spoofedWithXff = await postTerminal(ip, "hi", {
      "x-forwarded-for": "198.51.100.200",
    });
    if (spoofedWithXff.status !== 429) {
      throw new Error("Forwarding header changed rate-limit bucket unexpectedly");
    }

    console.log("Preview rate-limit checks passed:", {
      statuses,
      retryAfter,
    });
  } catch (error) {
    failed = true;
    console.error(error);
  } finally {
    preview.kill("SIGTERM");
    companion.kill("SIGTERM");
    restoreDevVars();
  }

  process.exit(failed ? 1 : 0);
}

main();
