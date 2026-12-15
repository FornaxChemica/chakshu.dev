#!/usr/bin/env node
/**
 * Regression check: PR/check jobs must stay credential-free, and production
 * deploys must be main-only via the Production environment.
 *
 * Parses .github/workflows/deploy-cloudflare.yml as text (no YAML dependency).
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const workflowPath = path.join(root, ".github/workflows/deploy-cloudflare.yml");
const raw = readFileSync(workflowPath, "utf8");

/** Drop full-line `#` comments so docs in the workflow cannot trip the check. */
function stripComments(text) {
  return text
    .split(/\r?\n/)
    .map((line) => {
      const trimmed = line.trim();
      if (trimmed.startsWith("#")) return "";
      return line;
    })
    .join("\n");
}

const text = stripComments(raw);

function fail(message) {
  console.error(`::error::${message}`);
  process.exitCode = 1;
}

function sliceJob(name) {
  const re = new RegExp(`(?:^|\\n)  ${name}:\\n`);
  const match = re.exec(text);
  if (!match) {
    fail(`Missing job "${name}" in ${workflowPath}`);
    return "";
  }
  const start = match.index + (match[0].startsWith("\n") ? 1 : 0);
  const rest = text.slice(start + `  ${name}:\n`.length);
  const next = rest.search(/\n  [a-zA-Z0-9_-]+:\n/);
  return rest.slice(0, next === -1 ? undefined : next);
}

const testJob = sliceJob("test");
const deployJob = sliceJob("deploy");

const secretCloudflareRefs =
  /\$\{\{\s*secrets\.(CLOUDFLARE_API_TOKEN|CLOUDFLARE_ACCOUNT_ID)\s*\}\}/;

if (testJob) {
  if (secretCloudflareRefs.test(testJob)) {
    fail(
      "test job must not reference secrets.CLOUDFLARE_API_TOKEN or secrets.CLOUDFLARE_ACCOUNT_ID (PR checks must be credential-free)."
    );
  }
}

if (/^\s*pull_request_target\s*:/m.test(text) || /on:[\s\S]*\bpull_request_target\b/.test(text)) {
  // Only fail if it appears as a trigger key, not prose.
  if (/^on:[\s\S]*?^\s*pull_request_target\s*:/m.test(text)) {
    fail("Workflow must not trigger on pull_request_target.");
  }
}

if (deployJob) {
  if (!/environment:\s*Production\b/.test(deployJob)) {
    fail("deploy job must set environment: Production for environment-scoped secrets.");
  }
  if (
    !/if:\s*github\.ref == 'refs\/heads\/main' && \(github\.event_name == 'push' \|\| github\.event_name == 'workflow_dispatch'\)/.test(
      deployJob
    )
  ) {
    fail(
      "deploy job must allow only refs/heads/main for push and workflow_dispatch (reject other branches)."
    );
  }
  // Pin to the tested commit — not a moving branch tip or PR artifacts.
  if (!/ref:\s*\$\{\{\s*github\.sha\s*\}\}/.test(deployJob)) {
    fail(
      "deploy job must checkout the tested commit via ref: ${{ github.sha }} (not a moving branch ref)."
    );
  }
  if (/ref:\s*main\b/.test(deployJob)) {
    fail(
      "deploy job must not checkout the moving main branch; pin ref: ${{ github.sha }}."
    );
  }
  if (!secretCloudflareRefs.test(deployJob)) {
    fail("deploy job must still use CLOUDFLARE_API_TOKEN from the Production environment.");
  }
  if (!/deploy:rate-limit/.test(deployJob) || !/opennextjs-cloudflare deploy/.test(deployJob)) {
    fail("deploy job must preserve companion-first then app deployment.");
  }
  if (!/TERMINAL_RATE_LIMIT_HASH_KEY/.test(deployJob)) {
    fail("deploy job must preserve the TERMINAL_RATE_LIMIT_HASH_KEY presence check.");
  }
}

if (process.exitCode) {
  console.error("CI credential-boundary regression check failed.");
  process.exit(process.exitCode);
}

console.log("CI credential-boundary regression check passed.");
console.log("- test job: no Cloudflare deploy secret references");
console.log("- deploy job: main-only + Production environment + companion-first");
console.log("- no pull_request_target trigger");
