import type { FastifyInstance } from "fastify";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { buildTestApp, closeTestApp, createTestShareToken } from "./setup.js";

const { testClient, testDb, mockedEnv } = vi.hoisted(() => {
	const { createClient } = require("@libsql/client");
	const { drizzle } = require("drizzle-orm/libsql");
	const client = createClient({ url: ":memory:" });

	return {
		testClient: client,
		testDb: drizzle(client),
		mockedEnv: {
			AUTH_ENABLED: false,
			REGISTRATION_ENABLED: true,
			FORM_LOGIN_ENABLED: true,
			OIDC_ENABLED: false,
			OIDC_PROVIDER_NAME: "SSO",
			NODE_ENV: "test",
			LOG_LEVEL: "silent",
			SENSITIVE_LOGGING_ENABLED: false,
			PORT: 3000,
			CORS_ORIGINS: "*",
			JWT_SECRET: "test-jwt-secret",
			REFRESH_SECRET: "test-refresh-secret",
			COOKIE_SECRET: "test-cookie-secret",
			ACCESS_TOKEN_TTL_MINUTES: 15,
			REFRESH_TOKEN_TTL_DAYS: 7,
			SHARE_TOKEN_TTL_DAYS: 90,
			OPENAPI_DOCS_ENABLED: false,
		},
	};
});

vi.mock("../db/client.js", () => ({
	db: testDb,
	migrationsReady: Promise.resolve(),
	readSnapshot: (queries: Parameters<typeof testDb.batch>[0]) => testDb.batch(queries),
}));
vi.mock("../plugins/env.js", () => ({ env: mockedEnv }));
vi.mock("../plugins/auth.js", () => ({
	requireAuth: async () => {},
	getAnonymousUserId: () => 1,
}));

const { doseRoutes } = await import("../routes/doses.js");
const { dismissDosesForUser, markDoseTakenForUser, skipDosesForUser } = await import(
	"../services/dose-tracking-service.js"
);

const USER_ID = 1;
const SHARE_TOKEN = "aaaaaaaaaaaaaaaa";
const MEDICATION_ID = 7;

const canonicalDoseId = (day: number) => `${MEDICATION_ID}-0-${Date.UTC(2026, 11, day)}-Daniel`;
// Evaluated after the server time zone is set: the local-midnight form older versions wrote.
const legacyDoseId = (day: number) => `${MEDICATION_ID}-0-${new Date(2026, 11, day).getTime()}-Daniel`;

const originalTimezone = process.env.TZ;

function setClock(serverTimezone: string, now: string) {
	process.env.TZ = serverTimezone;
	vi.setSystemTime(new Date(now));
}

async function insertUserSettings(timezone: string) {
	await testClient.execute({
		sql: "INSERT INTO user_settings (user_id, timezone) VALUES (?, ?)",
		args: [USER_ID, timezone],
	});
}

async function insertMedication() {
	const start = "2026-12-01T08:00:00.000";
	await testClient.execute({
		sql: `INSERT INTO medications (
			id, user_id, name, taken_by_json, medication_form, package_type,
			pack_count, blisters_per_pack, pills_per_blister, loose_tablets, stock_adjustment,
			usage_json, every_json, start_json, intakes_json, intake_reminders_enabled
		) VALUES (?, ?, 'Zone Med', '["Daniel"]', 'tablet', 'blister', 5, 1, 10, 10, 0, '[1]', '[1]', ?, ?, 0)`,
		args: [
			MEDICATION_ID,
			USER_ID,
			JSON.stringify([start]),
			JSON.stringify([{ usage: 1, every: 1, start, takenBy: "Daniel", intakeRemindersEnabled: false }]),
		],
	});
}

/** "skippedAfterTaken" is a skipped row that kept its taken metadata, as written by a route skip of a taken dose. */
async function insertDose(
	doseId: string,
	state: "taken" | "skipped" | "skippedAfterTaken",
	markedBy: string | null = null
): Promise<number> {
	const result = await testClient.execute({
		sql: "INSERT INTO dose_tracking (user_id, dose_id, dismissed, taken_at, taken_source, marked_by) VALUES (?, ?, ?, ?, 'manual', ?) RETURNING id",
		args: [USER_ID, doseId, state === "taken" ? 0 : 1, state === "skipped" ? 0 : 1_700_000_000, markedBy],
	});
	return Number(result.rows[0].id);
}

async function insertJournal(doseTrackingId: number, note: string) {
	await testClient.execute({
		sql: "INSERT INTO intake_journal (user_id, dose_tracking_id, medication_id, scheduled_for, note) VALUES (?, ?, ?, 1700000000, ?)",
		args: [USER_ID, doseTrackingId, MEDICATION_ID, note],
	});
}

async function readJournalNotes(): Promise<Array<{ doseId: string; note: string }>> {
	const result = await testClient.execute({
		sql: "SELECT d.dose_id AS dose_id, j.note AS note FROM intake_journal j JOIN dose_tracking d ON d.id = j.dose_tracking_id ORDER BY d.dose_id ASC",
		args: [],
	});
	return result.rows.map((row: { dose_id: unknown; note: unknown }) => ({
		doseId: String(row.dose_id),
		note: String(row.note),
	}));
}

/** A reserved as-needed anchor row that occupies a scheduled-shaped dose ID, with its event and a journal note. */
async function insertAsNeededAnchor(doseId: string) {
	const anchor = await testClient.execute({
		sql: "INSERT INTO dose_tracking (user_id, dose_id, dismissed, taken_at, taken_source) VALUES (?, ?, 0, 1700000000, 'manual') RETURNING id",
		args: [USER_ID, doseId],
	});
	const anchorId = Number(anchor.rows[0].id);
	await testClient.execute({
		sql: "INSERT INTO as_needed_intake_events (event_id, user_id, medication_id, dose_tracking_id, idempotency_key_hash, request_fingerprint, occurred_at, recorded_at, quantity_milli, quantity_unit, stock_effect_milli) VALUES ('anchor-event', ?, ?, ?, 'key', 'fingerprint', 1, 1, 1000, 'pills', 1000)",
		args: [USER_ID, MEDICATION_ID, anchorId],
	});
	await testClient.execute({
		sql: "INSERT INTO intake_journal (user_id, dose_tracking_id, medication_id, scheduled_for, note) VALUES (?, ?, ?, 1700000000, 'anchor note')",
		args: [USER_ID, anchorId, MEDICATION_ID],
	});
}

async function countAnchorRecords() {
	const result = await testClient.execute(
		"SELECT (SELECT COUNT(*) FROM dose_tracking) AS doses, (SELECT COUNT(*) FROM as_needed_intake_events) AS events, (SELECT COUNT(*) FROM intake_journal) AS journals"
	);
	return {
		doses: Number(result.rows[0].doses),
		events: Number(result.rows[0].events),
		journals: Number(result.rows[0].journals),
	};
}

async function readDoseRows(): Promise<Array<{ doseId: string; dismissed: boolean }>> {
	const result = await testClient.execute({
		sql: "SELECT dose_id, dismissed FROM dose_tracking WHERE user_id = ? ORDER BY dose_id ASC",
		args: [USER_ID],
	});
	return result.rows.map((row: { dose_id: unknown; dismissed: unknown }) => ({
		doseId: String(row.dose_id),
		dismissed: Number(row.dismissed) === 1,
	}));
}

describe("time zone independent dose IDs", () => {
	let app: FastifyInstance;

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
		vi.useFakeTimers({ toFake: ["Date"] });
		for (const table of [
			"intake_journal",
			"as_needed_intake_events",
			"dose_tracking",
			"share_tokens",
			"medications",
			"user_settings",
			"users",
		]) {
			await testClient.execute(`DELETE FROM ${table}`);
		}
		await testClient.execute(
			"INSERT INTO users (id, username, auth_provider, is_active) VALUES (1, 'owner', 'local', 1)"
		);
		await insertMedication();
	});

	afterEach(() => {
		vi.useRealTimers();
		if (originalTimezone === undefined) delete process.env.TZ;
		else process.env.TZ = originalTimezone;
	});

	describe("future dose guard", () => {
		const mutationRoutes = [
			{ name: "owner take", url: "/doses/taken", body: (doseId: string) => ({ doseId }) },
			{ name: "owner skip", url: "/doses/skip", body: (doseId: string) => ({ doseId }) },
			{ name: "owner dismiss", url: "/doses/dismiss", body: (doseId: string) => ({ doseIds: [doseId] }) },
			{ name: "share take", url: `/share/${SHARE_TOKEN}/doses`, body: (doseId: string) => ({ doseId }) },
			{ name: "share skip", url: `/share/${SHARE_TOKEN}/doses/skip`, body: (doseId: string) => ({ doseId }) },
		];

		async function post(route: (typeof mutationRoutes)[number], doseId: string, headers?: Record<string, string>) {
			return app.inject({ method: "POST", url: route.url, payload: route.body(doseId), headers });
		}

		beforeEach(async () => {
			await createTestShareToken(testClient, { userId: USER_ID, takenBy: "Daniel", token: SHARE_TOKEN });
		});

		it.each(mutationRoutes)(
			"$name accepts the user's today when the server is still on the previous calendar day",
			async (route) => {
				// Auckland 2026-12-20 09:00 is 2026-12-19 20:00Z: the UTC server date is one day behind the user.
				setClock("UTC", "2026-12-19T20:00:00.000Z");
				await insertUserSettings("Pacific/Auckland");

				const response = await post(route, canonicalDoseId(20));

				expect(response.statusCode, response.body).toBe(200);
			}
		);

		it.each(mutationRoutes)("$name rejects the day after the user's today", async (route) => {
			setClock("UTC", "2026-12-19T20:00:00.000Z");
			await insertUserSettings("Pacific/Auckland");

			const response = await post(route, canonicalDoseId(21));

			expect(response.statusCode).toBe(409);
			expect(response.json()).toMatchObject({ code: "FUTURE_DOSE" });
			expect(await readDoseRows()).toEqual([]);
		});

		it.each(mutationRoutes)(
			"$name rejects a day that is only today on the server (user west of UTC)",
			async (route) => {
				// Honolulu is still on 2026-12-19 at 2026-12-20 05:00Z, while the UTC server already shows 2026-12-20.
				setClock("UTC", "2026-12-20T05:00:00.000Z");
				await insertUserSettings("Pacific/Honolulu");

				const future = await post(route, canonicalDoseId(20));
				const today = await post(route, canonicalDoseId(19));

				expect(future.statusCode).toBe(409);
				expect(future.json()).toMatchObject({ code: "FUTURE_DOSE" });
				expect(today.statusCode, today.body).toBe(200);
			}
		);

		it("accepts the user's today on a server west of the user's time zone", async () => {
			setClock("America/New_York", "2026-12-19T20:00:00.000Z");
			await insertUserSettings("Pacific/Auckland");

			const response = await post(mutationRoutes[0], canonicalDoseId(20));

			expect(response.statusCode, response.body).toBe(200);
		});

		it("uses the server time zone when the user has no time zone setting", async () => {
			setClock("Europe/Berlin", "2026-12-19T23:30:00.000Z");

			const today = await post(mutationRoutes[0], canonicalDoseId(20));
			const future = await post(mutationRoutes[0], canonicalDoseId(21));

			expect(today.statusCode, today.body).toBe(200);
			expect(future.statusCode).toBe(409);
		});

		describe("client time zone header", () => {
			const CLIENT_TIMEZONE = "x-client-timezone";

			it.each(mutationRoutes)("$name accepts the browser's today ahead of a UTC server", async (route) => {
				setClock("UTC", "2026-12-19T20:00:00.000Z");

				const withHeader = await post(route, canonicalDoseId(20), { [CLIENT_TIMEZONE]: "Pacific/Auckland" });
				const tomorrow = await post(route, canonicalDoseId(21), { [CLIENT_TIMEZONE]: "Pacific/Auckland" });

				expect(withHeader.statusCode, withHeader.body).toBe(200);
				expect(tomorrow.statusCode).toBe(409);
				expect(tomorrow.json()).toMatchObject({ code: "FUTURE_DOSE" });
			});

			it.each(mutationRoutes)(
				"$name rejects the server's day when the browser is still a day behind",
				async (route) => {
					setClock("UTC", "2026-12-20T05:00:00.000Z");

					const serverDay = await post(route, canonicalDoseId(20), { [CLIENT_TIMEZONE]: "Pacific/Honolulu" });
					const browserDay = await post(route, canonicalDoseId(19), { [CLIENT_TIMEZONE]: "Pacific/Honolulu" });

					expect(serverDay.statusCode).toBe(409);
					expect(browserDay.statusCode, browserDay.body).toBe(200);
				}
			);

			it("falls back to the server day without the header", async () => {
				setClock("UTC", "2026-12-19T20:00:00.000Z");

				const response = await post(mutationRoutes[0], canonicalDoseId(20));

				expect(response.statusCode).toBe(409);
			});

			it("lets an explicit time zone setting win over the header", async () => {
				setClock("UTC", "2026-12-19T20:00:00.000Z");
				await insertUserSettings("Pacific/Honolulu");

				const response = await post(mutationRoutes[0], canonicalDoseId(20), { [CLIENT_TIMEZONE]: "Pacific/Auckland" });

				expect(response.statusCode).toBe(409);
			});

			it.each([
				["an unknown zone", "Mars/Olympus"],
				["an offset", "+14:00"],
				["a list", "Pacific/Auckland,Pacific/Auckland"],
				["an oversized value", `Pacific/${"A".repeat(200)}`],
				["markup", "<script>"],
			])("ignores %s", async (_name, value) => {
				setClock("UTC", "2026-12-19T20:00:00.000Z");

				const response = await post(mutationRoutes[0], canonicalDoseId(20), { [CLIENT_TIMEZONE]: value });

				expect(response.statusCode).toBe(409);
				expect(response.body).not.toContain(value);
			});

			it("evaluates the share schedule window on the browser's calendar day", async () => {
				await testClient.execute("UPDATE share_tokens SET schedule_days = 1");
				setClock("UTC", "2026-12-19T20:00:00.000Z");
				await insertDose(canonicalDoseId(20), "taken", "Daniel");
				const headers = { [CLIENT_TIMEZONE]: "Pacific/Auckland" };

				const insideWindow = await post(mutationRoutes[3], canonicalDoseId(20), headers);
				const outsideWindow = await post(mutationRoutes[3], canonicalDoseId(19), headers);
				const listed = await app.inject({ method: "GET", url: `/share/${SHARE_TOKEN}/doses`, headers });

				expect(insideWindow.statusCode, insideWindow.body).toBe(200);
				expect(outsideWindow.statusCode).toBe(400);
				expect(listed.json().doses.map((dose: { doseId: string }) => dose.doseId)).toEqual([canonicalDoseId(20)]);
			});
		});

		it("keeps judging legacy IDs by the server calendar day", async () => {
			setClock("Europe/Berlin", "2026-12-19T23:30:00.000Z");
			await insertUserSettings("Europe/Berlin");

			const today = await post(mutationRoutes[0], legacyDoseId(20));
			const future = await post(mutationRoutes[0], legacyDoseId(21));

			expect(today.statusCode, today.body).toBe(200);
			expect(future.statusCode).toBe(409);
		});

		it("evaluates the share schedule window on the owner's calendar day", async () => {
			await testClient.execute("UPDATE share_tokens SET schedule_days = 1");
			setClock("UTC", "2026-12-19T20:00:00.000Z");
			await insertUserSettings("Pacific/Auckland");
			await insertDose(canonicalDoseId(20), "taken", "Daniel");

			const insideWindow = await post(mutationRoutes[3], canonicalDoseId(20));
			const outsideWindow = await post(mutationRoutes[3], canonicalDoseId(19));
			const listed = await app.inject({ method: "GET", url: `/share/${SHARE_TOKEN}/doses` });

			expect(insideWindow.statusCode, insideWindow.body).toBe(200);
			expect(outsideWindow.statusCode).toBe(400);
			expect(listed.json().doses.map((dose: { doseId: string }) => dose.doseId)).toEqual([canonicalDoseId(20)]);
		});
	});

	describe("rows recorded under the legacy ID by a non-UTC server", () => {
		beforeEach(async () => {
			setClock("Europe/Berlin", "2026-12-19T10:00:00.000Z");
			await insertUserSettings("Europe/Berlin");
			await createTestShareToken(testClient, { userId: USER_ID, takenBy: "Daniel", token: SHARE_TOKEN });
		});

		it("derives a different legacy ID, so the scenarios below exercise two forms", () => {
			expect(legacyDoseId(19)).not.toBe(canonicalDoseId(19));
		});

		it("reports a legacy taken row as already taken instead of deducting stock twice", async () => {
			await insertDose(legacyDoseId(19), "taken");

			const response = await app.inject({
				method: "POST",
				url: "/doses/taken",
				payload: { doseId: canonicalDoseId(19) },
			});

			expect(response.json()).toEqual({ success: true, message: "Already marked" });
			expect(await readDoseRows()).toEqual([{ doseId: legacyDoseId(19), dismissed: false }]);
		});

		it("reports a legacy skipped row as already skipped for a canonical take", async () => {
			await insertDose(legacyDoseId(19), "skipped");

			const response = await app.inject({
				method: "POST",
				url: "/doses/taken",
				payload: { doseId: canonicalDoseId(19) },
			});

			expect(response.statusCode).toBe(409);
			expect(response.json()).toMatchObject({ code: "ALREADY_SKIPPED" });
			expect(await readDoseRows()).toEqual([{ doseId: legacyDoseId(19), dismissed: true }]);
		});

		it("records new takes under the canonical ID, also when a legacy ID is sent", async () => {
			const response = await app.inject({ method: "POST", url: "/doses/taken", payload: { doseId: legacyDoseId(19) } });

			expect(response.statusCode, response.body).toBe(200);
			expect(await readDoseRows()).toEqual([{ doseId: canonicalDoseId(19), dismissed: false }]);
		});

		it("treats a notification action with a legacy ID as already taken after a canonical take", async () => {
			await insertDose(canonicalDoseId(19), "taken");

			const result = await markDoseTakenForUser({
				userId: USER_ID,
				doseId: legacyDoseId(19),
				source: "notification",
				markedBy: null,
			});

			expect(result).toEqual({ success: true, status: "already_taken" });
			expect(await readDoseRows()).toEqual([{ doseId: canonicalDoseId(19), dismissed: false }]);
		});

		it("keeps a skipped canonical row when a notification skip carries the legacy ID", async () => {
			await insertDose(canonicalDoseId(19), "skipped");

			const result = await skipDosesForUser({ userId: USER_ID, doseIds: [legacyDoseId(19)] });

			expect(result).toEqual({ success: true, skippedCount: 0, alreadySkippedCount: 1, switchedFromTakenCount: 0 });
			expect(await readDoseRows()).toEqual([{ doseId: canonicalDoseId(19), dismissed: true }]);
		});

		it("switches a legacy taken row to skipped in place", async () => {
			await insertDose(legacyDoseId(19), "taken");

			const skip = await app.inject({ method: "POST", url: "/doses/skip", payload: { doseId: canonicalDoseId(19) } });
			const repeat = await app.inject({ method: "POST", url: "/doses/skip", payload: { doseId: canonicalDoseId(19) } });

			expect(skip.json()).toEqual({ success: true });
			expect(repeat.json()).toEqual({ success: true, message: "Already skipped" });
			expect(await readDoseRows()).toEqual([{ doseId: legacyDoseId(19), dismissed: true }]);
		});

		it("removes the legacy taken row and the canonical row when undoing a take", async () => {
			await insertDose(legacyDoseId(19), "taken");
			await insertDose(canonicalDoseId(19), "taken");

			const response = await app.inject({
				method: "DELETE",
				url: `/doses/taken/${encodeURIComponent(canonicalDoseId(19))}`,
			});

			expect(response.statusCode).toBe(200);
			expect(await readDoseRows()).toEqual([]);
		});

		it("keeps a legacy skipped row when undoing a take", async () => {
			await insertDose(legacyDoseId(19), "skipped");

			await app.inject({ method: "DELETE", url: `/doses/taken/${encodeURIComponent(canonicalDoseId(19))}` });

			expect(await readDoseRows()).toEqual([{ doseId: legacyDoseId(19), dismissed: true }]);
		});

		it("undoes the skipped row when a taken and a skipped row exist for the dose", async () => {
			await insertDose(legacyDoseId(19), "taken");
			await insertDose(canonicalDoseId(19), "skipped");

			const response = await app.inject({
				method: "DELETE",
				url: `/doses/skip/${encodeURIComponent(canonicalDoseId(19))}`,
			});

			expect(response.statusCode).toBe(200);
			expect(await readDoseRows()).toEqual([{ doseId: legacyDoseId(19), dismissed: false }]);
		});

		it("does not add a taken row beside a legacy skipped row when the share page takes the dose", async () => {
			await insertDose(legacyDoseId(19), "skipped");

			const response = await app.inject({
				method: "POST",
				url: `/share/${SHARE_TOKEN}/doses`,
				payload: { doseId: canonicalDoseId(19) },
			});

			expect(response.statusCode, response.body).toBe(200);
			expect(await readDoseRows()).toEqual([{ doseId: legacyDoseId(19), dismissed: true }]);
		});

		it("protects a legacy dose taken in the main app from a shared skip", async () => {
			await insertDose(legacyDoseId(19), "taken");

			const response = await app.inject({
				method: "POST",
				url: `/share/${SHARE_TOKEN}/doses/skip`,
				payload: { doseId: canonicalDoseId(19) },
			});

			expect(response.statusCode).toBe(409);
			expect(response.json()).toMatchObject({ code: "MAIN_APP_TAKEN" });
			expect(await readDoseRows()).toEqual([{ doseId: legacyDoseId(19), dismissed: false }]);
		});

		it("unmarks a legacy row taken through the share page", async () => {
			await insertDose(legacyDoseId(19), "taken", "Daniel");

			const response = await app.inject({
				method: "DELETE",
				url: `/share/${SHARE_TOKEN}/doses/${encodeURIComponent(canonicalDoseId(19))}`,
			});

			expect(response.statusCode, response.body).toBe(200);
			expect(await readDoseRows()).toEqual([]);
		});
	});
	describe("a taken and a skipped row coexisting for one dose", () => {
		beforeEach(async () => {
			setClock("Europe/Berlin", "2026-12-19T10:00:00.000Z");
			await insertUserSettings("Europe/Berlin");
			await createTestShareToken(testClient, { userId: USER_ID, takenBy: "Daniel", token: SHARE_TOKEN });
		});

		it("lets the owner's take find the taken legacy row behind a skipped canonical row", async () => {
			await insertDose(canonicalDoseId(19), "skipped");
			await insertDose(legacyDoseId(19), "taken");

			const response = await app.inject({
				method: "POST",
				url: "/doses/taken",
				payload: { doseId: canonicalDoseId(19) },
			});

			expect(response.statusCode, response.body).toBe(200);
			expect(response.json()).toEqual({ success: true, message: "Already marked" });
		});

		it.each([
			["a skipped canonical row", "skipped", null],
			["a canonical row taken through the share link", "taken", "Daniel"],
		] as const)(
			"blocks a shared skip when the legacy sibling was taken in the main app next to %s",
			async (_title, state, markedBy) => {
				await insertDose(canonicalDoseId(19), state, markedBy);
				await insertDose(legacyDoseId(19), "taken");

				const response = await app.inject({
					method: "POST",
					url: `/share/${SHARE_TOKEN}/doses/skip`,
					payload: { doseId: canonicalDoseId(19) },
				});

				expect(response.statusCode).toBe(409);
				expect(response.json()).toMatchObject({ code: "MAIN_APP_TAKEN" });
				expect(await readDoseRows()).toEqual(
					[
						{ doseId: canonicalDoseId(19), dismissed: state === "skipped" },
						{ doseId: legacyDoseId(19), dismissed: false },
					].sort((a, b) => a.doseId.localeCompare(b.doseId))
				);
			}
		);

		it("blocks a shared take when the legacy sibling was taken in the main app next to a skipped canonical row", async () => {
			await insertDose(canonicalDoseId(19), "skipped");
			await insertDose(legacyDoseId(19), "taken");

			const response = await app.inject({
				method: "POST",
				url: `/share/${SHARE_TOKEN}/doses`,
				payload: { doseId: canonicalDoseId(19) },
			});

			expect(response.statusCode).toBe(409);
			expect(response.json()).toMatchObject({ code: "MAIN_APP_TAKEN" });
		});

		it("removes the legacy row taken through the share link behind a skipped canonical row on unmark", async () => {
			await insertDose(canonicalDoseId(19), "skipped");
			await insertDose(legacyDoseId(19), "taken", "Daniel");

			const response = await app.inject({
				method: "DELETE",
				url: `/share/${SHARE_TOKEN}/doses/${encodeURIComponent(canonicalDoseId(19))}`,
			});

			expect(response.statusCode, response.body).toBe(200);
			expect(await readDoseRows()).toEqual([{ doseId: canonicalDoseId(19), dismissed: true }]);
		});

		it("keeps a skipped-only dose on a shared unmark", async () => {
			await insertDose(canonicalDoseId(19), "skipped");
			await insertDose(legacyDoseId(19), "skipped");

			const response = await app.inject({
				method: "DELETE",
				url: `/share/${SHARE_TOKEN}/doses/${encodeURIComponent(canonicalDoseId(19))}`,
			});

			expect(response.statusCode, response.body).toBe(200);
			expect(await readDoseRows()).toHaveLength(2);
		});
	});

	describe("skipping a dose that has several rows", () => {
		beforeEach(async () => {
			setClock("Europe/Berlin", "2026-12-19T10:00:00.000Z");
			await insertUserSettings("Europe/Berlin");
		});

		it("skips the taken legacy row behind a skipped canonical row through the owner route", async () => {
			await insertDose(canonicalDoseId(19), "skipped");
			await insertDose(legacyDoseId(19), "taken");

			const response = await app.inject({
				method: "POST",
				url: "/doses/skip",
				payload: { doseId: canonicalDoseId(19) },
			});

			expect(response.json()).toEqual({ success: true });
			expect((await readDoseRows()).every((row) => row.dismissed)).toBe(true);
		});

		it("skips every taken row of the dose through the owner route", async () => {
			await insertDose(canonicalDoseId(19), "taken");
			await insertDose(legacyDoseId(19), "taken");

			await app.inject({ method: "POST", url: "/doses/skip", payload: { doseId: canonicalDoseId(19) } });

			expect(await readDoseRows()).toEqual(
				[
					{ doseId: canonicalDoseId(19), dismissed: true },
					{ doseId: legacyDoseId(19), dismissed: true },
				].sort((a, b) => a.doseId.localeCompare(b.doseId))
			);
		});

		it("switches the taken legacy row behind a skipped canonical row in a notification skip and counts the dose once", async () => {
			await insertDose(canonicalDoseId(19), "skipped");
			await insertDose(legacyDoseId(19), "taken");

			const result = await skipDosesForUser({ userId: USER_ID, doseIds: [canonicalDoseId(19)] });

			expect(result).toEqual({ success: true, skippedCount: 1, alreadySkippedCount: 0, switchedFromTakenCount: 1 });
			expect((await readDoseRows()).every((row) => row.dismissed)).toBe(true);
		});

		it("skips both taken rows in a notification skip and counts the dose once", async () => {
			await insertDose(canonicalDoseId(19), "taken");
			await insertDose(legacyDoseId(19), "taken");

			const result = await skipDosesForUser({ userId: USER_ID, doseIds: [legacyDoseId(19)] });

			expect(result).toEqual({ success: true, skippedCount: 1, alreadySkippedCount: 0, switchedFromTakenCount: 1 });
			expect((await readDoseRows()).every((row) => row.dismissed)).toBe(true);
		});

		it("does not dismiss a dose that has a taken row under another ID form", async () => {
			await insertDose(canonicalDoseId(19), "skipped");
			await insertDose(legacyDoseId(19), "taken");

			const result = await dismissDosesForUser({ userId: USER_ID, doseIds: [canonicalDoseId(19)] });

			expect(result).toEqual({ success: true, dismissedCount: 0, alreadyTakenCount: 1 });
			expect(await readDoseRows()).toContainEqual({ doseId: legacyDoseId(19), dismissed: false });
		});
	});

	describe("undoing the skip of a dose that has several rows", () => {
		beforeEach(async () => {
			setClock("Europe/Berlin", "2026-12-19T10:00:00.000Z");
			await insertUserSettings("Europe/Berlin");
			await createTestShareToken(testClient, { userId: USER_ID, takenBy: "Daniel", token: SHARE_TOKEN });
		});

		const undoRoutes = [
			{ name: "owner", url: (doseId: string) => `/doses/skip/${encodeURIComponent(doseId)}` },
			{ name: "share", url: (doseId: string) => `/share/${SHARE_TOKEN}/doses/skip/${encodeURIComponent(doseId)}` },
		];

		it.each(undoRoutes)("$name undo removes a legacy and a canonical skipped-only row", async (route) => {
			await insertDose(legacyDoseId(19), "skipped");
			await insertDose(canonicalDoseId(19), "skipped");

			const response = await app.inject({ method: "DELETE", url: route.url(canonicalDoseId(19)) });

			expect(response.statusCode, response.body).toBe(200);
			expect(await readDoseRows()).toEqual([]);
		});

		it.each(undoRoutes)(
			"$name undo restores the legacy row that kept its taken metadata and drops the skipped-only row",
			async (route) => {
				await insertDose(legacyDoseId(19), "skippedAfterTaken");
				await insertDose(canonicalDoseId(19), "skipped");

				const response = await app.inject({ method: "DELETE", url: route.url(canonicalDoseId(19)) });

				expect(response.statusCode, response.body).toBe(200);
				expect(await readDoseRows()).toEqual([{ doseId: legacyDoseId(19), dismissed: false }]);
			}
		);

		it("restores only one row when several skipped rows kept their taken metadata", async () => {
			await insertDose(legacyDoseId(19), "skippedAfterTaken");
			await insertDose(canonicalDoseId(19), "skippedAfterTaken");

			await app.inject({ method: "DELETE", url: `/doses/skip/${encodeURIComponent(canonicalDoseId(19))}` });

			expect(await readDoseRows()).toEqual([{ doseId: canonicalDoseId(19), dismissed: false }]);
		});

		it("drops every skipped row of a dose that is taken under another ID form", async () => {
			await insertDose(legacyDoseId(19), "taken");
			await insertDose(canonicalDoseId(19), "skippedAfterTaken");

			await app.inject({ method: "DELETE", url: `/doses/skip/${encodeURIComponent(canonicalDoseId(19))}` });

			expect(await readDoseRows()).toEqual([{ doseId: legacyDoseId(19), dismissed: false }]);
		});

		it("moves the journal note of a removed skipped row to the restored row", async () => {
			await insertDose(legacyDoseId(19), "skippedAfterTaken");
			const removedRowId = await insertDose(canonicalDoseId(19), "skipped");
			await insertJournal(removedRowId, "felt dizzy");

			await app.inject({ method: "DELETE", url: `/doses/skip/${encodeURIComponent(canonicalDoseId(19))}` });

			expect(await readJournalNotes()).toEqual([{ doseId: legacyDoseId(19), note: "felt dizzy" }]);
		});

		it("keeps the journal note of the restored row over that of a removed row", async () => {
			const restoredRowId = await insertDose(legacyDoseId(19), "skippedAfterTaken");
			const removedRowId = await insertDose(canonicalDoseId(19), "skipped");
			await insertJournal(restoredRowId, "kept note");
			await insertJournal(removedRowId, "dropped note");

			await app.inject({ method: "DELETE", url: `/doses/skip/${encodeURIComponent(canonicalDoseId(19))}` });

			expect(await readJournalNotes()).toEqual([{ doseId: legacyDoseId(19), note: "kept note" }]);
		});

		it("clears both skipped-only rows of a dose when all skips are cleared and counts the dose once", async () => {
			await insertDose(legacyDoseId(19), "skipped");
			await insertDose(canonicalDoseId(19), "skipped");

			const response = await app.inject({ method: "DELETE", url: "/doses/dismiss" });

			expect(response.json()).toEqual({ success: true, clearedCount: 1 });
			expect(await readDoseRows()).toEqual([]);
		});

		it("restores one taken row per dose when all skips are cleared", async () => {
			await insertDose(legacyDoseId(19), "skippedAfterTaken");
			await insertDose(canonicalDoseId(19), "skippedAfterTaken");

			await app.inject({ method: "DELETE", url: "/doses/dismiss" });

			expect(await readDoseRows()).toEqual([{ doseId: canonicalDoseId(19), dismissed: false }]);
		});
	});

	describe("a reserved as-needed anchor occupying the legacy form of a scheduled dose ID", () => {
		const anchorRoutes = [
			{ name: "owner take", method: "POST", url: () => "/doses/taken", body: (doseId: string) => ({ doseId }) },
			{ name: "owner skip", method: "POST", url: () => "/doses/skip", body: (doseId: string) => ({ doseId }) },
			{
				name: "owner dismiss",
				method: "POST",
				url: () => "/doses/dismiss",
				body: (doseId: string) => ({ doseIds: [doseId] }),
			},
			{
				name: "owner undo take",
				method: "DELETE",
				url: (doseId: string) => `/doses/taken/${encodeURIComponent(doseId)}`,
			},
			{
				name: "owner undo skip",
				method: "DELETE",
				url: (doseId: string) => `/doses/skip/${encodeURIComponent(doseId)}`,
			},
			{
				name: "share take",
				method: "POST",
				url: () => `/share/${SHARE_TOKEN}/doses`,
				body: (doseId: string) => ({ doseId }),
			},
			{
				name: "share skip",
				method: "POST",
				url: () => `/share/${SHARE_TOKEN}/doses/skip`,
				body: (doseId: string) => ({ doseId }),
			},
			{
				name: "share unmark",
				method: "DELETE",
				url: (doseId: string) => `/share/${SHARE_TOKEN}/doses/${encodeURIComponent(doseId)}`,
			},
			{
				name: "share undo skip",
				method: "DELETE",
				url: (doseId: string) => `/share/${SHARE_TOKEN}/doses/skip/${encodeURIComponent(doseId)}`,
			},
		] as const;

		beforeEach(async () => {
			setClock("Europe/Berlin", "2026-12-19T10:00:00.000Z");
			await insertUserSettings("Europe/Berlin");
			await createTestShareToken(testClient, { userId: USER_ID, takenBy: "Daniel", token: SHARE_TOKEN });
			await insertAsNeededAnchor(legacyDoseId(19));
		});

		it.each(anchorRoutes)(
			"$name rejects the canonical form and keeps the anchor, its event and its journal",
			async (route) => {
				const response = await app.inject({
					method: route.method,
					url: route.url(canonicalDoseId(19)),
					payload: "body" in route ? route.body(canonicalDoseId(19)) : undefined,
				});

				expect(response.statusCode, response.body).toBe(400);
				expect(await countAnchorRecords()).toEqual({ doses: 1, events: 1, journals: 1 });
			}
		);

		it("rejects a notification take, skip and dismiss with the canonical form", async () => {
			const take = await markDoseTakenForUser({
				userId: USER_ID,
				doseId: canonicalDoseId(19),
				source: "notification",
				markedBy: null,
			});
			const skip = await skipDosesForUser({ userId: USER_ID, doseIds: [canonicalDoseId(19)] });
			const dismiss = await dismissDosesForUser({ userId: USER_ID, doseIds: [canonicalDoseId(19)] });

			expect(take).toMatchObject({ success: false, code: "INVALID_DOSE" });
			expect(skip).toMatchObject({ success: false, code: "INVALID_DOSE" });
			expect(dismiss).toMatchObject({ success: false, code: "INVALID_DOSE" });
			expect(await countAnchorRecords()).toEqual({ doses: 1, events: 1, journals: 1 });
		});
	});

	describe("undoing skips next to a reserved as-needed anchor", () => {
		const anchorForms = [
			{ name: "legacy", anchorDoseId: (day: number) => legacyDoseId(day) },
			{ name: "canonical", anchorDoseId: (day: number) => canonicalDoseId(day) },
		];

		beforeEach(async () => {
			setClock("Europe/Berlin", "2026-12-19T10:00:00.000Z");
			await insertUserSettings("Europe/Berlin");
			await createTestShareToken(testClient, { userId: USER_ID, takenBy: "Daniel", token: SHARE_TOKEN });
		});

		it.each(anchorForms)(
			"clearing all skips leaves a skipped sibling of a $name anchor untouched and still clears other doses",
			async ({ anchorDoseId }) => {
				await insertAsNeededAnchor(anchorDoseId(19));
				const siblingDoseId = anchorDoseId(19) === legacyDoseId(19) ? canonicalDoseId(19) : legacyDoseId(19);
				await insertDose(siblingDoseId, "skipped");
				await insertDose(canonicalDoseId(18), "skipped");
				const rowsBefore = await readDoseRows();

				const response = await app.inject({ method: "DELETE", url: "/doses/dismiss" });

				expect(response.statusCode, response.body).toBe(200);
				expect(response.json()).toEqual({ success: true, clearedCount: 1 });
				expect(await readDoseRows()).toEqual(rowsBefore.filter((row) => row.doseId !== canonicalDoseId(18)));
				expect(await countAnchorRecords()).toEqual({ doses: 2, events: 1, journals: 1 });
			}
		);

		it.each(anchorForms)(
			"clearing all skips keeps a skipped sibling that kept its taken metadata next to a $name anchor",
			async ({ anchorDoseId }) => {
				await insertAsNeededAnchor(anchorDoseId(19));
				const siblingDoseId = anchorDoseId(19) === legacyDoseId(19) ? canonicalDoseId(19) : legacyDoseId(19);
				await insertDose(siblingDoseId, "skippedAfterTaken");

				const response = await app.inject({ method: "DELETE", url: "/doses/dismiss" });

				expect(response.json()).toEqual({ success: true, clearedCount: 0 });
				expect(await readDoseRows()).toContainEqual({ doseId: siblingDoseId, dismissed: true });
			}
		);

		it.each([
			{ name: "owner", url: (doseId: string) => `/doses/skip/${encodeURIComponent(doseId)}` },
			{ name: "share", url: (doseId: string) => `/share/${SHARE_TOKEN}/doses/skip/${encodeURIComponent(doseId)}` },
		])("$name undo of a single skip leaves the skipped sibling of a legacy anchor untouched", async (route) => {
			await insertAsNeededAnchor(legacyDoseId(19));
			await insertDose(canonicalDoseId(19), "skipped");

			const response = await app.inject({ method: "DELETE", url: route.url(canonicalDoseId(19)) });

			expect(response.statusCode, response.body).toBe(400);
			expect(await readDoseRows()).toContainEqual({ doseId: canonicalDoseId(19), dismissed: true });
		});
	});
});
