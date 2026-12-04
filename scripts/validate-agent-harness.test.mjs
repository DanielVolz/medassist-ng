import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import test from "node:test";

import { validateAgentHarness } from "./validate-agent-harness.mjs";

const execFileAsync = promisify(execFile);
const SCRIPT_PATH = new URL("./validate-agent-harness.mjs", import.meta.url).pathname;
const ALL_AGENTS = [
  "engineering-orchestrator",
  "model-router",
  "fast-task",
  "standard-task",
  "complex-task",
  "engineering-reviewer",
  "testing-manager",
  "release-manager",
  "project-bot",
];
function agentSource(name, attributes = {}, body = `# ${name}\n`) {
  const entries = {
    name,
    description: `Fixture definition for ${name}.`,
    ...attributes,
  };
  const frontmatter = Object.entries(entries)
    .map(([key, value]) => {
      if (Array.isArray(value)) return `${key}: [${value.map((item) => `'${item}'`).join(", ")}]`;
      return `${key}: ${value}`;
    })
    .join("\n");
  return `---\n${frontmatter}\n---\n\n${body}`;
}

async function createValidFixture(testContext) {
  const rootDir = await mkdtemp(path.join(tmpdir(), "medassist-agent-harness-"));
  testContext.after(() => rm(rootDir, { recursive: true, force: true }));
  await mkdir(path.join(rootDir, ".github/agents"), { recursive: true });
  await mkdir(path.join(rootDir, ".github/skills/example-skill"), { recursive: true });

  const orchestratorBody = `# Engineering Orchestrator

Ask \`model-router\` to select Fast, Standard, or Complex.
Route test planning directly to \`testing-manager\`.
Route release work directly to \`release-manager\`.
Send metadata-only GitHub coordination to \`project-bot\`.
`;

  for (const name of ALL_AGENTS) {
    const attributes = {};
    let body;
    if (name === "engineering-orchestrator") {
      attributes["user-invocable"] = true;
      body = orchestratorBody;
    }
    if (name !== "engineering-orchestrator") {
      attributes["user-invocable"] = false;
    }
    if (name === "model-router") attributes.tools = [];

    await writeFile(
      path.join(rootDir, `.github/agents/${name}.agent.md`),
      agentSource(name, attributes, body),
    );
  }

  await writeFile(
    path.join(rootDir, ".github/skills/example-skill/SKILL.md"),
    "---\nname: example-skill\ndescription: Valid fixture skill for harness tests.\n---\n",
  );

  const governance = `${ALL_AGENTS.join("\n")}

Route specialist work directly; do not send testing, release, or metadata-only work through a generic task worker.
Keep one implementation owner and one writer per file set.
Limit normal parallel fan-out to three independent read-only workers.
Allow at most one focused repair pass after review.
Start with the lowest capable tier.
Copilot-managed agent frontmatter has no supported \`agents\` allowlist; delegation limits are instructions, not runtime-enforced restrictions.
`;
  await writeFile(path.join(rootDir, "AGENTS.md"), governance);
  await writeFile(
    path.join(rootDir, ".github/copilot-instructions.md"),
    `Treat AGENTS.md as canonical when available.\n${governance}`,
  );
  return rootDir;
}

async function mutate(rootDir, relativePath, transform) {
  const filePath = path.join(rootDir, relativePath);
  const source = await readFile(filePath, "utf8");
  await writeFile(filePath, transform(source));
}

function assertHasError(errors, expectedText) {
  assert.ok(
    errors.some((error) => error.includes(expectedText)),
    `Expected an error containing "${expectedText}", received:\n${errors.join("\n")}`,
  );
}

test("accepts a complete Copilot harness with direct specialist routing and supported frontmatter", async (testContext) => {
  const rootDir = await createValidFixture(testContext);
  assert.deepEqual(await validateAgentHarness({ rootDir }), []);
});

test("rejects a pinned model so the runtime can select it", async (testContext) => {
  const rootDir = await createValidFixture(testContext);
  await mutate(rootDir, ".github/agents/fast-task.agent.md", (source) =>
    source.replace(
      "description: Fixture definition for fast-task.",
      "description: Fixture definition for fast-task.\nmodel: example-model",
    ),
  );

  assertHasError(
    await validateAgentHarness({ rootDir }),
    ".github/agents/fast-task.agent.md: omit model to use runtime model selection",
  );
});

test("reports malformed frontmatter with the file and line", async (testContext) => {
  const rootDir = await createValidFixture(testContext);
  await mutate(rootDir, ".github/agents/fast-task.agent.md", (source) =>
    source.replace("description: Fixture", "description Fixture"),
  );

  const errors = await validateAgentHarness({ rootDir });
  assertHasError(errors, ".github/agents/fast-task.agent.md:3: unsupported frontmatter syntax");
});

test("rejects an agent name that does not match its filename", async (testContext) => {
  const rootDir = await createValidFixture(testContext);
  await mutate(rootDir, ".github/agents/engineering-reviewer.agent.md", (source) =>
    source.replace("name: engineering-reviewer", "name: reviewer"),
  );

  assertHasError(
    await validateAgentHarness({ rootDir }),
    "frontmatter name must be engineering-reviewer, received reviewer",
  );
});

test("rejects unsupported agents frontmatter on Copilot-managed agents", async (testContext) => {
  const rootDir = await createValidFixture(testContext);
  await mutate(rootDir, ".github/agents/engineering-orchestrator.agent.md", (source) =>
    source.replace(
      "description: Fixture definition for engineering-orchestrator.",
      "description: Fixture definition for engineering-orchestrator.\nagents: ['fast-task']",
    ),
  );

  assertHasError(
    await validateAgentHarness({ rootDir }),
    ".github/agents/engineering-orchestrator.agent.md: agents frontmatter is unsupported for VS Code Copilot agent files",
  );
});

test("ignores generated Spec Kit agent files in fixture discovery", async (testContext) => {
  const rootDir = await createValidFixture(testContext);
  await writeFile(
    path.join(rootDir, ".github/agents/speckit.plan.agent.md"),
    "generated content without supported frontmatter",
  );
  await writeFile(
    path.join(rootDir, ".github/agents/medassist-feature-orchestrator.agent.md"),
    "generated content without supported frontmatter",
  );

  assert.deepEqual(await validateAgentHarness({ rootDir }), []);
});

test("validates every managed skill folder name and description", async (testContext) => {
  const rootDir = await createValidFixture(testContext);
  await mkdir(path.join(rootDir, ".github/skills/broken-skill"), { recursive: true });
  await writeFile(
    path.join(rootDir, ".github/skills/broken-skill/SKILL.md"),
    "---\nname: wrong-name\ndescription: ''\n---\n",
  );

  const errors = await validateAgentHarness({ rootDir });
  assertHasError(errors, "frontmatter name must match skill folder broken-skill, received wrong-name");
  assertHasError(errors, "broken-skill/SKILL.md: frontmatter description must be a non-empty string");
});

test("rejects agents frontmatter on worker definitions regardless of value", async (testContext) => {
  const rootDir = await createValidFixture(testContext);
  await mutate(rootDir, ".github/agents/testing-manager.agent.md", (source) =>
    source.replace(
      "description: Fixture definition for testing-manager.",
      "description: Fixture definition for testing-manager.\nagents: []",
    ),
  );

  assertHasError(
    await validateAgentHarness({ rootDir }),
    ".github/agents/testing-manager.agent.md: agents frontmatter is unsupported for VS Code Copilot agent files",
  );
});

test("keeps the classifier inert and internal agents hidden", async (testContext) => {
  const rootDir = await createValidFixture(testContext);
  await mutate(rootDir, ".github/agents/engineering-orchestrator.agent.md", (source) =>
    source.replace("user-invocable: true", "user-invocable: false"),
  );
  await mutate(rootDir, ".github/agents/model-router.agent.md", (source) =>
    source.replace("tools: []", "tools: ['execute']"),
  );
  await mutate(rootDir, ".github/agents/engineering-reviewer.agent.md", (source) =>
    source.replace("user-invocable: false", "user-invocable: true"),
  );
  await mutate(rootDir, ".github/agents/fast-task.agent.md", (source) =>
    source.replace("user-invocable: false", "user-invocable: true"),
  );
  await mutate(rootDir, ".github/agents/project-bot.agent.md", (source) =>
    source.replace("user-invocable: false", "user-invocable: true"),
  );

  const errors = await validateAgentHarness({ rootDir });
  assertHasError(errors, "engineering-orchestrator.agent.md: user-invocable must be true");
  assertHasError(errors, "model-router.agent.md: tools must be [] because the router only classifies work");
  assertHasError(errors, "engineering-reviewer.agent.md: user-invocable must be false");
  assertHasError(errors, "fast-task.agent.md: user-invocable must be false");
  assertHasError(errors, "project-bot.agent.md: user-invocable must be false");
});

for (const [label, text, expectedError] of [
  ["testing", "directly to `testing-manager`", "must route testing work directly to testing-manager"],
  ["release", "directly to `release-manager`", "must route release work directly to release-manager"],
  [
    "project metadata",
    "metadata-only GitHub coordination to `project-bot`",
    "must route metadata-only GitHub work directly to project-bot",
  ],
]) {
  test(`enforces direct ${label} routing`, async (testContext) => {
    const rootDir = await createValidFixture(testContext);
    await mutate(rootDir, ".github/agents/engineering-orchestrator.agent.md", (source) =>
      source.replace(text, "to `standard-task`"),
    );

    assertHasError(await validateAgentHarness({ rootDir }), expectedError);
  });
}

for (const relativePath of ["AGENTS.md", ".github/copilot-instructions.md"]) {
  test(`${relativePath} must preserve the routing role inventory`, async (testContext) => {
    const rootDir = await createValidFixture(testContext);
    await mutate(rootDir, relativePath, (source) => source.replace("engineering-reviewer\n", ""));

    assertHasError(
      await validateAgentHarness({ rootDir }),
      `${relativePath}: must name engineering-reviewer for independent engineering review`,
    );
  });

  for (const [contract, replacement, expectedError] of [
    [
      "Keep one implementation owner and one writer per file set.",
      "Use any number of implementation owners and writers.",
      "must preserve one implementation owner and one writer per file set",
    ],
    [
      "Limit normal parallel fan-out to three independent read-only workers.",
      "Parallel fan-out is unrestricted.",
      "must limit normal fan-out to three independent read-only workers",
    ],
    [
      "Allow at most one focused repair pass after review.",
      "Allow repeated repair passes after review.",
      "must allow at most one repair pass",
    ],
    [
      "Start with the lowest capable tier.",
      "Start with the complex tier.",
      "must preserve lowest-capable-tier cost control",
    ],
    [
      "Copilot-managed agent frontmatter has no supported `agents` allowlist; delegation limits are instructions, not runtime-enforced restrictions.",
      "Copilot-managed agent frontmatter supports an `agents` allowlist that prevents recursive delegation.",
      "must describe the unsupported Copilot agents frontmatter",
    ],
    [
      "Copilot-managed agent frontmatter has no supported `agents` allowlist; delegation limits are instructions, not runtime-enforced restrictions.",
      "Copilot-managed agent frontmatter has no supported `agents` allowlist; delegation limits are enforced runtime restrictions.",
      "must describe delegation limits as instructions, not runtime restrictions",
    ],
  ]) {
    test(`${relativePath} preserves ${expectedError}`, async (testContext) => {
      const rootDir = await createValidFixture(testContext);
      await mutate(rootDir, relativePath, (source) => source.replace(contract, replacement));

      assertHasError(await validateAgentHarness({ rootDir }), `${relativePath}: ${expectedError}`);
    });
  }
}

test("rejects a fallback that contradicts direct specialist routing", async (testContext) => {
  const rootDir = await createValidFixture(testContext);
  await mutate(rootDir, ".github/copilot-instructions.md", (source) =>
    `${source}\nWhen testing-manager is unavailable, route testing through standard-task.\n`,
  );

  assertHasError(
    await validateAgentHarness({ rootDir }),
    ".github/copilot-instructions.md: must not route specialist work through a generic task worker",
  );
});

test("fallback must keep AGENTS.md canonical", async (testContext) => {
  const rootDir = await createValidFixture(testContext);
  await mutate(rootDir, ".github/copilot-instructions.md", (source) =>
    source.replace("Treat AGENTS.md as canonical", "Treat AGENTS.md as optional"),
  );

  assertHasError(
    await validateAgentHarness({ rootDir }),
    ".github/copilot-instructions.md: must keep AGENTS.md canonical when the fallback is used",
  );
});

test("the CLI exits non-zero and prints actionable schema failures", async (testContext) => {
  const rootDir = await createValidFixture(testContext);
  await mutate(rootDir, ".github/agents/complex-task.agent.md", (source) =>
    source.replace(
      "description: Fixture definition for complex-task.",
      "description: Fixture definition for complex-task.\nagents: []",
    ),
  );

  await assert.rejects(
    execFileAsync(process.execPath, [SCRIPT_PATH, rootDir]),
    (error) => {
      assert.equal(error.code, 1);
      assert.match(error.stderr, /Agent harness validation failed with 1 error/);
      assert.match(error.stderr, /complex-task\.agent\.md: agents frontmatter is unsupported/);
      return true;
    },
  );
});

test("documents coordinator end-to-end ownership and specialist remote ownership", async () => {
  const source = await readFile(new URL("../AGENTS.md", import.meta.url), "utf8");

  assert.match(source, /top-level coordinator retains end-to-end ownership across specialist returns/);
  assert.match(source, /Only `release-manager` executes remote shipping operations/);
  assert.match(source, /A specialist handoff, draft status, failed check, or running check is not completion/);
});

test("documents dependency preflight and stacked PR revalidation", async () => {
  const source = await readFile(
    new URL("../.github/skills/medassist-release-ci-monitoring/SKILL.md", import.meta.url),
    "utf8",
  );

  assert.match(source, /Before broad tests or branch updates, read each PR's draft status, base branch and SHA, head branch and SHA, conflicts, and relationship to other requested PRs/);
  assert.match(source, /merge prerequisites first, then reconcile the next PR against the intended base/);
  assert.match(source, /Refresh its head and CI evidence/);
});

test("documents narrow reproduction and full upstream CI on the final head", async () => {
  const [triage, monitoring] = await Promise.all([
    readFile(new URL("../.github/skills/medassist-test-ci-triage/SKILL.md", import.meta.url), "utf8"),
    readFile(new URL("../.github/skills/medassist-release-ci-monitoring/SKILL.md", import.meta.url), "utf8"),
  ]);

  assert.match(triage, /Reproduce the narrow failure locally at the reported head/);
  assert.match(triage, /After a repair, rerun the narrow reproducer first/);
  assert.match(triage, /require full upstream CI on its final head/);
  assert.match(monitoring, /full current-head upstream gates before merging/);
});

test("documents bounded pending CI watch and authorized blocker resolution", async () => {
  const [manager, monitoring] = await Promise.all([
    readFile(new URL("../.github/agents/release-manager.agent.md", import.meta.url), "utf8"),
    readFile(new URL("../.github/skills/medassist-release-ci-monitoring/SKILL.md", import.meta.url), "utf8"),
  ]);

  assert.match(manager, /use a bounded continuous watch such as `gh pr checks --watch --interval 30`/);
  assert.match(monitoring, /with a maximum of 45 minutes/);
  assert.match(manager, /pending checks are not an access failure/);
  assert.match(monitoring, /Resolve authorized draft-readiness or base-update blockers/);
  assert.match(monitoring, /diagnose other release-operational failures without bypassing gates/);
});

test("documents bounded stale-output retry and safe alternative evidence sources", async () => {
  const source = await readFile(new URL("../AGENTS.md", import.meta.url), "utf8");

  assert.match(source, /If a command returns unrelated, stale, or malformed output, do not treat it as execution evidence/);
  assert.match(source, /Allow at most one discriminating retry, then change the execution session or transport, or use an independent read-only source/);
  assert.match(source, /Do not interrupt unidentified user jobs or send pager input blindly/);
});