#!/usr/bin/env node
/**
 * Regression check: PR/check jobs must stay credential-free, production
 * deploys must be main-only via the Production environment, and deploy must
 * pin the exact tested commit (github.sha).
 *
 * Parses workflow YAML as text (no YAML dependency).
 *
 * Usage:
 *   node scripts/check-ci-credential-boundary.mjs
 *   node scripts/check-ci-credential-boundary.mjs --self-test
 *   node scripts/check-ci-credential-boundary.mjs path/to/workflow.yml
 */
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const defaultWorkflowPath = path.join(
  root,
  ".github/workflows/deploy-cloudflare.yml"
);
const fixturesDir = path.join(root, "scripts/ci-boundary-fixtures");

const CLOUDFLARE_SECRET_NAMES = [
  "CLOUDFLARE_API_TOKEN",
  "CLOUDFLARE_ACCOUNT_ID",
];

/** Drop full-line `#` comments so docs in the workflow cannot trip the check. */
export function stripComments(text) {
  return text
    .split(/\r?\n/)
    .map((line) => {
      const trimmed = line.trim();
      if (trimmed.startsWith("#")) return "";
      return line;
    })
    .join("\n");
}

function sliceJob(text, name) {
  const re = new RegExp(`(?:^|\\n)  ${name}:\\n`);
  const match = re.exec(text);
  if (!match) return null;
  const start = match.index + (match[0].startsWith("\n") ? 1 : 0);
  const rest = text.slice(start + `  ${name}:\n`.length);
  const next = rest.search(/\n  [a-zA-Z0-9_-]+:\n/);
  return rest.slice(0, next === -1 ? undefined : next);
}

/** Workflow-level `env:` block before `jobs:` (if any). */
function sliceWorkflowEnv(text) {
  const onIdx = text.search(/^on\s*:/m);
  const jobsIdx = text.search(/^jobs\s*:/m);
  if (jobsIdx === -1) return "";
  const head = text.slice(onIdx === -1 ? 0 : onIdx, jobsIdx);
  // Top-level env at column 0 only (not job env).
  const envMatch = head.match(/^env\s*:\n([\s\S]*?)(?=^[a-zA-Z_][a-zA-Z0-9_]*\s*:|\s*$)/m);
  return envMatch ? envMatch[0] : "";
}

/**
 * Detect Cloudflare deploy secret references in dotted or bracket form,
 * regardless of the destination env var name.
 */
export function findCloudflareSecretRefs(region) {
  const hits = [];
  for (const name of CLOUDFLARE_SECRET_NAMES) {
    const dotted = new RegExp(
      String.raw`\$\{\{\s*secrets\.${name}\s*\}\}`
    );
    const bracket = new RegExp(
      String.raw`\$\{\{\s*secrets\[\s*['"]${name}['"]\s*\]\s*\}\}`
    );
    if (dotted.test(region) || bracket.test(region)) {
      hits.push(name);
    }
  }
  return hits;
}

/**
 * Reject pull_request_target in scalar, list, and mapping forms under `on:`.
 * Ignores the token when it only appears in comments (already stripped) or
 * outside the trigger block.
 */
export function hasPullRequestTargetTrigger(text) {
  const onMatch = text.match(/^on\s*:\s*(.*)$/m);
  if (!onMatch) return false;

  const afterOn = onMatch[1].trim();
  // Scalar: `on: pull_request_target`
  if (afterOn === "pull_request_target") return true;
  // Inline list: `on: [pull_request_target]` or mixed lists
  if (
    afterOn.startsWith("[") &&
    /(^|[[\s,])pull_request_target([\s,\]]|$)/.test(afterOn)
  ) {
    return true;
  }

  // Mapping / multiline list under `on:` until the next top-level key.
  const onIdx = onMatch.index;
  const rest = text.slice(onIdx);
  const blockEnd = rest.search(/\n[a-zA-Z_][a-zA-Z0-9_]*\s*:/);
  const onBlock = blockEnd === -1 ? rest : rest.slice(0, blockEnd);

  if (/^\s*-\s*pull_request_target\s*$/m.test(onBlock)) return true;
  if (/^\s*pull_request_target\s*:/m.test(onBlock)) return true;
  return false;
}

function sliceNamedStep(jobText, stepName) {
  const re = new RegExp(
    `(?:^|\\n)      - name:\\s*${escapeRegExp(stepName)}\\n`
  );
  const match = re.exec(jobText);
  if (!match) return null;
  const start = match.index + (match[0].startsWith("\n") ? 1 : 0);
  const rest = jobText.slice(start);
  const next = rest.slice(1).search(/\n      - name:/);
  return next === -1 ? rest : rest.slice(0, next + 1);
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function stepHasCloudflareCreds(stepText) {
  return findCloudflareSecretRefs(stepText).length > 0;
}

/**
 * Validate a workflow file. Returns { ok, errors }.
 */
export function checkWorkflow(workflowText, workflowPath = "workflow.yml") {
  const text = stripComments(workflowText);
  const errors = [];
  const fail = (message) => errors.push(message);

  const testJob = sliceJob(text, "test");
  const deployJob = sliceJob(text, "deploy");
  const workflowEnv = sliceWorkflowEnv(text);

  if (hasPullRequestTargetTrigger(text)) {
    fail("Workflow must not trigger on pull_request_target.");
  }

  const workflowEnvSecrets = findCloudflareSecretRefs(workflowEnv);
  if (workflowEnvSecrets.length > 0) {
    fail(
      `workflow-level env must not reference Cloudflare deploy secrets (${workflowEnvSecrets.join(", ")}); PR checks would inherit them.`
    );
  }

  if (!testJob) {
    fail(`Missing job "test" in ${workflowPath}`);
  } else {
    const testSecrets = findCloudflareSecretRefs(testJob);
    if (testSecrets.length > 0) {
      fail(
        `test job must not reference Cloudflare deploy secrets (${testSecrets.join(", ")}); PR checks must be credential-free.`
      );
    }
  }

  if (!deployJob) {
    fail(`Missing job "deploy" in ${workflowPath}`);
  } else {
    if (!/environment:\s*Production\b/.test(deployJob)) {
      fail(
        "deploy job must set environment: Production for environment-scoped secrets."
      );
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

    // Pin deploy to the same SHA the test job validated (push + workflow_dispatch).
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

    const hashStep = sliceNamedStep(
      deployJob,
      "Ensure TERMINAL_RATE_LIMIT_HASH_KEY secret exists"
    );
    const companionStep = sliceNamedStep(
      deployJob,
      "Deploy companion rate-limit worker"
    );
    const appStep = sliceNamedStep(deployJob, "Deploy app worker");

    if (!hashStep) {
      fail(
        "deploy job must include step \"Ensure TERMINAL_RATE_LIMIT_HASH_KEY secret exists\"."
      );
    } else {
      if (!/TERMINAL_RATE_LIMIT_HASH_KEY/.test(hashStep)) {
        fail("hash-key step must check TERMINAL_RATE_LIMIT_HASH_KEY presence.");
      }
      if (!stepHasCloudflareCreds(hashStep)) {
        fail(
          "hash-key presence check must attach CLOUDFLARE_API_TOKEN/ACCOUNT_ID on that step."
        );
      }
    }

    if (!companionStep) {
      fail('deploy job must include step "Deploy companion rate-limit worker".');
    } else if (!/deploy:rate-limit/.test(companionStep)) {
      fail("companion deploy step must run deploy:rate-limit.");
    } else if (!stepHasCloudflareCreds(companionStep)) {
      fail("companion deploy step must attach Cloudflare deploy credentials.");
    }

    if (!appStep) {
      fail('deploy job must include step "Deploy app worker".');
    } else if (!/opennextjs-cloudflare deploy/.test(appStep)) {
      fail("app deploy step must run opennextjs-cloudflare deploy.");
    } else if (!stepHasCloudflareCreds(appStep)) {
      fail("app deploy step must attach Cloudflare deploy credentials.");
    }

    if (companionStep && appStep) {
      const companionAt = deployJob.indexOf(companionStep);
      const appAt = deployJob.indexOf(appStep);
      if (!(companionAt >= 0 && appAt > companionAt)) {
        fail(
          "deploy job must run companion rate-limit deploy before app deploy."
        );
      }
    }

    if (findCloudflareSecretRefs(deployJob).length === 0) {
      fail(
        "deploy job must still use CLOUDFLARE_API_TOKEN from the Production environment."
      );
    }
  }

  return { ok: errors.length === 0, errors };
}

function runAgainstFile(workflowPath) {
  const raw = readFileSync(workflowPath, "utf8");
  const result = checkWorkflow(raw, workflowPath);
  if (!result.ok) {
    for (const message of result.errors) {
      console.error(`::error::${message}`);
    }
    console.error("CI credential-boundary regression check failed.");
    process.exitCode = 1;
    return false;
  }
  console.log("CI credential-boundary regression check passed.");
  console.log("- test job: no Cloudflare deploy secret references");
  console.log(
    "- deploy job: main-only + Production + pinned github.sha + companion-first"
  );
  console.log("- no pull_request_target trigger (scalar/list/mapping)");
  console.log("- no workflow-level Cloudflare secret env inheritance");
  return true;
}

function runSelfTest() {
  const files = readdirSync(fixturesDir).filter((f) => f.endsWith(".yml"));
  let failed = 0;

  for (const file of files) {
    const full = path.join(fixturesDir, file);
    const raw = readFileSync(full, "utf8");
    const result = checkWorkflow(raw, file);
    const expectPass = file.startsWith("pass-");
    const expectFail = file.startsWith("fail-");

    if (!expectPass && !expectFail) {
      console.error(`::error::Fixture ${file} must be named pass-* or fail-*.`);
      failed += 1;
      continue;
    }

    if (expectPass && !result.ok) {
      console.error(`::error::Expected ${file} to pass, got:`);
      for (const e of result.errors) console.error(`  - ${e}`);
      failed += 1;
    } else if (expectFail && result.ok) {
      console.error(`::error::Expected ${file} to fail, but it passed.`);
      failed += 1;
    } else if (expectFail && result.errors.length === 0) {
      console.error(`::error::Expected ${file} to fail with errors.`);
      failed += 1;
    } else {
      console.log(
        `ok ${file}${expectFail ? ` (${result.errors.length} errors)` : ""}`
      );
    }
  }

  if (failed > 0) {
    console.error(`CI boundary fixture self-test failed (${failed}).`);
    process.exitCode = 1;
    return false;
  }
  console.log("CI boundary fixture self-test passed.");
  return true;
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  const args = process.argv.slice(2);
  if (args.includes("--self-test")) {
    runSelfTest();
  } else {
    const workflowPath =
      args.find((a) => !a.startsWith("--")) || defaultWorkflowPath;
    runAgainstFile(workflowPath);
  }
}
