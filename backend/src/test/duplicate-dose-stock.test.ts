import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { migrate } from "drizzle-orm/libsql/migrator";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { runAlterMigrations } from "../db/migration-utils.js";

const { testClient, testDb } = vi.hoisted(() => {
	const { createClient } = require("@libsql/client");
	const { drizzle } = require("drizzle-orm/libsql");
	const client = createClient({ url: ":memory:" });
	return { testClient: client, testDb: drizzle(client) };
});

vi.mock("../db/client.js", () => ({
	db: testDb,
	migrationsReady: Promise.resolve(),
}));
vi.mock("../plugins/env.js", () => ({
	env: { AUTH_ENABLED: false, OIDC_ENABLED: false, OIDC_PROVIDER_NAME: "SSO", NODE_ENV: "test" },
}));

import { doseTracking, medications } from "../db/schema.js";
import { buildSharedMedicationOverview } from "../services/coverage.js";
import { isDoseOutOfStock } from "../services/dose-tracking-service.js";
import { calculatePlannerDemandRows } from "../services/planner-demand.js";
import { getMedicationsNeedingReminderForTests } from "../services/reminder-scheduler.js";

const migrationsFolder = resolve(dirname(fileURLToPath(import.meta.url)), "../../drizzle");
const originalTimezone = process.env.TZ;

const MEDICATION_ID = 1;
// The schedule starts far in the future, so automatic mode consumes only doses taken ahead of time.
const canonicalDoseId = (day: number) => `${MEDICATION_ID}-0-${Date.UTC(2099, 0, day)}`;
// Evaluated on a non-UTC server, where older versions wrote local midnight instead of the canonical key.
const legacyDoseId = (day: number) => `${MEDICATION_ID}-0-${new Date(2099, 0, day).getTime()}`;

async function insertMedication(options: { looseTablets: number; every?: number; start?: string }) {
	const start = options.start ?? "2099-01-01T08:00:00";
	await testClient.execute({
		sql: `INSERT INTO medications (
			id, user_id, name, taken_by_json, medication_form, package_type,
			pack_count, blisters_per_pack, pills_per_blister, loose_tablets, stock_adjustment,
			usage_json, every_json, start_json, intakes_json, intake_reminders_enabled
		) VALUES (?, 1, 'Duplicate dose medication', '[]', 'tablet', 'blister', 0, 1, 10, ?, 0, '[1]', ?, ?, ?, 0)`,
		args: [
			MEDICATION_ID,
			options.looseTablets,
			JSON.stringify([options.every ?? 1]),
			JSON.stringify([start]),
			JSON.stringify([{ usage: 1, every: options.every ?? 1, start, takenBy: null, intakeRemindersEnabled: false }]),
		],
	});
}

async function insertTakenDose(doseId: string) {
	await testClient.execute({
		sql: "INSERT INTO dose_tracking (user_id, dose_id, taken_at, dismissed) VALUES (1, ?, 1767340800, 0)",
		args: [doseId],
	});
}

async function insertBothForms(day: number) {
	await insertTakenDose(legacyDoseId(day));
	await insertTakenDose(canonicalDoseId(day));
}

async function setStockMode(mode: "automatic" | "manual") {
	await testClient.execute({
		sql: "INSERT INTO user_settings (user_id, stock_calculation_mode, language) VALUES (1, ?, 'en')",
		args: [mode],
	});
}

describe("a dose stored under the legacy and the canonical ID consumes stock once", () => {
	beforeAll(async () => {
		await migrate(testDb, { migrationsFolder });
		await runAlterMigrations(testClient);
	});

	beforeEach(async () => {
		process.env.TZ = "Europe/Berlin";
		for (const table of ["dose_tracking", "medications", "user_settings", "users"]) {
			await testClient.execute(`DELETE FROM ${table}`);
		}
		await testClient.execute("INSERT INTO users (id, username) VALUES (1, 'owner')");
	});

	afterEach(() => {
		if (originalTimezone === undefined) delete process.env.TZ;
		else process.env.TZ = originalTimezone;
	});

	afterAll(() => testClient.close());

	it("uses distinct ID forms on this server", () => {
		expect(legacyDoseId(5)).not.toBe(canonicalDoseId(5));
	});

	describe.each(["automatic", "manual"] as const)("in %s mode", (mode) => {
		beforeEach(async () => {
			await setStockMode(mode);
			await insertMedication({ looseTablets: 10 });
		});

		async function readStock() {
			const [medication] = await testDb.select().from(medications);
			const doses = await testDb.select().from(doseTracking);
			const overview = buildSharedMedicationOverview({
				medications: [medication],
				doses,
				thresholdDays: 30,
				stockCalculationMode: mode,
			});
			const [plannerRow] = await calculatePlannerDemandRows({
				userId: 1,
				startDate: new Date("2099-01-10T00:00:00.000Z"),
				endDate: new Date("2099-01-12T00:00:00.000Z"),
				now: new Date("2098-12-20T12:00:00.000Z"),
			});
			const reminderRows = await getMedicationsNeedingReminderForTests(1, 7, 365, "en-US", mode);
			return {
				planner: plannerRow.currentPills,
				overview: overview[0].currentStock,
				reminder: reminderRows[0]?.medsLeft,
			};
		}

		it("keeps the stock of a dose stored under one form", async () => {
			await insertTakenDose(legacyDoseId(5));

			expect(await readStock()).toEqual({ planner: 9, overview: 9, reminder: 9 });
		});

		it("counts a dose taken under both forms once in the planner, shared overview and reminder check", async () => {
			await insertBothForms(5);

			expect(await readStock()).toEqual({ planner: 9, overview: 9, reminder: 9 });
		});

		it("still counts different doses separately", async () => {
			await insertBothForms(5);
			await insertBothForms(6);

			expect(await readStock()).toEqual({ planner: 8, overview: 8, reminder: 8 });
		});
	});

	describe("the out-of-stock gate of a dose", () => {
		// Every 30 days the schedule has consumed only its first occurrence before day 6; automatic mode adds the
		// dose taken ahead of time, so two pills must remain before the gate trips.
		it.each([
			{ mode: "automatic", looseTablets: 3 },
			{ mode: "manual", looseTablets: 2 },
		] as const)("does not block a dose behind a dose taken under both forms in $mode mode", async (scenario) => {
			await setStockMode(scenario.mode);
			await insertMedication({ looseTablets: scenario.looseTablets, every: 30 });
			await insertBothForms(5);

			expect(await isDoseOutOfStock({ userId: 1, doseId: canonicalDoseId(6) })).toBe(false);
		});

		it("blocks a dose when the single counted dose exhausts the stock", async () => {
			await setStockMode("manual");
			await insertMedication({ looseTablets: 1, every: 30 });
			await insertBothForms(5);

			expect(await isDoseOutOfStock({ userId: 1, doseId: canonicalDoseId(6) })).toBe(true);
		});
	});
});
