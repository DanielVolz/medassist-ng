import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Client, createClient } from "@libsql/client";
import { eq, like } from "drizzle-orm";
import Fastify, { type FastifyInstance } from "fastify";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { asNeededIntakeEvents, doseTracking, medications } from "../db/schema.js";
import { documentationSchemaAjv } from "../utils/documentation-schema-keywords.js";
import type { Intake } from "../utils/scheduler-utils.js";

// Only auth is synthetic. The route, SQLite client, migrations and transaction helper are production code on a
// file-backed database, so rollback, visibility of uncommitted rows and the global connection behave for real.
vi.mock("../plugins/env.js", () => ({ env: { AUTH_ENABLED: true } }));
vi.mock("../plugins/auth.js", () => ({
	requireAuth: async () => undefined,
	getAnonymousUserId: () => 1,
	isReadOnlyApiKeyRequest: () => false,
}));

const USER_ID = 1;
const originalTimezone = process.env.TZ;
const intake = (start: string): Intake => ({
	usage: 1,
	every: 7,
	start,
	takenBy: null,
	intakeRemindersEnabled: false,
});
const OLD_START = "2025-10-17T08:00:00";
const NEW_START = "2025-10-18T08:00:00";
// Evaluated after the server time zone is set: the local-midnight form older versions wrote.
const canonicalId = (medId: number, day: number) => `${medId}-0-${Date.UTC(2025, 9, day)}`;
const legacyId = (medId: number, day: number) => `${medId}-0-${new Date(2025, 9, day).getTime()}`;

let app: FastifyInstance;
let client: Client;
let directory: string;
let productionDb: typeof import("../db/client.js");
let migration: typeof import("../services/dose-schedule-migration.js");

async function createMedication(): Promise<number> {
	const response = await app.inject({
		method: "POST",
		url: "/medications",
		payload: {
			name: "Migration Med",
			packCount: 1,
			blistersPerPack: 1,
			pillsPerBlister: 10,
			blisters: [{ usage: 1, every: 7, start: OLD_START }],
		},
	});
	expect(response.statusCode, response.body).toBe(200);
	return response.json().id;
}

type RowSpec = { doseId: string; state?: "taken" | "skipped"; note?: string; noteUpdatedAt?: number };

async function insertRow(medId: number, spec: RowSpec): Promise<number> {
	const skipped = spec.state === "skipped";
	const inserted = await client.execute({
		sql: "INSERT INTO dose_tracking (user_id, dose_id, dismissed, taken_at) VALUES (?, ?, ?, ?) RETURNING id",
		args: [USER_ID, spec.doseId, skipped ? 1 : 0, skipped ? 0 : 1_760_000_000],
	});
	const rowId = Number(inserted.rows[0].id);
	if (spec.note !== undefined) {
		await client.execute({
			sql: "INSERT INTO intake_journal (user_id, dose_tracking_id, medication_id, scheduled_for, note, updated_at) VALUES (?, ?, ?, 1760000000, ?, ?)",
			args: [USER_ID, rowId, medId, spec.note, spec.noteUpdatedAt ?? 1_760_000_000],
		});
	}
	return rowId;
}

async function readRows(medId: number) {
	const rows = await client.execute({
		sql: "SELECT d.id, d.dose_id, d.dismissed, j.note FROM dose_tracking d LEFT JOIN intake_journal j ON j.dose_tracking_id = d.id WHERE d.dose_id LIKE ? ORDER BY d.id",
		args: [`${medId}-%`],
	});
	return rows.rows.map((row) => ({
		id: Number(row.id),
		doseId: String(row.dose_id),
		dismissed: Number(row.dismissed),
		note: row.note === null ? null : String(row.note),
	}));
}

async function readStartJson(medId: number): Promise<string> {
	const result = await client.execute({ sql: "SELECT start_json FROM medications WHERE id = ?", args: [medId] });
	return String(result.rows[0].start_json);
}

function putSchedule(medId: number) {
	return app.inject({
		method: "PUT",
		url: `/medications/${medId}`,
		payload: { name: "Migration Med", blisters: [{ usage: 1, every: 7, start: NEW_START }] },
	});
}

describe("dose ID migration on schedule change", () => {
	beforeAll(async () => {
		directory = mkdtempSync(join(tmpdir(), "medassist-migration-"));
		vi.stubEnv("DATA_DIR", directory);
		vi.stubEnv("DOTENV_PATH", join(directory, "absent.env"));
		vi.stubEnv("AUTH_ENABLED", "false");
		productionDb = await import("../db/client.js");
		await productionDb.migrationsReady;
		migration = await import("../services/dose-schedule-migration.js");
		client = createClient({ url: `file:${join(directory, "medassist-ng.db")}` });
		app = Fastify({ logger: false, ajv: documentationSchemaAjv });
		app.addHook("onRequest", async (request) => {
			request.user = { id: USER_ID } as typeof request.user;
		});
		await app.register((await import("../routes/medications.js")).medicationRoutes);
		await app.ready();
	});
	beforeEach(async () => {
		process.env.TZ = "Europe/Berlin";
		await client.execute("DROP TRIGGER IF EXISTS fail_migration");
		await client.execute("DELETE FROM medications");
	});
	afterEach(() => {
		vi.restoreAllMocks();
		if (originalTimezone === undefined) delete process.env.TZ;
		else process.env.TZ = originalTimezone;
	});
	afterAll(async () => {
		await app?.close();
		client?.close();
		productionDb?.db.$client.close();
		vi.unstubAllEnvs();
		rmSync(directory, { recursive: true, force: true });
	});

	describe("atomicity with the schedule update", () => {
		it("rolls the schedule update and every earlier move back when the migration fails midway", async () => {
			const medId = await createMedication();
			const movedRowId = await insertRow(medId, { doseId: canonicalId(medId, 17) });
			await insertRow(medId, { doseId: legacyId(medId, 24), note: "legacy note" });
			await insertRow(medId, { doseId: canonicalId(medId, 24) });
			const startBefore = await readStartJson(medId);
			const rowsBefore = await readRows(medId);
			// The failure may only fire once the first group has moved, so the group order of the migration cannot
			// make this test pass without exercising a rollback of an earlier move.
			await client.execute(
				`CREATE TRIGGER fail_migration BEFORE DELETE ON dose_tracking
				WHEN EXISTS (SELECT 1 FROM dose_tracking WHERE id = ${movedRowId} AND dose_id = '${canonicalId(medId, 18)}')
				BEGIN SELECT RAISE(ABORT, 'synthetic failure'); END`
			);

			const response = await putSchedule(medId);

			expect(response.statusCode).toBe(500);
			// Drizzle wraps the SQLite error; the failing statement is the duplicate removal the trigger guards.
			expect(response.body).toContain("Failed query: delete from");
			expect(await readStartJson(medId)).toBe(startBefore);
			expect(await readRows(medId)).toEqual(rowsBefore);
			expect((await readRows(medId))[0]).toMatchObject({ id: movedRowId, doseId: canonicalId(medId, 17) });
		});

		it("commits the schedule update together with the migrated rows", async () => {
			const medId = await createMedication();
			await insertRow(medId, { doseId: canonicalId(medId, 17) });

			const response = await putSchedule(medId);

			expect(response.statusCode, response.body).toBe(200);
			expect(await readStartJson(medId)).toContain(NEW_START);
			expect((await readRows(medId)).map((row) => row.doseId)).toEqual([canonicalId(medId, 18)]);
		});

		it("rolls duplicate and journal reconciliation back together with the schedule update", async () => {
			const medId = await createMedication();
			await insertRow(medId, { doseId: legacyId(medId, 17), note: "newer note", noteUpdatedAt: 1_760_000_500 });
			await insertRow(medId, { doseId: canonicalId(medId, 17) });
			await insertRow(medId, { doseId: canonicalId(medId, 18), state: "skipped" });
			const rowsBefore = await readRows(medId);

			await expect(
				productionDb.withImmediateWriteTransaction(async (transactionDb) => {
					await transactionDb.update(medications).set({ name: "Renamed" }).where(eq(medications.id, medId));
					await migration.migrateDoseIdsForScheduleChange({
						database: transactionDb,
						userId: USER_ID,
						medicationId: medId,
						oldIntakes: [intake(OLD_START)],
						newIntakes: [intake(NEW_START)],
						log: { warn: vi.fn() },
					});
					const migratedRows = await transactionDb
						.select()
						.from(doseTracking)
						.where(like(doseTracking.doseId, `${medId}-%`));
					expect(migratedRows).toHaveLength(1);
					throw new Error("synthetic failure after the migration");
				})
			).rejects.toThrow("synthetic failure after the migration");

			expect(await readRows(medId)).toEqual(rowsBefore);
			const medication = await client.execute({ sql: "SELECT name FROM medications WHERE id = ?", args: [medId] });
			expect(medication.rows[0].name).toBe("Migration Med");
		});
	});

	describe("transaction handle", () => {
		it("sees an uncommitted as-needed anchor and leaves the move blocked by it", async () => {
			const medId = await createMedication();
			const sourceRowId = await insertRow(medId, { doseId: canonicalId(medId, 17) });
			const warn = vi.fn();

			await productionDb.withImmediateWriteTransaction(async (transactionDb) => {
				// Reserve the target ID for an unrelated as-needed event; nothing is committed yet.
				const [anchor] = await transactionDb
					.insert(doseTracking)
					.values({ userId: USER_ID, doseId: canonicalId(medId, 18), takenAt: new Date(), dismissed: false })
					.returning();
				await transactionDb.insert(asNeededIntakeEvents).values({
					eventId: "33333333-3333-4333-8333-333333333333",
					userId: USER_ID,
					medicationId: medId,
					doseTrackingId: anchor.id,
					idempotencyKeyHash: "c".repeat(64),
					requestFingerprint: "d".repeat(64),
					occurredAt: new Date(),
					recordedAt: new Date(),
					quantityMilli: 1000,
					quantityUnit: "pills",
				});

				await migration.migrateDoseIdsForScheduleChange({
					database: transactionDb,
					userId: USER_ID,
					medicationId: medId,
					oldIntakes: [intake(OLD_START)],
					newIntakes: [intake(NEW_START)],
					log: { warn },
				});
			});

			expect(warn).toHaveBeenCalledTimes(1);
			const rows = await readRows(medId);
			expect(rows.map((row) => row.doseId).sort()).toEqual([canonicalId(medId, 17), canonicalId(medId, 18)].sort());
			expect(rows.find((row) => row.id === sourceRowId)?.doseId).toBe(canonicalId(medId, 17));
		});

		it("runs every query of a full migration on the transaction handle, never on the global connection", async () => {
			const medId = await createMedication();
			// Duplicates with journal notes, a row at the target, an as-needed check and the cleanup before the new start.
			await insertRow(medId, { doseId: legacyId(medId, 17), note: "legacy note", noteUpdatedAt: 1_760_000_500 });
			await insertRow(medId, { doseId: canonicalId(medId, 17) });
			await insertRow(medId, { doseId: canonicalId(medId, 18), state: "skipped" });
			await insertRow(medId, { doseId: canonicalId(medId, 24) });
			await insertRow(medId, { doseId: canonicalId(medId, 3) });
			const globalExecute = vi.spyOn(productionDb.db.$client, "execute");
			const globalBatch = vi.spyOn(productionDb.db.$client, "batch");

			await productionDb.withImmediateWriteTransaction(async (transactionDb) => {
				await migration.migrateDoseIdsForScheduleChange({
					database: transactionDb,
					userId: USER_ID,
					medicationId: medId,
					oldIntakes: [intake(OLD_START)],
					newIntakes: [intake(NEW_START)],
					log: { warn: vi.fn() },
				});
			});

			expect(globalExecute).not.toHaveBeenCalled();
			expect(globalBatch).not.toHaveBeenCalled();
			// Control: the spy does observe queries on the global connection.
			await productionDb.db.select().from(doseTracking);
			expect(globalExecute).toHaveBeenCalledTimes(1);
			expect((await readRows(medId)).map((row) => row.doseId)).toEqual([
				canonicalId(medId, 18),
				canonicalId(medId, 25),
			]);
		});
	});

	describe("journal note of the final winner", () => {
		type Row = Omit<RowSpec, "doseId"> & { day: number; form: "canonical" | "legacy" };
		const cases: Array<[string, Row[], string | null]> = [
			[
				"a newer note of a removed source duplicate beats the older note of the migrating row when the target has none",
				[
					{ day: 17, form: "legacy", note: "newer note", noteUpdatedAt: 1_760_000_500 },
					{ day: 17, form: "canonical", note: "older note", noteUpdatedAt: 1_760_000_100 },
					{ day: 18, form: "canonical" },
				],
				"newer note",
			],
			[
				"the winner keeps its own note when the migrating row and a duplicate have newer ones",
				[
					{ day: 17, form: "legacy", note: "newer note", noteUpdatedAt: 1_760_000_500 },
					{ day: 17, form: "canonical", note: "older note", noteUpdatedAt: 1_760_000_100 },
					{ day: 18, form: "canonical", note: "target note", noteUpdatedAt: 1_700_000_000 },
				],
				"target note",
			],
			[
				"the migrating row keeps its own note when it wins over a skipped target with a newer note",
				[
					{ day: 17, form: "legacy", note: "newer note", noteUpdatedAt: 1_760_000_500 },
					{ day: 17, form: "canonical", note: "own note", noteUpdatedAt: 1_760_000_100 },
					{ day: 18, form: "canonical", state: "skipped", note: "skipped note", noteUpdatedAt: 1_760_000_900 },
				],
				"own note",
			],
			[
				"the newest note of any removed row moves to a winner without one, across source duplicates and the target",
				[
					{ day: 17, form: "legacy", note: "older note", noteUpdatedAt: 1_760_000_100 },
					{ day: 17, form: "canonical" },
					{ day: 18, form: "legacy", state: "skipped", note: "newest note", noteUpdatedAt: 1_760_000_900 },
				],
				"newest note",
			],
		];

		it.each(cases)("%s", async (_title, rowSpecs, expectedNote) => {
			const medId = await createMedication();
			for (const row of rowSpecs) {
				const doseId = row.form === "legacy" ? legacyId(medId, row.day) : canonicalId(medId, row.day);
				await insertRow(medId, { ...row, doseId });
			}

			const response = await putSchedule(medId);

			expect(response.statusCode, response.body).toBe(200);
			const rows = await readRows(medId);
			expect(rows).toHaveLength(1);
			expect(rows[0].doseId).toBe(canonicalId(medId, 18));
			expect(rows[0].note).toBe(expectedNote);
		});
	});

	describe("earliest start cleanup", () => {
		it("keeps all rows when a new start cannot be parsed", async () => {
			const medId = await createMedication();
			await insertRow(medId, { doseId: canonicalId(medId, 3) });

			await productionDb.withImmediateWriteTransaction(async (transactionDb) => {
				await migration.migrateDoseIdsForScheduleChange({
					database: transactionDb,
					userId: USER_ID,
					medicationId: medId,
					oldIntakes: [intake(OLD_START)],
					newIntakes: [intake("not-a-date")],
					log: { warn: vi.fn() },
				});
			});

			expect((await readRows(medId)).map((row) => row.doseId)).toEqual([canonicalId(medId, 3)]);
		});

		it("still removes rows before the earliest valid start when another start cannot be parsed", async () => {
			const medId = await createMedication();
			await insertRow(medId, { doseId: canonicalId(medId, 3) });
			await insertRow(medId, { doseId: canonicalId(medId, 20) });

			await productionDb.withImmediateWriteTransaction(async (transactionDb) => {
				await migration.migrateDoseIdsForScheduleChange({
					database: transactionDb,
					userId: USER_ID,
					medicationId: medId,
					oldIntakes: [intake(OLD_START)],
					newIntakes: [intake("not-a-date"), intake(NEW_START)],
					log: { warn: vi.fn() },
				});
			});

			expect((await readRows(medId)).map((row) => row.doseId)).toEqual([canonicalId(medId, 20)]);
		});
	});
});
