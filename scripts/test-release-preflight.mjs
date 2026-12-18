#!/usr/bin/env node

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const repoRoot = path.resolve(import.meta.dirname, "..");
const preflightScript = path.join(repoRoot, "scripts/release-preflight.mjs");
const releaseVersion = JSON.parse(readFileSync(path.join(repoRoot, "backend/package.json"), "utf8")).version;
const releaseTag = `v${releaseVersion}`;
const escapedReleaseVersion = releaseVersion.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function copyFixture() {
  const fixtureRoot = mkdtempSync(path.join(os.tmpdir(), "medassist-release-preflight-"));
  const pathsToCopy = [
    "package.json",
    "release-policy.json",
    "docker-compose.yml",
    "backend/package.json",
    "backend/package-lock.json",
    "backend/Dockerfile",
    "frontend/package.json",
    "frontend/package-lock.json",
    "frontend/Dockerfile",
    "shared/package.json",
    "shared/package-lock.json",
    ".github/workflows/docker-build.yml",
    ".github/workflows/container-smoke.yml",
    ".github/workflows/dependabot-automerge.yml",
    ".github/workflows/test.yml",
    ".github/workflows/e2e.yml",
    ".github/scripts/select-e2e.mjs"
  ];

  for (const relativePath of pathsToCopy) {
    const destination = path.join(fixtureRoot, relativePath);
    mkdirSync(path.dirname(destination), { recursive: true });
    cpSync(path.join(repoRoot, relativePath), destination, { recursive: true });
  }

  return fixtureRoot;
}

function readJson(root, relativePath) {
  return JSON.parse(readFileSync(path.join(root, relativePath), "utf8"));
}

function writeJson(root, relativePath, value) {
  writeFileSync(path.join(root, relativePath), `${JSON.stringify(value, null, 2)}\n`);
}

function runPreflight(root) {
  return execFileSync("node", [preflightScript, "--tag", releaseTag, "--static-only"], {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"]
  });
}

function expectPreflightFailure(root, expectedMessage) {
  assert.throws(
    () => runPreflight(root),
    (error) => {
      const output = `${error.stdout ?? ""}\n${error.stderr ?? ""}`;
      assert.match(output, expectedMessage);
      return true;
    }
  );
}

test("release preflight accepts the strict package version policy", () => {
  const fixtureRoot = copyFixture();
  try {
    assert.match(runPreflight(fixtureRoot), /static checks passed/);
  } finally {
    rmSync(fixtureRoot, { recursive: true, force: true });
  }
});

test("release preflight rejects shared package version drift", () => {
  const fixtureRoot = copyFixture();
  try {
    const sharedPackage = readJson(fixtureRoot, "shared/package.json");
    sharedPackage.version = "1.27.2";
    writeJson(fixtureRoot, "shared/package.json", sharedPackage);

    expectPreflightFailure(fixtureRoot, new RegExp(`shared/package\\.json version must match ${escapedReleaseVersion}`));
  } finally {
    rmSync(fixtureRoot, { recursive: true, force: true });
  }
});

test("release preflight rejects local shared lockfile drift", () => {
  const fixtureRoot = copyFixture();
  try {
    const backendLockfile = readJson(fixtureRoot, "backend/package-lock.json");
    backendLockfile.packages["../shared"].version = "1.27.2";
    writeJson(fixtureRoot, "backend/package-lock.json", backendLockfile);

    expectPreflightFailure(
      fixtureRoot,
      new RegExp(`backend/package-lock\\.json \\.\\./shared version must match ${escapedReleaseVersion}`)
    );
  } finally {
    rmSync(fixtureRoot, { recursive: true, force: true });
  }
});

test("release preflight rejects Dockerfiles that do not build shared from source", () => {
  const fixtureRoot = copyFixture();
  try {
    const frontendDockerfilePath = path.join(fixtureRoot, "frontend/Dockerfile");
    const frontendDockerfile = readFileSync(frontendDockerfilePath, "utf8").replace(
      "RUN cd shared && npm run build",
      "RUN node --version"
    );
    writeFileSync(frontendDockerfilePath, frontendDockerfile);

    expectPreflightFailure(fixtureRoot, /frontend\/Dockerfile must build the shared package from source/);
  } finally {
    rmSync(fixtureRoot, { recursive: true, force: true });
  }
});

test("release preflight rejects missing backend domain safety gate script", () => {
  const fixtureRoot = copyFixture();
  try {
    const backendPackage = readJson(fixtureRoot, "backend/package.json");
    backendPackage.scripts["test:domain"] = "vitest run src/test/server.test.ts";
    writeJson(fixtureRoot, "backend/package.json", backendPackage);

    expectPreflightFailure(
      fixtureRoot,
      /backend\/package\.json test:domain must run backend\/src\/test\/domain-safety\.test\.ts/
    );
  } finally {
    rmSync(fixtureRoot, { recursive: true, force: true });
  }
});

test("release preflight rejects CI coverage that re-executes the backend domain safety gate", () => {
  const fixtureRoot = copyFixture();
  try {
    const backendPackage = readJson(fixtureRoot, "backend/package.json");
    backendPackage.scripts["test:coverage:ci"] = "vitest run --coverage";
    writeJson(fixtureRoot, "backend/package.json", backendPackage);

    expectPreflightFailure(
      fixtureRoot,
      /backend\/package\.json test:coverage:ci must exclude the already-run domain safety release gate from CI coverage/
    );
  } finally {
    rmSync(fixtureRoot, { recursive: true, force: true });
  }
});

test("release preflight rejects CI coverage that does not use the deduplicated backend command", () => {
  const fixtureRoot = copyFixture();
  try {
    const workflowPath = path.join(fixtureRoot, ".github/workflows/test.yml");
    const workflow = readFileSync(workflowPath, "utf8").replace("run: npm run test:coverage:ci", "run: npm run test:coverage");
    writeFileSync(workflowPath, workflow);

    expectPreflightFailure(
      fixtureRoot,
      /\.github\/workflows\/test\.yml must run CI coverage after the domain safety release gate without re-executing it/
    );
  } finally {
    rmSync(fixtureRoot, { recursive: true, force: true });
  }
});

test("release preflight rejects local backend coverage that excludes the domain safety gate", () => {
  const fixtureRoot = copyFixture();
  try {
    const backendPackage = readJson(fixtureRoot, "backend/package.json");
    backendPackage.scripts["test:coverage"] = "vitest run --coverage --exclude src/test/domain-safety.test.ts";
    writeJson(fixtureRoot, "backend/package.json", backendPackage);

    expectPreflightFailure(
      fixtureRoot,
      /backend\/package\.json test:coverage must keep full developer coverage without excluding the domain safety release gate/
    );
  } finally {
    rmSync(fixtureRoot, { recursive: true, force: true });
  }
});

test("release preflight rejects a core shard without frontend domain safety coverage", () => {
  const fixtureRoot = copyFixture();
  try {
    const selectorPath = path.join(fixtureRoot, ".github/scripts/select-e2e.mjs");
    const selector = readFileSync(selectorPath, "utf8").replace('\t\t"domain-safety.spec.ts",\n', "");
    writeFileSync(selectorPath, selector);

    expectPreflightFailure(
      fixtureRoot,
      /\.github\/scripts\/select-e2e\.mjs must assign the frontend domain safety E2E to core-b/
    );
  } finally {
    rmSync(fixtureRoot, { recursive: true, force: true });
  }
});

test("release preflight rejects CI workflow without the domain safety release gate", () => {
  const fixtureRoot = copyFixture();
  try {
    const workflowPath = path.join(fixtureRoot, ".github/workflows/test.yml");
    const workflow = readFileSync(workflowPath, "utf8").replace("run: npm run test:domain", "run: npm run test:run");
    writeFileSync(workflowPath, workflow);

    expectPreflightFailure(fixtureRoot, /\.github\/workflows\/test\.yml must run the domain safety release gate/);
  } finally {
    rmSync(fixtureRoot, { recursive: true, force: true });
  }
});

test("release preflight rejects E2E selector without the core-b Chromium group", () => {
  const fixtureRoot = copyFixture();
  try {
    const selectorPath = path.join(fixtureRoot, ".github/scripts/select-e2e.mjs");
    const selector = readFileSync(selectorPath, "utf8").replace('\t"core-b",\n', "");
    writeFileSync(selectorPath, selector);

    expectPreflightFailure(
      fixtureRoot,
      /\.github\/scripts\/select-e2e\.mjs must keep both approved core Chromium groups in the selector/
    );
  } finally {
    rmSync(fixtureRoot, { recursive: true, force: true });
  }
});

test("medication UI artifact upload allows only sanitized evidence formats", () => {
  const workflow = readFileSync(path.join(repoRoot, ".github/workflows/e2e.yml"), "utf8");
  const uploadStep = workflow.match(
    /      - name: Upload sanitized medication UI failure evidence\n((?:        .*\n)+)/
  );

  assert.ok(uploadStep, "expected the dedicated medication UI evidence upload step");
  const uploadedPaths = uploadStep[1]
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith("frontend/test-results/"));

  assert.deepEqual(uploadedPaths, [
    "frontend/test-results/ui-e2e/**/*.png",
    "frontend/test-results/ui-e2e/**/*.webm",
    "frontend/test-results/ui-e2e/**/ui-safe-diagnostics*.json",
    "frontend/test-results/ui-e2e/*/attachments/ui-safe-diagnostics-*.json",
  ]);

  const playwrightAttachmentPath = [
    "frontend/test-results/ui-e2e",
    "medication-ui-regression-prior-route-chromium-ui-retry1",
    "attachments",
    `ui-safe-diagnostics-${"a".repeat(40)}.json`,
  ].join("/");
  assert.match(
    playwrightAttachmentPath,
    /^frontend\/test-results\/ui-e2e\/[^/]+\/attachments\/ui-safe-diagnostics-[a-f0-9]{40}\.json$/
  );
});

test("release preflight rejects frontend CI without the static check before build", () => {
  const fixtureRoot = copyFixture();
  try {
    const workflowPath = path.join(fixtureRoot, ".github/workflows/test.yml");
    const workflow = readFileSync(workflowPath, "utf8").replace("run: npm run check\n", "run: npm run lint\n");
    writeFileSync(workflowPath, workflow);

    expectPreflightFailure(
      fixtureRoot,
      /\.github\/workflows\/test\.yml must run the frontend static check before the frontend build/
    );
  } finally {
    rmSync(fixtureRoot, { recursive: true, force: true });
  }
});

test("release preflight rejects a legacy Playwright status publisher without the PR head SHA", () => {
  const fixtureRoot = copyFixture();
  try {
    const workflowPath = path.join(fixtureRoot, ".github/workflows/test.yml");
    const workflow = readFileSync(workflowPath, "utf8").replace(
      "sha: context.payload.pull_request.head.sha",
      "sha: context.sha"
    );
    writeFileSync(workflowPath, workflow);

    expectPreflightFailure(
      fixtureRoot,
      /\.github\/workflows\/test\.yml legacy Playwright E2E status publisher must target the pull request head SHA/
    );
  } finally {
    rmSync(fixtureRoot, { recursive: true, force: true });
  }
});

test("release preflight rejects a smoke caller without the E2E dependency", () => {
  const fixtureRoot = copyFixture();
  try {
    const workflowPath = path.join(fixtureRoot, ".github/workflows/test.yml");
    const workflow = readFileSync(workflowPath, "utf8").replace(
      "needs: [changes, backend-test, frontend-build, e2e]",
      "needs: [changes, backend-test, frontend-build]"
    );
    writeFileSync(workflowPath, workflow);

    expectPreflightFailure(
      fixtureRoot,
      /\.github\/workflows\/test\.yml container-smoke.needs must include e2e/
    );
  } finally {
    rmSync(fixtureRoot, { recursive: true, force: true });
  }
});

test("release preflight rejects smoke that does not use produced digests", () => {
  const fixtureRoot = copyFixture();
  try {
    const workflowPath = path.join(fixtureRoot, ".github/workflows/docker-build.yml");
    const workflow = readFileSync(workflowPath, "utf8").replace(
      "image_source: published",
      "image_source: build"
    );
    writeFileSync(workflowPath, workflow);

    expectPreflightFailure(
      fixtureRoot,
      /must smoke exact produced digest refs/
    );
  } finally {
    rmSync(fixtureRoot, { recursive: true, force: true });
  }
});

test("release preflight rejects promotion without successful smoke", () => {
  const fixtureRoot = copyFixture();
  try {
    const workflowPath = path.join(fixtureRoot, ".github/workflows/docker-build.yml");
    const workflow = readFileSync(workflowPath, "utf8").replace(
      "needs: [resolve-digests, container-smoke]",
      "needs: [resolve-digests]"
    );
    writeFileSync(workflowPath, workflow);

    expectPreflightFailure(
      fixtureRoot,
      /promotion must depend on successful smoke/
    );
  } finally {
    rmSync(fixtureRoot, { recursive: true, force: true });
  }
});

test("release preflight rejects a smoke caller that bypasses relevance", () => {
  const fixtureRoot = copyFixture();
  try {
    const workflowPath = path.join(fixtureRoot, ".github/workflows/test.yml");
    const workflow = readFileSync(workflowPath, "utf8").replace(
      "if: needs.changes.outputs.smoke == 'true'",
      "if: needs.changes.outputs.smoke != 'true'"
    );
    writeFileSync(workflowPath, workflow);

    expectPreflightFailure(
      fixtureRoot,
      /must filter PR smoke relevance/
    );
  } finally {
    rmSync(fixtureRoot, { recursive: true, force: true });
  }
});

test("release preflight rejects E2E CI without the data-focused Chromium project", () => {
  const fixtureRoot = copyFixture();
  try {
    const frontendPackage = readJson(fixtureRoot, "frontend/package.json");
    frontendPackage.scripts["test:e2e:ci:data"] =
      "rm -rf test-results && PLAYWRIGHT_HTML_OPEN=never PLAYWRIGHT_WORKERS=1 playwright test --config=playwright.stable.config.ts --project=chromium";
    writeJson(fixtureRoot, "frontend/package.json", frontendPackage);

    expectPreflightFailure(
      fixtureRoot,
      /frontend\/package\.json test:e2e:ci:data must run the data-focused Chromium project non-interactively/
    );
  } finally {
    rmSync(fixtureRoot, { recursive: true, force: true });
  }
});

test("release preflight rejects hidden workflow-run container smoke", () => {
  const fixtureRoot = copyFixture();
  try {
    const workflowPath = path.join(fixtureRoot, ".github/workflows/container-smoke.yml");
    const workflow = readFileSync(workflowPath, "utf8")
      .replace("workflow_call:", "workflow_run:\n    workflows: ['Test']\n    types: [completed]")
      .replace("    branches: [main]\n", "");
    writeFileSync(workflowPath, workflow);

    expectPreflightFailure(fixtureRoot, /must be reusable-only/);
  } finally {
    rmSync(fixtureRoot, { recursive: true, force: true });
  }
});

for (const [original, replacement, message] of [
  ["push-by-digest=true", "push-by-digest=false", /must upload candidates by digest only/],
  ["labels: ${{ steps.meta.outputs.labels }}", "tags: ${{ steps.meta.outputs.tags }}", /must not tag candidates before smoke/],
  ["--static-only", "--not-static", /must run static preflight before candidate upload/],
  ['"${tags[@]}" "$source_ref"', '"${tags[@]}" "$source_ref" extra:source', /must promote a single tested source/],
  ['test "sha256:$actual" = "${source_ref##*@}"', 'test -n "$actual"', /must verify promoted tags/],
  ["flavor: latest=false", "flavor: latest=auto", /prereleases must not move latest/],
  ["prerelease == 'true'", "prerelease == 'false'", /release must use the preflight prerelease classification/],
  ['"$image_tag" == latest && "$release_tag" == *-*', '"$image_tag" == never', /manual prereleases must not move latest/],
  ["platforms: linux/amd64,linux/arm64", "platforms: linux/amd64", /must preserve multiarch builds and attestations/],
]) {
  test(`release preflight rejects unsafe publication change: ${original}`, () => {
    const root = copyFixture();
    try {
      const workflowPath = path.join(root, ".github/workflows/docker-build.yml");
      const workflow = readFileSync(workflowPath, "utf8");
      assert.ok(workflow.includes(original));
      writeFileSync(workflowPath, workflow.replace(original, replacement));
      expectPreflightFailure(root, message);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
}

test("release tag policy classifies any prerelease and blocks manual latest from prerelease sources", () => {
  const root = copyFixture();
  try {
    const workflow = readFileSync(path.join(root, ".github/workflows/docker-build.yml"), "utf8");
    const policy = workflow.match(/      - name: Resolve release policy[\s\S]*?        run: \|\n([\s\S]*?)\n  #/)[1].split("npm run release:preflight")[0];
    const output = path.join(root, "policy-output");
    const env = { ...process.env, GITHUB_OUTPUT: output, GITHUB_EVENT_NAME: "push", GITHUB_REF: `refs/tags/v${releaseVersion}-preview.1`, REQUESTED_TAG: "", CREATE_RELEASE: "false" };
    execFileSync("bash", ["-e", "-c", policy], { cwd: root, env });
    assert.match(readFileSync(output, "utf8"), /prerelease=true/);
    writeJson(root, "backend/package.json", { ...readJson(root, "backend/package.json"), version: `${releaseVersion}-preview.1` });
    assert.throws(() => execFileSync("bash", ["-e", "-c", policy], { cwd: root, env: { ...env, GITHUB_EVENT_NAME: "workflow_dispatch", REQUESTED_TAG: "latest" }, stdio: "pipe" }));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("release preflight rejects fatal container smoke cache export", () => {
  const fixtureRoot = copyFixture();
  try {
    const workflowPath = path.join(fixtureRoot, ".github/workflows/container-smoke.yml");
    const workflow = readFileSync(workflowPath, "utf8").replace(
      "cache-to: type=gha,mode=max,scope=container-smoke-backend,ignore-error=true",
      "cache-to: type=gha,mode=max"
    );
    writeFileSync(workflowPath, workflow);

    expectPreflightFailure(
      fixtureRoot,
      /\.github\/workflows\/container-smoke\.yml backend smoke build must ignore GitHub Actions cache export failures/
    );
  } finally {
    rmSync(fixtureRoot, { recursive: true, force: true });
  }
});

test("release preflight rejects fatal Docker publish cache export", () => {
  const fixtureRoot = copyFixture();
  try {
    const workflowPath = path.join(fixtureRoot, ".github/workflows/docker-build.yml");
    const workflow = readFileSync(workflowPath, "utf8").replace(
      "cache-to: type=gha,mode=max,scope=docker-${{ matrix.image }},ignore-error=true",
      "cache-to: type=gha,mode=max"
    );
    writeFileSync(workflowPath, workflow);

    expectPreflightFailure(
      fixtureRoot,
      /\.github\/workflows\/docker-build\.yml build-and-push cache-to must ignore GitHub Actions cache export failures/
    );
  } finally {
    rmSync(fixtureRoot, { recursive: true, force: true });
  }
});

test("release preflight rejects Dependabot automerge without a scheduled stale PR sweep", () => {
  const fixtureRoot = copyFixture();
  try {
    const workflowPath = path.join(fixtureRoot, ".github/workflows/dependabot-automerge.yml");
    const workflow = readFileSync(workflowPath, "utf8").replace(
      /\s{2}schedule:\n(?:\s{4}#.*\n)*\s{4}- cron: '[^']+'\n/,
      ""
    );
    writeFileSync(workflowPath, workflow);

    expectPreflightFailure(
      fixtureRoot,
      /\.github\/workflows\/dependabot-automerge\.yml must run a scheduled stale Dependabot auto-merge sweep/
    );
  } finally {
    rmSync(fixtureRoot, { recursive: true, force: true });
  }
});

test("release preflight rejects Dependabot automerge using pull_request_target", () => {
  const fixtureRoot = copyFixture();
  try {
    const workflowPath = path.join(fixtureRoot, ".github/workflows/dependabot-automerge.yml");
    const workflow = readFileSync(workflowPath, "utf8")
      .replace("  pull_request:\n", "  pull_request_target:\n")
      .replace("github.event_name == 'pull_request'", "github.event_name == 'pull_request_target'");
    writeFileSync(workflowPath, workflow);

    expectPreflightFailure(
      fixtureRoot,
      /\.github\/workflows\/dependabot-automerge\.yml must use pull_request instead of pull_request_target/
    );
  } finally {
    rmSync(fixtureRoot, { recursive: true, force: true });
  }
});

test("release preflight restricts Dependabot automerge to Dependabot pull_request events", () => {
  const fixtureRoot = copyFixture();
  try {
    const workflowPath = path.join(fixtureRoot, ".github/workflows/dependabot-automerge.yml");
    const workflow = readFileSync(workflowPath, "utf8").replace(
      "github.event_name == 'pull_request' &&",
      "github.event_name == 'pull_request_target' &&"
    );
    writeFileSync(workflowPath, workflow);

    expectPreflightFailure(
      fixtureRoot,
      /\.github\/workflows\/dependabot-automerge\.yml must restrict the auto-merge job to Dependabot pull_request events/
    );
  } finally {
    rmSync(fixtureRoot, { recursive: true, force: true });
  }
});

test("release preflight rejects Dependabot automerge when the scheduled sweep does not run the rebase job", () => {
  const fixtureRoot = copyFixture();
  try {
    const workflowPath = path.join(fixtureRoot, ".github/workflows/dependabot-automerge.yml");
    const workflow = readFileSync(workflowPath, "utf8").replace(
      "github.event_name == 'push' || github.event_name == 'schedule' || github.event_name == 'workflow_dispatch'",
      "github.event_name == 'push' || github.event_name == 'workflow_dispatch'"
    );
    writeFileSync(workflowPath, workflow);

    expectPreflightFailure(
      fixtureRoot,
      /\.github\/workflows\/dependabot-automerge\.yml stale Dependabot rebase job must run for scheduled sweeps/
    );
  } finally {
    rmSync(fixtureRoot, { recursive: true, force: true });
  }
});

test("release preflight rejects Dependabot automerge without direct update-branch rebase", () => {
  const fixtureRoot = copyFixture();
  try {
    const workflowPath = path.join(fixtureRoot, ".github/workflows/dependabot-automerge.yml");
    const workflow = readFileSync(workflowPath, "utf8").replace(
      'gh pr update-branch "$pr_number" --repo "$REPO" --rebase',
      'gh pr view "$pr_number" --repo "$REPO"'
    );
    writeFileSync(workflowPath, workflow);

    expectPreflightFailure(
      fixtureRoot,
      /\.github\/workflows\/dependabot-automerge\.yml must rebase stale Dependabot PRs through GitHub's update-branch API/
    );
  } finally {
    rmSync(fixtureRoot, { recursive: true, force: true });
  }
});

test("release preflight rejects Dependabot automerge command comments from github-actions", () => {
  const fixtureRoot = copyFixture();
  try {
    const workflowPath = path.join(fixtureRoot, ".github/workflows/dependabot-automerge.yml");
    const workflow = readFileSync(workflowPath, "utf8").replace(
      'gh pr update-branch "$pr_number" --repo "$REPO" --rebase',
      'gh pr update-branch "$pr_number" --repo "$REPO" --rebase\n              gh pr comment "$pr_number" --repo "$REPO" --body "@dependabot rebase"'
    );
    writeFileSync(workflowPath, workflow);

    expectPreflightFailure(
      fixtureRoot,
      /\.github\/workflows\/dependabot-automerge\.yml must not rely on Dependabot command comments from github-actions\[bot\]/
    );
  } finally {
    rmSync(fixtureRoot, { recursive: true, force: true });
  }
});
