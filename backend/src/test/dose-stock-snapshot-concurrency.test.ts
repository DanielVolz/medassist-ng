import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// This suite imports the production database client against a dedicated on-disk database, so the real
// readSnapshot helper runs under the default rollback journal with an independent writer process. Route suites mock
// db/client and cannot exercise the file locking this behavior depends on.
const dataDir = mkdtempSync(join(tmpdir(), "medassist-dose-stock-snapshot-"));
process.env.DATA_DIR = dataDir;
process.env.DOTENV_PATH = join(dataDir, "missing.env");
process.env.NODE_ENV = "test";
process.env.AUTH_ENABLED = "false";
process.env.OIDC_ENABLED = "false";
process.env.LOG_LEVEL = "silent";

const [{ sql }, dbClient, auth, snapshot] = await Promise.all([
	import("drizzle-orm"),
	import("../db/client.js"),
	import("../plugins/auth.js"),
	import("../services/dose-stock-snapshot.js"),
]);

const { db, migrationsReady } = dbClient;
const { getAnonymousUserId } = auth;
const { loadDoseStockSnapshot } = snapshot;

// The correction updates the physical baseline and neutralizes the active as-needed effect in one transaction, so a
// reader sees either 10 - 2 = 8 (before) or 5 (after). A mixed read yields 10 or 3.
const BEFORE_STOCK = 8;
const AFTER_STOCK = 5;
const BUSY_PATTERN = /SQLITE_BUSY|database is locked/i;

// Drizzle wraps driver errors in "Failed query", so look through the cause chain for the lock error.
function isBusyError(error: unknown): boolean {
	for (let current = error, depth = 0; current && depth < 5; depth++) {
		if (BUSY_PATTERN.test(String(current))) return true;
		current = (current as { cause?: unknown }).cause;
	}
	return false;
}

const writerSource = `import { createClient } from "@libsql/client";
const client = createClient({ url: process.env.MEDASSIST_DB_URL });
const mode = process.env.MEDASSIST_WRITER_MODE;
let failCommitOnce = mode === "retry";

async function correct(looseTablets, effectMilli) {
	const transaction = await client.transaction("write");
	try {
		await transaction.execute({ sql: "UPDATE medications SET loose_tablets = ? WHERE id = 1", args: [looseTablets] });
		await transaction.execute({ sql: "UPDATE as_needed_intake_events SET stock_effect_milli = ?", args: [effectMilli] });
		return transaction;
	} catch (error) {
		await transaction.rollback();
		transaction.close();
		throw error;
	}
}

async function correctAndCommit(looseTablets, effectMilli) {
	for (let attempt = 0; attempt < 2000; attempt++) {
		let transaction;
		try {
			transaction = await correct(looseTablets, effectMilli);
			if (failCommitOnce) {
				failCommitOnce = false;
				throw new Error("SQLITE_BUSY: simulated commit failure");
			}
			await transaction.commit();
			return;
		} catch (error) {
			if (transaction) await transaction.rollback();
			if (!/SQLITE_BUSY|database is locked/i.test(String(error))) throw error;
			await new Promise((resolve) => setTimeout(resolve, 1));
		} finally {
			transaction?.close();
		}
	}
	throw new Error("correction could not commit");
}

if (mode === "hold") {
	const transaction = await correct(5, 0);
	process.stdout.write("held\\n");
	process.stdin.once("data", async () => {
		await transaction.commit();
		transaction.close();
		await client.close();
		process.stdout.write("committed\\n", () => process.exit(0));
	});
} else {
	process.stdout.write("started\\n");
	for (let round = 0; round < Number(process.env.MEDASSIST_WRITER_ROUNDS); round++) {
		await correctAndCommit(5, 0);
		await correctAndCommit(10, 2000);
	}
	process.stdout.write("done\\n");
	await client.close();
}`;

function spawnWriter(mode: "hold" | "loop" | "retry", rounds = 0) {
	return spawn(process.execPath, ["--input-type=module", "--eval", writerSource], {
		cwd: resolve(process.cwd()),
		env: {
			...process.env,
			MEDASSIST_DB_URL: `file:${resolve(dataDir, "medassist-ng.db")}`,
			MEDASSIST_WRITER_MODE: mode,
			MEDASSIST_WRITER_ROUNDS: String(rounds),
		},
		stdio: ["pipe", "pipe", "pipe"],
	});
}

async function stopWriter(child: ReturnType<typeof spawn>): Promise<void> {
	if (child.exitCode !== null || child.signalCode !== null) return;
	const exited = once(child, "exit");
	child.kill();
	await exited;
}

async function waitForChildLine(child: ReturnType<typeof spawn>, expected: string): Promise<void> {
	let received = "";
	let stderr = "";
	child.stderr?.on("data", (chunk: Buffer) => {
		stderr += chunk.toString();
	});
	await Promise.race([
		new Promise<void>((resolveLine, reject) => {
			child.stdout?.on("data", (chunk: Buffer) => {
				received += chunk.toString();
				if (received.includes(expected)) resolveLine();
			});
			child.once("error", reject);
			child.once("exit", (code) => reject(new Error(`writer exited early (${code}): ${received} ${stderr}`)));
		}),
		new Promise<void>((_, reject) => setTimeout(() => reject(new Error("timed out waiting for the writer")), 10_000)),
	]);
}

describe("GET /doses/taken stock snapshot against an independent writer", () => {
	let userId: number;

	async function resetState() {
		await db.run(sql`UPDATE medications SET loose_tablets = 10 WHERE id = 1`);
		await db.run(sql`UPDATE as_needed_intake_events SET stock_effect_milli = 2000`);
	}

	beforeAll(async () => {
		await migrationsReady;
		userId = await getAnonymousUserId();
		await db.run(sql`INSERT INTO user_settings (user_id, stock_calculation_mode) VALUES (${userId}, 'manual')`);
		await db.run(sql`INSERT INTO medications (
			id, user_id, name, taken_by_json, medication_form, package_type,
			pack_count, blisters_per_pack, pills_per_blister, loose_tablets, stock_adjustment,
			schedule_stock_rebase_milli, usage_json, every_json, start_json, intakes_json, intake_reminders_enabled
		) VALUES (
			1, ${userId}, 'Snapshot medication', '[]', 'tablet', 'blister',
			0, 1, 10, 10, 0,
			0, '[1]', '[1]', '2025-01-01T08:00:00.000Z',
			'[{"usage":1,"every":1,"start":"2025-01-01T08:00:00.000Z","takenBy":null,"intakeRemindersEnabled":false}]', 0
		)`);
		await db.run(sql`INSERT INTO dose_tracking (user_id, dose_id) VALUES (${userId}, 'as-needed:snapshot-anchor')`);
		await db.run(sql`INSERT INTO as_needed_intake_events (
			event_id, user_id, medication_id, dose_tracking_id, idempotency_key_hash, request_fingerprint,
			occurred_at, recorded_at, quantity_milli, quantity_unit, stock_effect_milli
		) VALUES (
			'snapshot-event', ${userId}, 1,
			(SELECT id FROM dose_tracking WHERE dose_id = 'as-needed:snapshot-anchor'),
			'key', 'fingerprint', 1, 1, 2000, 'pills', 2000
		)`);
	});

	afterAll(() => {
		rmSync(dataDir, { force: true, recursive: true });
	});

	async function readStockExact(): Promise<number> {
		const { stock } = await loadDoseStockSnapshot(userId);
		expect(stock).toHaveLength(1);
		return stock[0].currentStockExact;
	}

	it("reads the pre-correction state while a writer holds an uncommitted correction, then the post-correction state", async () => {
		await resetState();
		expect(await readStockExact()).toBe(BEFORE_STOCK);

		const writer = spawnWriter("hold");
		try {
			await waitForChildLine(writer, "held\n");
			// The rollback journal lets a reader proceed while a writer holds the reserved lock, and the uncommitted
			// correction stays invisible: the stock is the whole pre-correction one, never a partial mix.
			expect(await readStockExact()).toBe(BEFORE_STOCK);

			const committed = waitForChildLine(writer, "committed\n");
			writer.stdin?.write("commit\n");
			await committed;
			const [code] = await once(writer, "exit");
			expect(code).toBe(0);
			expect(await readStockExact()).toBe(AFTER_STOCK);
		} finally {
			await stopWriter(writer);
		}
	});

	it("releases its lock when the read finishes, so a writer can commit immediately afterwards", async () => {
		await resetState();
		expect(await readStockExact()).toBe(BEFORE_STOCK);

		// A writer that fails to commit with SQLITE_BUSY here would mean the read left a lock open.
		const writer = spawnWriter("loop", 1);
		try {
			await waitForChildLine(writer, "done\n");
			const [code] = await once(writer, "exit");
			expect(code).toBe(0);
			expect(await readStockExact()).toBe(BEFORE_STOCK);
		} finally {
			await stopWriter(writer);
		}
	});

	it("retries after a simulated busy commit without retaining its transaction", async () => {
		await resetState();
		const writer = spawnWriter("retry", 1);
		try {
			await waitForChildLine(writer, "done\n");
			const [code] = await once(writer, "exit");
			expect(code).toBe(0);
			expect(await readStockExact()).toBe(BEFORE_STOCK);
		} finally {
			await stopWriter(writer);
		}
	});

	it("releases a held writer when a test fails", async () => {
		await resetState();
		const writer = spawnWriter("hold");
		try {
			await waitForChildLine(writer, "held\n");
		} finally {
			await stopWriter(writer);
		}
		expect(writer.signalCode).not.toBeNull();
		await resetState();
		expect(await readStockExact()).toBe(BEFORE_STOCK);
	});

	it("returns only pre- or post-correction stock while a writer keeps committing corrections", async () => {
		await resetState();
		const writer = spawnWriter("loop", 60);
		try {
			await waitForChildLine(writer, "started\n");

			let writerExited = false;
			const exited = once(writer, "exit").then(([code]) => {
				writerExited = true;
				return code as number;
			});
			const observed = new Set<number>();
			let successfulReads = 0;
			const deadline = Date.now() + 20_000;
			while (!writerExited && Date.now() < deadline) {
				try {
					observed.add(await readStockExact());
					successfulReads += 1;
				} catch (error) {
					// Contention may fail a read outright; it must never return a mixed value.
					expect(isBusyError(error), `unexpected read failure: ${String(error)}`).toBe(true);
				}
				await new Promise((resolveTick) => setImmediate(resolveTick));
			}

			expect(writerExited, "writer did not finish within the loop deadline").toBe(true);
			expect(await exited).toBe(0);
			expect(successfulReads).toBeGreaterThan(0);
			for (const stock of observed) {
				expect([BEFORE_STOCK, AFTER_STOCK], `observed mixed-baseline stock ${stock}`).toContain(stock);
			}
		} finally {
			await stopWriter(writer);
		}
	}, 40_000);
});
