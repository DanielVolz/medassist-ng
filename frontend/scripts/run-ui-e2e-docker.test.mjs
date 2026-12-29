import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
	createRunnerImagePlan,
	createShardPlan,
	parseOptions,
} from "./run-ui-e2e-docker.mjs";

test("builds a pinned Node 22/npm 10 runtime over the matching Playwright browser image", () => {
	const plan = createRunnerImagePlan();
	const dockerfile = readFileSync(plan.dockerfile, "utf8");
	const packageJson = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
	const workflow = readFileSync(new URL("../../.github/workflows/e2e.yml", import.meta.url), "utf8");
	const version = packageJson.devDependencies["@playwright/test"];

	assert.equal(plan.image, "medassist-ui-playwright:v1.66.1-node22.23.5-npm10.9.9");
	assert.match(version, /^\d+\.\d+\.\d+$/);
	assert.ok(plan.image.includes(`:v${version}-`));
	assert.ok(dockerfile.includes(`FROM mcr.microsoft.com/playwright:v${version}-noble`));
	assert.ok(workflow.includes(`image: mcr.microsoft.com/playwright:v${version}-noble`));
	assert.deepEqual(plan.args.slice(0, 3), [
		"build",
		"--platform=linux/amd64",
		"--file",
	]);
	assert.match(dockerfile, /FROM node:22\.23\.5-bookworm AS node-runtime/);
	assert.match(dockerfile, /FROM mcr\.microsoft\.com\/playwright:v1\.66\.1-noble/);
	assert.match(dockerfile, /test .*10\.9\.9/);
});

test("defaults local UI Docker runs to one shard and supports explicit two-shard runs", () => {
	assert.equal(parseOptions([]).shards, 1);
	assert.equal(parseOptions(["--shards=2"]).shards, 2);
	assert.equal(parseOptions(["--shards=1"]).shards, 1);
	assert.equal(parseOptions([], { PLAYWRIGHT_UI_SHARDS: "1" }).shards, 1);
});

test("rejects invalid and conflicting shard counts and preserves repeat arguments", () => {
	for (const args of [
		["--shards=0"],
		["--shards=3"],
		["--shards=1", "--shards=2"],
		["--repeat-each=0"],
		["--unknown-option"],
	]) {
		assert.throws(() => parseOptions(args));
	}
	assert.throws(() => parseOptions([], { PLAYWRIGHT_UI_SHARDS: "3" }));
	assert.deepEqual(parseOptions(["--repeat-each=2"]), {
		shards: 1,
		repeatArgs: ["--repeat-each=2"],
		cache: true,
	});
});

test("dependency caches are locked, shard-specific, and optional", () => {
	const first = createShardPlan(1, 2, "one", parseOptions(["--shards=2"]));
	const second = createShardPlan(2, 2, "two", parseOptions(["--shards=2"]));
	assert.match(first.args.at(-1), /flock .*install\.lock/);
	assert.ok(first.args.includes("--volume"));
	const cacheVolumes = (plan) => plan.args.filter((arg) => arg.startsWith("medassist-ui-deps-"));
	assert.equal(cacheVolumes(first).length, 4);
	assert.ok(cacheVolumes(first).every((volume) => !cacheVolumes(second).includes(volume)));
	const later = createShardPlan(1, 2, "later", parseOptions(["--shards=2"]));
	assert.deepEqual(cacheVolumes(first), cacheVolumes(later));
	const cold = createShardPlan(1, 1, "cold", parseOptions(["--no-cache"]));
	assert.equal(cacheVolumes(cold).length, 0);
	assert.doesNotMatch(cold.args.at(-1), /flock/);
	assert.ok(cold.args.includes("/work/frontend/node_modules:rw,exec"));
});

test("builds shard-specific Docker resources, Playwright selection, and report paths", () => {
	const options = {
		shards: 2,
		repeatArgs: ["--repeat-each=2"],
	};
	const first = createShardPlan(1, 2, "run-123", options);
	const second = createShardPlan(2, 2, "run-123", options);

	assert.notEqual(first.name, second.name);
	assert.notEqual(first.outputDir, second.outputDir);
	assert.notEqual(first.reportDir, second.reportDir);
	assert.deepEqual(first.testArgs, ["--shard=1/2", "--repeat-each=2"]);
	assert.deepEqual(second.testArgs, ["--shard=2/2", "--repeat-each=2"]);
	assert.deepEqual(first.args.slice(0, 6), ["run", "--rm", "--init", "--name", first.name, "--platform=linux/amd64"]);
	assert.ok(first.args.includes("/work/shared/dist:rw,exec"));
	assert.ok(first.args.includes(`PLAYWRIGHT_OUTPUT_DIR=${first.outputDir}`));
	assert.ok(first.args.includes(`PLAYWRIGHT_HTML_OUTPUT_DIR=${first.reportDir}`));
	assert.ok(first.args.includes("medassist-ui-playwright:v1.66.1-node22.23.5-npm10.9.9"));
	assert.ok(first.args.at(-1).includes('test "$(npm --version)" = "10.9.9"'));
	assert.ok(first.args.at(-1).includes("--shard=1/2 --repeat-each=2"));
});
