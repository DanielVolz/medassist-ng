import type { FastifyInstance } from "fastify";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { buildTestApp, closeTestApp } from "./setup.js";

const { testClient, testDb, mockedEnv } = vi.hoisted(() => {
	const { createClient } = require("@libsql/client");
	const { drizzle } = require("drizzle-orm/libsql");
	const client = createClient({ url: ":memory:" });

	return {
		testClient: client,
		testDb: drizzle(client),
		mockedEnv: Object.fromEntries([
			["AUTH_ENABLED", true],
			["REGISTRATION_ENABLED", true],
			["FORM_LOGIN_ENABLED", true],
			["OIDC_ENABLED", false],
			["OIDC_PROVIDER_NAME", "SSO"],
			["NODE_ENV", "test"],
			["LOG_LEVEL", "silent"],
			["PORT", 3000],
			["CORS_ORIGINS", "*"],
			["JWT_SECRET", "test-jwt-secret"],
			["REFRESH_SECRET", "test-refresh-secret"],
			["COOKIE_SECRET", "test-cookie-secret"],
			["ACCESS_TOKEN_TTL_MINUTES", 15],
			["REFRESH_TOKEN_TTL_DAYS", 7],
			["OPENAPI_DOCS_ENABLED", false],
		]),
	};
});

vi.mock("../db/client.js", () => ({
	db: testDb,
	migrationsReady: Promise.resolve(),
	withImmediateWriteTransaction: async <T>(operation: (transactionDb: typeof testDb) => Promise<T>): Promise<T> =>
		operation(testDb),
}));

vi.mock("../plugins/env.js", () => ({ env: mockedEnv }));

const { doseRoutes } = await import("../routes/doses.js");

async function clearTables() {
	await testClient.execute("DELETE FROM intake_journal");
	await testClient.execute("DELETE FROM as_needed_intake_events");
	await testClient.execute("DELETE FROM dose_tracking");
	await testClient.execute("DELETE FROM share_tokens");
	await testClient.execute("DELETE FROM api_keys");
	await testClient.execute("DELETE FROM refresh_tokens");
	await testClient.execute("DELETE FROM medications");
	await testClient.execute("DELETE FROM user_settings");
	await testClient.execute("DELETE FROM users");
}

async function insertActiveAsNeededEffect(
	userId: number,
	medicationId: number,
	effectMilli: number,
	doseId = `as-needed:dose-guard-${medicationId}`
) {
	const anchor = await testClient.execute({
		sql: "INSERT INTO dose_tracking (user_id, dose_id) VALUES (?, ?) RETURNING id",
		args: [userId, doseId],
	});
	await testClient.execute({
		sql: "INSERT INTO as_needed_intake_events (event_id, user_id, medication_id, dose_tracking_id, idempotency_key_hash, request_fingerprint, occurred_at, recorded_at, quantity_milli, quantity_unit, stock_effect_milli) VALUES (?, ?, ?, ?, 'key', 'fingerprint', 1, 1, ?, 'pills', ?)",
		args: [
			`dose-guard-event-${medicationId}`,
			userId,
			medicationId,
			Number(anchor.rows[0].id),
			effectMilli,
			effectMilli,
		],
	});
}

async function createUser(username: string) {
	const result = await testClient.execute({
		sql: "INSERT INTO users (username, auth_provider, is_active) VALUES (?, 'local', 1) RETURNING id",
		args: [username],
	});

	return Number(result.rows[0].id);
}

async function insertMedication(options: {
	id: number;
	userId: number;
	takenBy?: string[];
	packCount?: number;
	looseTablets?: number;
	start?: string;
}) {
	const intakeStart = options.start ?? "2025-01-01T08:00:00.000Z";
	const takenBy = options.takenBy ?? [];
	const intakeTakenBy = takenBy[0] ?? null;
	await testClient.execute({
		sql: `INSERT INTO medications (
			id, user_id, name, taken_by_json, medication_form, package_type,
			pack_count, blisters_per_pack, pills_per_blister, loose_tablets, stock_adjustment,
			usage_json, every_json, start_json, intakes_json, intake_reminders_enabled
		) VALUES (?, ?, 'Test Medication', ?, 'tablet', 'blister', ?, 1, 10, ?, 0, '[1]', '[1]', ?, ?, 0)`,
		args: [
			options.id,
			options.userId,
			JSON.stringify(takenBy),
			options.packCount ?? 1,
			options.looseTablets ?? 0,
			intakeStart,
			JSON.stringify([
				{
					usage: 1,
					every: 1,
					start: intakeStart,
					takenBy: intakeTakenBy,
					intakeRemindersEnabled: false,
				},
			]),
		],
	});
}

async function insertUserSettings(userId: number, stockCalculationMode: "automatic" | "manual" = "automatic") {
	await testClient.execute({
		sql: "INSERT INTO user_settings (user_id, stock_calculation_mode) VALUES (?, ?)",
		args: [userId, stockCalculationMode],
	});
}

async function _insertShareToken(
	userId: number,
	token: string,
	takenBy: string,
	allowJournalNotes = false,
	allowMarkTaken = true
) {
	await testClient.execute({
		sql: "INSERT INTO share_tokens (user_id, token, taken_by, schedule_days, allow_journal_notes, allow_mark_taken) VALUES (?, ?, ?, 30, ?, ?)",
		args: [userId, token, takenBy, allowJournalNotes ? 1 : 0, allowMarkTaken ? 1 : 0],
	});
}

function buildLocalDoseStart(hours = 8): string {
	const start = new Date();
	start.setHours(hours, 0, 0, 0);
	const year = start.getFullYear();
	const month = String(start.getMonth() + 1).padStart(2, "0");
	const day = String(start.getDate()).padStart(2, "0");
	const hour = String(start.getHours()).padStart(2, "0");

	return `${year}-${month}-${day}T${hour}:00:00.000`;
}

function buildFutureDoseId(medicationId = 1): string {
	const future = new Date();
	future.setDate(future.getDate() + 1);
	future.setHours(0, 0, 0, 0);
	return `${medicationId}-0-${future.getTime()}`;
}

async function buildSessionCookie(app: FastifyInstance, userId: number, username: string) {
	const token = await app.jwt.sign({ sub: userId, username });
	return `access_token=${token}`;
}

async function insertDose(options: {
	userId: number;
	doseId: string;
	markedBy?: string | null;
	dismissed?: boolean;
	takenAt?: number | null;
	takenSource?: "manual" | "automatic" | "notification";
}) {
	await testClient.execute({
		sql: `INSERT INTO dose_tracking (user_id, dose_id, marked_by, dismissed, taken_at, taken_source)
		      VALUES (?, ?, ?, ?, ?, ?)`,
		args: [
			options.userId,
			options.doseId,
			options.markedBy ?? null,
			options.dismissed ? 1 : 0,
			options.takenAt === undefined ? Math.floor(Date.now() / 1000) : (options.takenAt ?? 0),
			options.takenSource ?? "manual",
		],
	});
}

describe("Dose Tracking API", () => {
	let app: FastifyInstance;
	let userId: number;
	let cookieHeader: string;

	beforeAll(async () => {
		const context = await buildTestApp({ client: testClient });
		app = context.app;
		await app.register(doseRoutes);
		await app.ready();
	});

	afterAll(async () => {
		await closeTestApp({ app, db: testDb, client: testClient });
	});

	beforeEach(async () => {
		await clearTables();
		userId = await createUser("dose-test-user");
		cookieHeader = await buildSessionCookie(app, userId, "dose-test-user");
	});

	describe("POST /doses/taken", () => {
		it("marks a dose as taken", async () => {
			const doseId = "1-0-1735344000000";

			const response = await app.inject({
				method: "POST",
				url: "/doses/taken",
				headers: { cookie: cookieHeader },
				payload: { doseId },
			});

			expect(response.statusCode).toBe(200);
			expect(response.json()).toEqual({ success: true });

			const result = await testClient.execute({
				sql: "SELECT dose_id, marked_by, taken_source FROM dose_tracking WHERE user_id = ? AND dose_id = ?",
				args: [userId, doseId],
			});
			expect(result.rows).toEqual([
				expect.objectContaining({ dose_id: doseId, marked_by: null, taken_source: "manual" }),
			]);
		});

		it("returns an idempotent response when the dose is already marked", async () => {
			const doseId = "1-0-1735344000000";
			await insertDose({ userId, doseId });

			const response = await app.inject({
				method: "POST",
				url: "/doses/taken",
				headers: { cookie: cookieHeader },
				payload: { doseId },
			});

			expect(response.statusCode).toBe(200);
			expect(response.json()).toEqual({ success: true, message: "Already marked" });

			const countResult = await testClient.execute({
				sql: "SELECT COUNT(*) AS count FROM dose_tracking WHERE user_id = ? AND dose_id = ?",
				args: [userId, doseId],
			});
			expect(Number(countResult.rows[0].count)).toBe(1);
		});

		it("keeps one row when the same dose is marked twice through the API", async () => {
			const doseId = "1-0-1735344000000";

			const firstResponse = await app.inject({
				method: "POST",
				url: "/doses/taken",
				headers: { cookie: cookieHeader },
				payload: { doseId },
			});
			const secondResponse = await app.inject({
				method: "POST",
				url: "/doses/taken",
				headers: { cookie: cookieHeader },
				payload: { doseId },
			});

			expect(firstResponse.statusCode).toBe(200);
			expect(firstResponse.json()).toEqual({ success: true });
			expect(secondResponse.statusCode).toBe(200);
			expect(secondResponse.json()).toEqual({ success: true, message: "Already marked" });

			const countResult = await testClient.execute({
				sql: "SELECT COUNT(*) AS count FROM dose_tracking WHERE user_id = ? AND dose_id = ?",
				args: [userId, doseId],
			});
			expect(Number(countResult.rows[0].count)).toBe(1);
		});

		it("rejects requests without a doseId", async () => {
			const response = await app.inject({
				method: "POST",
				url: "/doses/taken",
				headers: { cookie: cookieHeader },
				payload: {},
			});

			expect(response.statusCode).toBe(400);
			expect(response.json()).toEqual({ error: "Required" });
		});

		it("rejects future doses before stock checks or tracking changes", async () => {
			const doseId = buildFutureDoseId();

			const response = await app.inject({
				method: "POST",
				url: "/doses/taken",
				headers: { cookie: cookieHeader },
				payload: { doseId },
			});

			expect(response.statusCode).toBe(409);
			expect(response.json()).toEqual({
				error: "Future doses cannot be marked as taken",
				code: "FUTURE_DOSE",
			});

			const result = await testClient.execute({
				sql: "SELECT COUNT(*) AS count FROM dose_tracking WHERE user_id = ? AND dose_id = ?",
				args: [userId, doseId],
			});
			expect(Number(result.rows[0].count)).toBe(0);
		});

		it("accepts dose IDs with a person suffix and special characters", async () => {
			const doseId = "5-0-1735344000000-Max Müller";

			const response = await app.inject({
				method: "POST",
				url: "/doses/taken",
				headers: { cookie: cookieHeader },
				payload: { doseId },
			});

			expect(response.statusCode).toBe(200);

			const getResponse = await app.inject({
				method: "GET",
				url: "/doses/taken",
				headers: { cookie: cookieHeader },
			});

			expect(getResponse.statusCode).toBe(200);
			expect(getResponse.json().doses[0].doseId).toBe(doseId);
		});

		it("rejects taking a dose when the medication is out of stock", async () => {
			await insertMedication({ id: 5, userId, packCount: 0, looseTablets: 0 });
			await insertUserSettings(userId, "automatic");

			const response = await app.inject({
				method: "POST",
				url: "/doses/taken",
				headers: { cookie: cookieHeader },
				payload: { doseId: "5-0-1735344000000" },
			});

			expect(response.statusCode).toBe(409);
			expect(response.json()).toEqual({ error: "Medication is out of stock", code: "OUT_OF_STOCK" });
		});

		it("rejects taking a scheduled dose when an active owner as-needed effect consumes the remaining stock", async () => {
			await insertMedication({ id: 7, userId, packCount: 0, looseTablets: 1 });
			await insertUserSettings(userId, "manual");
			await insertActiveAsNeededEffect(userId, 7, 1000);
			const response = await app.inject({
				method: "POST",
				url: "/doses/taken",
				headers: { cookie: cookieHeader },
				payload: { doseId: "7-0-1735344000000" },
			});
			expect(response.json()).toEqual({ error: "Medication is out of stock", code: "OUT_OF_STOCK" });
		});

		it("allows taking a historical dose when stock existed at that occurrence", async () => {
			await insertMedication({
				id: 6,
				userId,
				packCount: 1,
				looseTablets: 0,
				start: "2025-01-01T08:00:00.000Z",
			});
			await insertUserSettings(userId, "automatic");

			const historicalDoseId = "6-0-1736064000000";
			const response = await app.inject({
				method: "POST",
				url: "/doses/taken",
				headers: { cookie: cookieHeader },
				payload: { doseId: historicalDoseId },
			});

			expect(response.statusCode).toBe(200);
			expect(response.json()).toEqual({ success: true });
		});
	});

	describe("GET /doses/taken", () => {
		it("returns an empty array when no doses were taken", async () => {
			const response = await app.inject({
				method: "GET",
				url: "/doses/taken",
				headers: { cookie: cookieHeader },
			});

			expect(response.statusCode).toBe(200);
			expect(response.json()).toEqual({ doses: [] });
		});

		it("returns only the authenticated user's taken doses with metadata", async () => {
			const otherUserId = await createUser("dose-other-user");
			await insertDose({
				userId,
				doseId: "1-0-1735344000000",
				markedBy: "Daniel",
				takenSource: "automatic",
			});
			await insertDose({ userId, doseId: "1-0-1735430400000" });
			await insertDose({ userId: otherUserId, doseId: "9-0-1735516800000" });

			const response = await app.inject({
				method: "GET",
				url: "/doses/taken",
				headers: { cookie: cookieHeader },
			});

			expect(response.statusCode).toBe(200);
			const data = response.json();
			expect(data.doses).toHaveLength(2);
			expect(data.doses.map((dose: { doseId: string }) => dose.doseId).sort()).toEqual([
				"1-0-1735344000000",
				"1-0-1735430400000",
			]);
			expect(data.doses).toEqual(
				expect.arrayContaining([
					expect.objectContaining({ markedBy: "Daniel", takenSource: "automatic" }),
					expect.objectContaining({ markedBy: null, takenSource: "manual" }),
				])
			);
		});

		it("filters a companion anchor even when its ID looks scheduled, while preserving ordinary rows", async () => {
			const scheduledLookingAnchor = "1-0-1735344000000";
			const ordinaryScheduledDose = "1-0-1735430400000";
			await insertMedication({ id: 1, userId });
			await insertActiveAsNeededEffect(userId, 1, 1000, scheduledLookingAnchor);
			await insertDose({ userId, doseId: ordinaryScheduledDose });

			const response = await app.inject({
				method: "GET",
				url: "/doses/taken",
				headers: { cookie: cookieHeader },
			});

			expect(response.statusCode).toBe(200);
			expect(response.json()).toEqual({ doses: [expect.objectContaining({ doseId: ordinaryScheduledDose })] });
		});
		describe("legacy and canonical rows of one dose", () => {
			const originalTimezone = process.env.TZ;
			// A non-UTC server time zone gives the dose a distinct legacy form.
			const canonicalDoseId = `1-0-${Date.UTC(2025, 2, 10)}`;
			let legacyDoseId: string;

			beforeEach(() => {
				process.env.TZ = "Europe/Berlin";
				legacyDoseId = `1-0-${new Date(2025, 2, 10).getTime()}`;
			});

			afterEach(() => {
				if (originalTimezone === undefined) delete process.env.TZ;
				else process.env.TZ = originalTimezone;
			});

			async function listTaken() {
				const response = await app.inject({ method: "GET", url: "/doses/taken", headers: { cookie: cookieHeader } });
				expect(response.statusCode, response.body).toBe(200);
				return response.json().doses as { doseId: string; dismissed: boolean }[];
			}

			it("returns one row for a dose stored under both ID forms, taken before skipped", async () => {
				await insertDose({ userId, doseId: canonicalDoseId, dismissed: true });
				await insertDose({ userId, doseId: legacyDoseId });

				expect(await listTaken()).toEqual([expect.objectContaining({ doseId: legacyDoseId, dismissed: false })]);
			});

			it("returns the canonical row when both rows are taken", async () => {
				await insertDose({ userId, doseId: legacyDoseId });
				await insertDose({ userId, doseId: canonicalDoseId });

				expect(await listTaken()).toEqual([expect.objectContaining({ doseId: canonicalDoseId, dismissed: false })]);
			});

			it("returns the canonical row when both rows are skipped", async () => {
				await insertDose({ userId, doseId: legacyDoseId, dismissed: true });
				await insertDose({ userId, doseId: canonicalDoseId, dismissed: true });

				expect(await listTaken()).toEqual([expect.objectContaining({ doseId: canonicalDoseId, dismissed: true })]);
			});

			it("keeps a dose of another day and does not merge rows of another user", async () => {
				const otherUserId = await createUser("dose-collapse-other");
				await insertDose({ userId, doseId: canonicalDoseId });
				await insertDose({ userId, doseId: `1-0-${Date.UTC(2025, 2, 11)}` });
				await insertDose({ userId: otherUserId, doseId: legacyDoseId });

				const doses = await listTaken();

				expect(doses.map((dose) => dose.doseId).sort()).toEqual([canonicalDoseId, `1-0-${Date.UTC(2025, 2, 11)}`]);
			});
		});
	});

	describe("DELETE /doses/taken/:doseId", () => {
		it("unmarks an existing dose", async () => {
			const doseId = "1-0-1735344000000";
			await insertDose({ userId, doseId });

			const response = await app.inject({
				method: "DELETE",
				url: `/doses/taken/${encodeURIComponent(doseId)}`,
				headers: { cookie: cookieHeader },
			});

			expect(response.statusCode).toBe(200);
			expect(response.json()).toEqual({ success: true });

			const countResult = await testClient.execute({
				sql: "SELECT COUNT(*) AS count FROM dose_tracking WHERE user_id = ? AND dose_id = ?",
				args: [userId, doseId],
			});
			expect(Number(countResult.rows[0].count)).toBe(0);
		});

		it("keeps the record when the dose is dismissed", async () => {
			const doseId = "1-0-1735344000000";
			await insertDose({ userId, doseId, dismissed: true });

			const response = await app.inject({
				method: "DELETE",
				url: `/doses/taken/${encodeURIComponent(doseId)}`,
				headers: { cookie: cookieHeader },
			});

			expect(response.statusCode).toBe(200);

			const result = await testClient.execute({
				sql: "SELECT dose_id, dismissed FROM dose_tracking WHERE user_id = ? AND dose_id = ?",
				args: [userId, doseId],
			});
			expect(result.rows).toEqual([expect.objectContaining({ dose_id: doseId, dismissed: 1 })]);
		});

		it("still succeeds when the dose does not exist", async () => {
			const response = await app.inject({
				method: "DELETE",
				url: "/doses/taken/nonexistent-dose-id",
				headers: { cookie: cookieHeader },
			});

			expect(response.statusCode).toBe(200);
			expect(response.json()).toEqual({ success: true });
		});

		it("rejects a companion anchor without mutating its journal row", async () => {
			const anchorDoseId = "1-0-1735344000000";
			await insertMedication({ id: 1, userId });
			await insertActiveAsNeededEffect(userId, 1, 1000, anchorDoseId);

			for (const request of [
				{ method: "POST", url: "/doses/taken", payload: { doseId: anchorDoseId } },
				{ method: "POST", url: "/doses/skip", payload: { doseId: anchorDoseId } },
				{ method: "POST", url: "/doses/dismiss", payload: { doseIds: [anchorDoseId] } },
				{ method: "DELETE", url: `/doses/taken/${encodeURIComponent(anchorDoseId)}` },
				{ method: "DELETE", url: `/doses/skip/${encodeURIComponent(anchorDoseId)}` },
			] as const) {
				const response = await app.inject({ ...request, headers: { cookie: cookieHeader } });
				expect(response.statusCode).toBe(400);
				expect(response.json()).toMatchObject({ code: "INVALID_DOSE" });
			}

			const rows = await testClient.execute({
				sql: "SELECT dismissed FROM dose_tracking WHERE user_id = ? AND dose_id = ?",
				args: [userId, anchorDoseId],
			});
			expect(rows.rows).toEqual([expect.objectContaining({ dismissed: 0 })]);
		});
	});

	describe("POST /doses/dismiss", () => {
		it("dismisses multiple doses", async () => {
			const response = await app.inject({
				method: "POST",
				url: "/doses/dismiss",
				headers: { cookie: cookieHeader },
				payload: { doseIds: ["1-0-1735344000000", "1-0-1735430400000"] },
			});

			expect(response.statusCode).toBe(200);
			expect(response.json()).toEqual({ success: true, dismissedCount: 2 });

			const result = await testClient.execute({
				sql: "SELECT COUNT(*) AS count FROM dose_tracking WHERE user_id = ? AND dismissed = 1",
				args: [userId],
			});
			expect(Number(result.rows[0].count)).toBe(2);
		});

		it("does not double-count already dismissed doses", async () => {
			const doseId = "1-0-1735344000000";
			await insertDose({ userId, doseId, dismissed: true });

			const response = await app.inject({
				method: "POST",
				url: "/doses/dismiss",
				headers: { cookie: cookieHeader },
				payload: { doseIds: [doseId] },
			});

			expect(response.statusCode).toBe(200);
			expect(response.json()).toEqual({ success: true, dismissedCount: 0 });
		});

		it("converts a taken dose into a dismissed one", async () => {
			const doseId = "1-0-1735344000000";
			await insertDose({ userId, doseId, dismissed: false });

			const response = await app.inject({
				method: "POST",
				url: "/doses/dismiss",
				headers: { cookie: cookieHeader },
				payload: { doseIds: [doseId] },
			});

			expect(response.statusCode).toBe(200);
			expect(response.json()).toEqual({ success: true, dismissedCount: 1 });

			const result = await testClient.execute({
				sql: "SELECT dismissed FROM dose_tracking WHERE user_id = ? AND dose_id = ?",
				args: [userId, doseId],
			});
			expect(result.rows).toEqual([expect.objectContaining({ dismissed: 1 })]);
		});

		it("rejects missing or empty doseIds", async () => {
			const emptyResponse = await app.inject({
				method: "POST",
				url: "/doses/dismiss",
				headers: { cookie: cookieHeader },
				payload: { doseIds: [] },
			});

			expect(emptyResponse.statusCode).toBe(400);
			expect(emptyResponse.json()).toEqual({ error: "At least one doseId is required" });

			const missingResponse = await app.inject({
				method: "POST",
				url: "/doses/dismiss",
				headers: { cookie: cookieHeader },
				payload: {},
			});

			expect(missingResponse.statusCode).toBe(400);
			expect(missingResponse.json()).toEqual({ error: "Required" });
		});

		it("rejects future doses instead of dismissing them", async () => {
			const doseId = buildFutureDoseId();

			const response = await app.inject({
				method: "POST",
				url: "/doses/dismiss",
				headers: { cookie: cookieHeader },
				payload: { doseIds: [doseId] },
			});

			expect(response.statusCode).toBe(409);
			expect(response.json()).toEqual({
				error: "Future doses cannot be skipped",
				code: "FUTURE_DOSE",
			});

			const result = await testClient.execute({
				sql: "SELECT COUNT(*) AS count FROM dose_tracking WHERE user_id = ? AND dose_id = ?",
				args: [userId, doseId],
			});
			expect(Number(result.rows[0].count)).toBe(0);
		});
	});

	describe("single-dose skip routes", () => {
		const concurrentDoseSkipTitle =
			"handles concurrent and repeated %s skips without duplicates or lost taken metadata";
		it.each(["owner", "shared", "dismiss"])(concurrentDoseSkipTitle, async (route) => {
			const start = buildLocalDoseStart();
			await insertMedication({ id: 6, userId, takenBy: ["Max"], start });
			await _insertShareToken(userId, "aaaaaaaaaaaaaaaa", "Max");
			const doseId = `6-0-${new Date(start).getTime()}-Max`;
			const ownerPath = route === "dismiss" ? "/doses/dismiss" : "/doses/skip";
			const request = {
				method: "POST" as const,
				url: route === "shared" ? "/share/aaaaaaaaaaaaaaaa/doses/skip" : ownerPath,
				headers: { cookie: cookieHeader },
				payload: route === "dismiss" ? { doseIds: [doseId] } : { doseId },
			};
			for (const taken of [false, true]) {
				await testClient.execute("DELETE FROM dose_tracking");
				if (taken) await insertDose({ userId, doseId, markedBy: "Max", takenAt: 123, takenSource: "notification" });
				let arrivals = 0;
				let release!: () => void;
				const barrier = new Promise<void>((resolve) => {
					release = resolve;
				});
				const execute = testClient.execute.bind(testClient);
				const spy = vi.spyOn(testClient, "execute").mockImplementation(async (query: unknown) => {
					const sql = typeof query === "string" ? query : (query as { sql: string }).sql;
					const write = taken ? /^update "dose_tracking"/i : /^insert into "dose_tracking"/i;
					if (write.test(sql) && arrivals < 2) {
						if (++arrivals === 2) release();
						await barrier;
					}
					return execute(query);
				});
				try {
					const responses = await Promise.all([app.inject(request), app.inject(request)]);
					expect(arrivals).toBe(2);
					expect(responses.map((response) => response.statusCode)).toEqual([200, 200]);
					const changed = route === "dismiss" ? { success: true, dismissedCount: 1 } : { success: true };
					const repeated =
						route === "dismiss" ? { success: true, dismissedCount: 0 } : { success: true, message: "Already skipped" };
					expect(responses.map((response) => response.json())).toEqual(expect.arrayContaining([changed, repeated]));
					expect((await app.inject(request)).json()).toEqual(repeated);
					const rows = await testClient.execute({
						sql: "SELECT dismissed, taken_at, marked_by, taken_source FROM dose_tracking WHERE user_id = ? AND dose_id = ?",
						args: [userId, doseId],
					});
					expect(rows.rows).toEqual([
						{
							dismissed: 1,
							taken_at: taken ? 123 : 0,
							marked_by: taken ? "Max" : null,
							taken_source: taken ? "notification" : "manual",
						},
					]);
				} finally {
					release();
					spy.mockRestore();
				}
			}
		});

		it("marks a single owner dose as skipped through the frontend route", async () => {
			const doseId = "1-0-1735344000000";

			const response = await app.inject({
				method: "POST",
				url: "/doses/skip",
				headers: { cookie: cookieHeader },
				payload: { doseId },
			});

			expect(response.statusCode).toBe(200);
			expect(response.json()).toEqual({ success: true });

			const result = await testClient.execute({
				sql: "SELECT dose_id, marked_by, dismissed FROM dose_tracking WHERE user_id = ? AND dose_id = ?",
				args: [userId, doseId],
			});
			expect(result.rows).toEqual([expect.objectContaining({ dose_id: doseId, marked_by: null, dismissed: 1 })]);
		});

		it("rejects future doses instead of marking them skipped", async () => {
			const doseId = buildFutureDoseId();

			const response = await app.inject({
				method: "POST",
				url: "/doses/skip",
				headers: { cookie: cookieHeader },
				payload: { doseId },
			});

			expect(response.statusCode).toBe(409);
			expect(response.json()).toEqual({
				error: "Future doses cannot be skipped",
				code: "FUTURE_DOSE",
			});

			const result = await testClient.execute({
				sql: "SELECT COUNT(*) AS count FROM dose_tracking WHERE user_id = ? AND dose_id = ?",
				args: [userId, doseId],
			});
			expect(Number(result.rows[0].count)).toBe(0);
		});

		it("undoes a skipped-only owner dose through the frontend route", async () => {
			const doseId = "1-0-1735344000000";
			await insertDose({ userId, doseId, dismissed: true, takenAt: null });

			const response = await app.inject({
				method: "DELETE",
				url: `/doses/skip/${encodeURIComponent(doseId)}`,
				headers: { cookie: cookieHeader },
			});

			expect(response.statusCode).toBe(200);
			expect(response.json()).toEqual({ success: true });

			const result = await testClient.execute({
				sql: "SELECT COUNT(*) AS count FROM dose_tracking WHERE user_id = ? AND dose_id = ?",
				args: [userId, doseId],
			});
			expect(Number(result.rows[0].count)).toBe(0);
		});
	});

	describe("DELETE /doses/dismiss", () => {
		it("clears dismissed-only records and removes the dismissed flag from taken doses", async () => {
			await insertDose({ userId, doseId: "1-0-1735344000000", dismissed: true, takenAt: null });
			await insertDose({ userId, doseId: "1-0-1735430400000", dismissed: true, markedBy: "Daniel" });

			const response = await app.inject({
				method: "DELETE",
				url: "/doses/dismiss",
				headers: { cookie: cookieHeader },
			});

			expect(response.statusCode).toBe(200);
			expect(response.json()).toEqual({ success: true, clearedCount: 2 });

			const rows = await testClient.execute({
				sql: "SELECT dose_id, dismissed, marked_by FROM dose_tracking WHERE user_id = ? ORDER BY dose_id ASC",
				args: [userId],
			});
			expect(rows.rows).toEqual([
				expect.objectContaining({ dose_id: "1-0-1735430400000", dismissed: 0, marked_by: "Daniel" }),
			]);
		});
	});

	describe("shared single-dose skip routes", () => {
		it("keeps authentication, read-only, and shared visibility checks before skip writes", async () => {
			const start = buildLocalDoseStart();
			await insertMedication({ id: 6, userId, takenBy: ["Max"], start });
			await _insertShareToken(userId, "aaaaaaaaaaaaaaaa", "Max", false, false);
			await _insertShareToken(userId, "bbbbbbbbbbbbbbbb", "Other");
			const payload = { doseId: `6-0-${new Date(start).getTime()}-Max` };
			for (const [url, status] of [
				["/doses/skip", 401],
				["/share/aaaaaaaaaaaaaaaa/doses/skip", 403],
				["/share/bbbbbbbbbbbbbbbb/doses/skip", 400],
			] as const) {
				const response = await app.inject({ method: "POST", url, payload });
				expect(response.statusCode).toBe(status);
			}
			const rows = await testClient.execute("SELECT COUNT(*) AS count FROM dose_tracking");
			expect(Number(rows.rows[0].count)).toBe(0);
		});

		it("marks and undoes a visible shared dose as skipped", async () => {
			const start = buildLocalDoseStart();
			await insertMedication({
				id: 6,
				userId,
				takenBy: ["Max"],
				start,
			});
			await _insertShareToken(userId, "aaaaaaaaaaaaaaaa", "Max", false);

			const doseId = `6-0-${new Date(start).getTime()}-Max`;

			const skipResponse = await app.inject({
				method: "POST",
				url: "/share/aaaaaaaaaaaaaaaa/doses/skip",
				payload: { doseId },
			});

			expect(skipResponse.statusCode).toBe(200);
			expect(skipResponse.json()).toEqual({ success: true });

			const skippedRows = await testClient.execute({
				sql: "SELECT dose_id, marked_by, dismissed FROM dose_tracking WHERE user_id = ? AND dose_id = ?",
				args: [userId, doseId],
			});
			expect(skippedRows.rows).toEqual([expect.objectContaining({ dose_id: doseId, marked_by: null, dismissed: 1 })]);

			const undoResponse = await app.inject({
				method: "DELETE",
				url: `/share/aaaaaaaaaaaaaaaa/doses/skip/${encodeURIComponent(doseId)}`,
			});

			expect(undoResponse.statusCode).toBe(200);
			expect(undoResponse.json()).toEqual({ success: true });

			const remainingRows = await testClient.execute({
				sql: "SELECT COUNT(*) AS count FROM dose_tracking WHERE user_id = ? AND dose_id = ?",
				args: [userId, doseId],
			});
			expect(Number(remainingRows.rows[0].count)).toBe(0);
		});
	});

	describe("Shared journal notes", () => {
		it("rejects shared journal access when the share link does not allow notes", async () => {
			const start = buildLocalDoseStart();
			await insertMedication({
				id: 7,
				userId,
				takenBy: ["Max"],
				start,
			});
			await _insertShareToken(userId, "bbbbbbbbbbbbbbbb", "Max", false);

			const doseId = `7-0-${new Date(start).getTime()}-Max`;
			await insertDose({ userId, doseId, markedBy: "Max" });

			const response = await app.inject({
				method: "GET",
				url: `/share/bbbbbbbbbbbbbbbb/journal/event/${encodeURIComponent(doseId)}`,
			});

			expect(response.statusCode).toBe(403);
			expect(response.json()).toEqual({
				error: "Journal notes are not enabled for this share link",
				code: "NOT_ENABLED",
			});
		});

		describe("legacy and canonical rows of one dose", () => {
			const originalTimezone = process.env.TZ;
			const token = "dddddddddddddddd";
			let canonicalDoseId: string;
			let legacyDoseId: string;

			beforeEach(async () => {
				// A non-UTC server time zone gives the dose a distinct legacy form.
				process.env.TZ = "Europe/Berlin";
				const day = new Date();
				day.setDate(day.getDate() - 2);
				const start = new Date(day.getFullYear(), day.getMonth(), day.getDate() - 5, 8, 0, 0, 0);
				await insertMedication({ id: 9, userId, takenBy: ["Max"], start: start.toISOString().slice(0, 19) });
				await _insertShareToken(userId, token, "Max", true);
				canonicalDoseId = `9-0-${Date.UTC(day.getFullYear(), day.getMonth(), day.getDate())}-Max`;
				legacyDoseId = `9-0-${new Date(day.getFullYear(), day.getMonth(), day.getDate()).getTime()}-Max`;
			});

			afterEach(() => {
				if (originalTimezone === undefined) delete process.env.TZ;
				else process.env.TZ = originalTimezone;
			});

			async function insertRowWithNote(doseId: string, note: string | null, ownerId = userId, dismissed = false) {
				const inserted = await testClient.execute({
					sql: "INSERT INTO dose_tracking (user_id, dose_id, marked_by, dismissed, taken_at, taken_source) VALUES (?, ?, 'Max', ?, ?, 'manual') RETURNING id",
					args: [ownerId, doseId, dismissed ? 1 : 0, Math.floor(Date.now() / 1000)],
				});
				const rowId = Number(inserted.rows[0].id);
				if (note === null) return rowId;
				await testClient.execute({
					sql: "INSERT INTO intake_journal (user_id, dose_tracking_id, medication_id, scheduled_for, mood, note, created_at, updated_at) VALUES (?, ?, 9, ?, '', ?, ?, ?)",
					args: [ownerId, rowId, 1_760_000_000, note, 1_760_000_000, 1_760_000_000],
				});
				return rowId;
			}

			const shareJournalUrl = (doseId: string) => `/share/${token}/journal/event/${encodeURIComponent(doseId)}`;

			it("reads the note of the legacy row through the canonical ID", async () => {
				await insertRowWithNote(canonicalDoseId, null);
				await insertRowWithNote(legacyDoseId, "legacy note");

				const response = await app.inject({ method: "GET", url: shareJournalUrl(canonicalDoseId) });

				expect(response.statusCode, response.body).toBe(200);
				expect(response.json().entry.note).toBe("legacy note");
			});

			it("updates the single entry instead of adding a second one", async () => {
				const canonicalRowId = await insertRowWithNote(canonicalDoseId, null);
				await insertRowWithNote(legacyDoseId, "legacy note");

				const response = await app.inject({
					method: "PUT",
					url: shareJournalUrl(canonicalDoseId),
					payload: { note: "updated note" },
				});

				expect(response.statusCode, response.body).toBe(200);
				expect(response.json().entry.note).toBe("updated note");
				const rows = await testClient.execute({
					sql: "SELECT dose_tracking_id, note FROM intake_journal WHERE user_id = ?",
					args: [userId],
				});
				expect(
					rows.rows.map((row: { dose_tracking_id: number; note: string }) => [Number(row.dose_tracking_id), row.note])
				).toEqual([[canonicalRowId, "updated note"]]);
			});

			it("lists one dose with a note flag when a note sits on the legacy sibling of a taken canonical row", async () => {
				await insertRowWithNote(canonicalDoseId, null);
				await insertRowWithNote(legacyDoseId, "legacy note", userId, true);

				const response = await app.inject({ method: "GET", url: `/share/${token}/doses` });

				expect(response.statusCode, response.body).toBe(200);
				expect(response.json().doses).toEqual([
					expect.objectContaining({ doseId: canonicalDoseId, dismissed: false, hasJournalNote: true }),
				]);
			});

			it("lists one dose without a note flag when no row has a note", async () => {
				await insertRowWithNote(canonicalDoseId, null);
				await insertRowWithNote(legacyDoseId, null);

				const response = await app.inject({ method: "GET", url: `/share/${token}/doses` });

				expect(response.statusCode, response.body).toBe(200);
				expect(response.json().doses).toEqual([
					expect.objectContaining({ doseId: canonicalDoseId, hasJournalNote: false }),
				]);
			});

			it("lists the taken legacy row of a dose whose canonical sibling is skipped", async () => {
				await insertRowWithNote(canonicalDoseId, null, userId, true);
				await insertRowWithNote(legacyDoseId, null);

				const response = await app.inject({ method: "GET", url: `/share/${token}/doses` });

				expect(response.statusCode, response.body).toBe(200);
				expect(response.json().doses).toEqual([expect.objectContaining({ doseId: legacyDoseId, dismissed: false })]);
			});

			it("does not expose the note of another user's rows with the same dose ID", async () => {
				const otherId = await createUser("share-journal-other");
				await insertMedication({ id: 10, userId: otherId, takenBy: ["Max"], start: "2025-01-01T08:00:00.000" });
				await insertRowWithNote(canonicalDoseId, null);
				const otherRowId = await insertRowWithNote(legacyDoseId, null, otherId);
				await testClient.execute({
					sql: "INSERT INTO intake_journal (user_id, dose_tracking_id, medication_id, scheduled_for, mood, note, created_at, updated_at) VALUES (?, ?, 10, ?, '', 'other user note', ?, ?)",
					args: [otherId, otherRowId, 1_760_000_000, 1_760_000_000, 1_760_000_000],
				});

				const response = await app.inject({ method: "GET", url: shareJournalUrl(canonicalDoseId) });

				expect(response.statusCode, response.body).toBe(200);
				expect(response.json().entry.note).toBeNull();
			});
		});

		it("supports shared journal note read and save, but not implicit or explicit delete", async () => {
			const start = buildLocalDoseStart();
			await insertMedication({
				id: 8,
				userId,
				takenBy: ["Max"],
				start,
			});
			await _insertShareToken(userId, "cccccccccccccccc", "Max", true);

			const doseId = `8-0-${new Date(start).getTime()}-Max`;
			await insertDose({ userId, doseId, markedBy: "Max" });

			const initialResponse = await app.inject({
				method: "GET",
				url: `/share/cccccccccccccccc/journal/event/${encodeURIComponent(doseId)}`,
			});

			expect(initialResponse.statusCode).toBe(200);
			expect(initialResponse.json().entry).toEqual(
				expect.objectContaining({
					doseId,
					markedBy: "Max",
					mood: null,
					note: null,
				})
			);

			const initialDosesResponse = await app.inject({
				method: "GET",
				url: "/share/cccccccccccccccc/doses",
			});

			expect(initialDosesResponse.statusCode).toBe(200);
			expect(initialDosesResponse.json().doses).toEqual([
				expect.objectContaining({
					doseId,
					hasJournalNote: false,
				}),
			]);

			const saveResponse = await app.inject({
				method: "PUT",
				url: `/share/cccccccccccccccc/journal/event/${encodeURIComponent(doseId)}`,
				payload: { note: "Shared note from Max", mood: "very_good" },
			});

			expect(saveResponse.statusCode).toBe(200);
			expect(saveResponse.json().entry).toEqual(
				expect.objectContaining({
					doseId,
					mood: "very_good",
					note: "Shared note from Max",
				})
			);

			const savedDosesResponse = await app.inject({
				method: "GET",
				url: "/share/cccccccccccccccc/doses",
			});

			expect(savedDosesResponse.statusCode).toBe(200);
			expect(savedDosesResponse.json().doses).toEqual([
				expect.objectContaining({
					doseId,
					hasJournalNote: true,
				}),
			]);

			const moodOnlySaveResponse = await app.inject({
				method: "PUT",
				url: `/share/cccccccccccccccc/journal/event/${encodeURIComponent(doseId)}`,
				payload: { note: "   ", mood: "bad" },
			});

			expect(moodOnlySaveResponse.statusCode).toBe(200);
			expect(moodOnlySaveResponse.json().entry).toEqual(
				expect.objectContaining({
					doseId,
					mood: "bad",
					note: "",
				})
			);

			const blankSaveResponse = await app.inject({
				method: "PUT",
				url: `/share/cccccccccccccccc/journal/event/${encodeURIComponent(doseId)}`,
				payload: { note: "   " },
			});

			expect(blankSaveResponse.statusCode).toBe(400);
			expect(blankSaveResponse.json()).toEqual({
				error: "Journal note cannot be empty",
				code: "EMPTY_NOTE",
			});

			const deleteResponse = await app.inject({
				method: "DELETE",
				url: `/share/cccccccccccccccc/journal/event/${encodeURIComponent(doseId)}`,
			});

			expect(deleteResponse.statusCode).toBe(403);
			expect(deleteResponse.json()).toEqual({
				error: "Shared links cannot delete journal notes",
				code: "DELETE_NOT_ALLOWED",
			});

			const journalRows = await testClient.execute({
				sql: "SELECT note, mood FROM intake_journal WHERE user_id = ? AND medication_id = ?",
				args: [userId, 8],
			});

			expect(journalRows.rows).toHaveLength(1);
			expect(journalRows.rows[0].note).toBe("");
			expect(journalRows.rows[0].mood).toBe("bad");
		});
	});
});
