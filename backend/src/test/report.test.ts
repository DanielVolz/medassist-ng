import { existsSync, unlinkSync } from "node:fs";
import type { FastifyInstance } from "fastify";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { buildTestApp, buildTestSessionCookie, closeTestApp, createTestUser } from "./setup.js";

const { testClient, testDb, testDbPath, mockedEnv } = vi.hoisted(() => {
	const { createClient } = require("@libsql/client");
	const { drizzle } = require("drizzle-orm/libsql");
	const { tmpdir } = require("node:os");
	const { join } = require("node:path");
	const dbPath = join(tmpdir(), `medassist-report-routes-${process.pid}-${Date.now()}.db`);
	const client = createClient({ url: `file:${dbPath}` });
	return {
		testClient: client,
		testDb: drizzle(client),
		testDbPath: dbPath,
		mockedEnv: {
			AUTH_ENABLED: true,
			REGISTRATION_ENABLED: true,
			FORM_LOGIN_ENABLED: true,
			OIDC_ENABLED: false,
			OIDC_PROVIDER_NAME: "SSO",
			NODE_ENV: "test",
			LOG_LEVEL: "silent",
			PORT: 3000,
			CORS_ORIGINS: "*",
			JWT_SECRET: "test-jwt-secret",
			REFRESH_SECRET: "test-refresh-secret",
			COOKIE_SECRET: "test-cookie-secret",
			ACCESS_TOKEN_TTL_MINUTES: 15,
			REFRESH_TOKEN_TTL_DAYS: 7,
			OPENAPI_DOCS_ENABLED: false,
		},
	};
});

vi.mock("../db/client.js", () => ({ db: testDb, migrationsReady: Promise.resolve() }));
vi.mock("../plugins/env.js", () => ({ env: mockedEnv }));

const { reportRoutes } = await import("../routes/report.js");

const EVENT_A = "00000000-0000-4000-8000-000000000001";
const EVENT_B = "00000000-0000-4000-8000-000000000002";
const EVENT_C = "00000000-0000-4000-8000-000000000003";
const EVENT_D = "00000000-0000-4000-8000-000000000004";

async function clearTables() {
	await testClient.execute("DELETE FROM intake_journal");
	await testClient.execute("DELETE FROM as_needed_intake_events");
	await testClient.execute("DELETE FROM dose_tracking");
	await testClient.execute("DELETE FROM refill_history");
	await testClient.execute("DELETE FROM share_tokens");
	await testClient.execute("DELETE FROM api_keys");
	await testClient.execute("DELETE FROM refresh_tokens");
	await testClient.execute("DELETE FROM user_settings");
	await testClient.execute("DELETE FROM medications");
	await testClient.execute("DELETE FROM users");
}

async function seedMedication(userId: number, name: string) {
	const start = "2026-02-01T08:00:00.000Z";
	const result = await testClient.execute({
		sql: `INSERT INTO medications (
		  user_id, name, generic_name, taken_by_json, medication_form, package_type,
		  pack_count, blisters_per_pack, pills_per_blister, loose_tablets,
		  usage_json, every_json, start_json, intakes_json, stock_adjustment, intake_reminders_enabled
		) VALUES (?, ?, ?, '[]', 'tablet', 'blister', 1, 1, 10, 0, '[1]', '[1]', ?, ?, 0, 0) RETURNING id`,
		args: [
			userId,
			name,
			`${name} Generic`,
			start,
			JSON.stringify([{ usage: 1, every: 1, start, takenBy: null, intakeRemindersEnabled: false }]),
		],
	});
	return Number(result.rows[0].id);
}

async function seedAsNeededEvent(input: {
	userId: number;
	medicationId: number;
	eventId: string;
	occurredAt: string;
	recordedAt?: string;
	quantityMilli: number;
	quantityUnit: "pills" | "ml" | "application";
	person?: string;
	status?: "active" | "reversed";
	stockEffectMilli?: number;
	stockEffectReason?: "applied" | "non_measurable";
	replacesEventId?: number;
	revision?: number;
	journal?: { mood: "good" | "bad" | "neutral"; note: string };
}) {
	const occurredAt = new Date(input.occurredAt);
	const recordedAt = new Date(input.recordedAt ?? input.occurredAt);
	const anchor = await testClient.execute({
		sql: "INSERT INTO dose_tracking (user_id, dose_id, taken_at) VALUES (?, ?, ?) RETURNING id",
		args: [input.userId, `as-needed:${input.eventId}`, Math.floor(occurredAt.getTime() / 1000)],
	});
	const doseTrackingId = Number(anchor.rows[0].id);
	const event = await testClient.execute({
		sql: `INSERT INTO as_needed_intake_events (
		  event_id, user_id, medication_id, dose_tracking_id, idempotency_key_hash, request_fingerprint,
		  occurred_at, recorded_at, quantity_milli, quantity_unit, person_name, status,
		  stock_effect_milli, stock_effect_reason, replaces_event_id, reversed_at, revision
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
		args: [
			input.eventId,
			input.userId,
			input.medicationId,
			doseTrackingId,
			input.eventId.replaceAll("-", "").padEnd(64, "0"),
			"f".repeat(64),
			Math.floor(occurredAt.getTime() / 1000),
			Math.floor(recordedAt.getTime() / 1000),
			input.quantityMilli,
			input.quantityUnit,
			input.person ?? "",
			input.status ?? "active",
			input.stockEffectMilli ?? input.quantityMilli,
			input.stockEffectReason ?? "applied",
			input.replacesEventId ?? null,
			input.status === "reversed" ? Math.floor(recordedAt.getTime() / 1000) : null,
			input.revision ?? 1,
		],
	});

	if (input.journal) {
		await testClient.execute({
			sql: `INSERT INTO intake_journal (
			  user_id, dose_tracking_id, medication_id, scheduled_for, mood, note, created_at, updated_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
			args: [
				input.userId,
				doseTrackingId,
				input.medicationId,
				Math.floor(occurredAt.getTime() / 1000),
				input.journal.mood,
				input.journal.note,
				Math.floor(occurredAt.getTime() / 1000),
				Math.floor(occurredAt.getTime() / 1000),
			],
		});
	}

	return { id: Number(event.rows[0].id), doseTrackingId };
}

describe("Report route as-needed audit data", () => {
	let app: FastifyInstance;

	beforeAll(async () => {
		const context = await buildTestApp({ client: testClient });
		app = context.app;
		await app.register(reportRoutes);
		await app.ready();
	});

	afterAll(async () => {
		await closeTestApp({ app, db: testDb, client: testClient });
		for (const path of [testDbPath, `${testDbPath}-shm`, `${testDbPath}-wal`]) {
			if (existsSync(path)) unlinkSync(path);
		}
	});

	beforeEach(async () => {
		await clearTables();
	});

	it("keeps active quantities and moods separate from reversed audit events with deterministic ordering", async () => {
		const ownerId = await createTestUser(testClient, { username: "report-audit-owner" });
		const otherId = await createTestUser(testClient, { username: "report-audit-other" });
		const cookie = await buildTestSessionCookie(app, ownerId, "report-audit-owner");
		const medicationId = await seedMedication(ownerId, "Audit medication");
		const otherMedicationId = await seedMedication(otherId, "Other medication");
		const replacementTarget = await seedAsNeededEvent({
			userId: ownerId,
			medicationId,
			eventId: EVENT_A,
			occurredAt: "2026-02-01T08:00:00.000Z",
			quantityMilli: 1000,
			quantityUnit: "pills",
		});
		await seedAsNeededEvent({
			userId: ownerId,
			medicationId,
			eventId: EVENT_B,
			occurredAt: "2026-02-10T09:00:00.000Z",
			recordedAt: "2026-02-20T09:00:00.000Z",
			quantityMilli: 2500,
			quantityUnit: "pills",
			person: "Alice",
			replacesEventId: replacementTarget.id,
			revision: 3,
			journal: { mood: "good", note: "Steady effect" },
		});
		await seedAsNeededEvent({
			userId: ownerId,
			medicationId,
			eventId: EVENT_C,
			occurredAt: "2026-02-11T10:00:00.000Z",
			quantityMilli: 1000,
			quantityUnit: "ml",
			person: "Alice",
			status: "reversed",
			revision: 2,
			journal: { mood: "bad", note: "Reversed note" },
		});
		await seedAsNeededEvent({
			userId: ownerId,
			medicationId,
			eventId: EVENT_D,
			occurredAt: "2026-02-11T10:00:00.000Z",
			quantityMilli: 2000,
			quantityUnit: "application",
			person: "Alice",
			stockEffectMilli: 0,
			stockEffectReason: "non_measurable",
		});
		await seedAsNeededEvent({
			userId: otherId,
			medicationId: otherMedicationId,
			eventId: "00000000-0000-4000-8000-000000000005",
			occurredAt: "2026-02-11T11:00:00.000Z",
			quantityMilli: 9000,
			quantityUnit: "pills",
			journal: { mood: "good", note: "Other owner note" },
		});

		const response = await app.inject({
			method: "POST",
			url: "/medications/report-data",
			headers: { cookie },
			payload: {
				medicationIds: [medicationId],
				startDate: "2026-02-10T00:00:00.000Z",
				endDate: "2026-02-12T00:00:00.000Z",
			},
		});
		expect(response.statusCode).toBe(200);
		const report = response.json()[medicationId];
		expect(report.asNeededIntakesTaken).toBe(2);
		expect(report.asNeededQuantityByUnit).toEqual({ pills: 2.5, application: 2 });
		expect(report.moodSummary).toMatchObject({ good: 1, bad: 0 });
		expect(report.asNeededIntakes.map((entry: { eventId: string }) => entry.eventId)).toEqual([
			EVENT_D,
			EVENT_C,
			EVENT_B,
		]);
		expect(report.asNeededIntakes).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					eventId: EVENT_B,
					status: "active",
					occurredAt: "2026-02-10T09:00:00.000Z",
					recordedAt: "2026-02-20T09:00:00.000Z",
					person: "Alice",
					source: "owner_as_needed",
					stockEffect: 2.5,
					stockEffectReason: "applied",
					replacementForEventId: EVENT_A,
					revision: 3,
					mood: "good",
					note: "Steady effect",
				}),
				expect.objectContaining({
					eventId: EVENT_C,
					status: "reversed",
					stockEffect: 1,
					reversedAt: "2026-02-11T10:00:00.000Z",
					mood: "bad",
					note: "Reversed note",
				}),
				expect.objectContaining({ eventId: EVENT_D, stockEffect: 0, stockEffectReason: "non_measurable" }),
			])
		);
	});

	it("uses occurredAt with inclusive-start/exclusive-end and preserves scheduled report filtering", async () => {
		const ownerId = await createTestUser(testClient, { username: "report-filter-owner" });
		const cookie = await buildTestSessionCookie(app, ownerId, "report-filter-owner");
		const medicationId = await seedMedication(ownerId, "Filter medication");
		await seedAsNeededEvent({
			userId: ownerId,
			medicationId,
			eventId: EVENT_A,
			occurredAt: "2026-02-10T00:00:00.000Z",
			recordedAt: "2026-03-01T00:00:00.000Z",
			quantityMilli: 1000,
			quantityUnit: "pills",
			person: " ALIce ",
		});
		await seedAsNeededEvent({
			userId: ownerId,
			medicationId,
			eventId: EVENT_B,
			occurredAt: "2026-02-11T00:00:00.000Z",
			quantityMilli: 1000,
			quantityUnit: "pills",
			person: "Alice",
		});
		await seedAsNeededEvent({
			userId: ownerId,
			medicationId,
			eventId: EVENT_C,
			occurredAt: "2026-02-10T12:00:00.000Z",
			quantityMilli: 1000,
			quantityUnit: "pills",
			person: "",
		});
		const scheduledDose = await testClient.execute({
			sql: "INSERT INTO dose_tracking (user_id, dose_id, taken_at, dismissed) VALUES (?, ?, ?, 0) RETURNING id",
			args: [
				ownerId,
				`${medicationId}-0-${Date.parse("2026-02-10T08:00:00.000Z")}-Alice`,
				Math.floor(Date.parse("2026-02-10T08:05:00.000Z") / 1000),
			],
		});
		await testClient.execute({
			sql: `INSERT INTO intake_journal (user_id, dose_tracking_id, medication_id, scheduled_for, mood, note)
		      VALUES (?, ?, ?, ?, 'neutral', 'Scheduled snapshot')`,
			args: [
				ownerId,
				Number(scheduledDose.rows[0].id),
				medicationId,
				Math.floor(Date.parse("2026-02-10T08:00:00.000Z") / 1000),
			],
		});

		const response = await app.inject({
			method: "POST",
			url: "/medications/report-data",
			headers: { cookie },
			payload: {
				medicationIds: [medicationId],
				startDate: "2026-02-10T00:00:00.000Z",
				endDate: "2026-02-11T00:00:00.000Z",
				takenByFilter: ["alice"],
			},
		});
		expect(response.statusCode).toBe(200);
		const report = response.json()[medicationId];
		expect(report.asNeededIntakesTaken).toBe(1);
		expect(report.asNeededIntakes).toEqual([expect.objectContaining({ eventId: EVENT_A, person: " ALIce " })]);
		expect(report.dosesTaken).toBe(1);
		expect(report.moodSummary).toMatchObject({ neutral: 1 });
		expect(report.journalEntries).toEqual([
			expect.objectContaining({
				scheduledFor: "2026-02-10T08:00:00.000Z",
				takenAt: "2026-02-10T08:05:00.000Z",
				dismissed: false,
				takenSource: "manual",
				takenByPerson: "Alice",
				mood: "neutral",
				note: "Scheduled snapshot",
			}),
		]);
	});

	describe("Report route scheduled dose day range", () => {
		let cookie: string;
		let ownerId: number;
		let medicationId: number;
		const originalTimezone = process.env.TZ;

		const canonicalDoseId = (day: number) => `${medicationId}-0-${Date.UTC(2026, 11, day)}`;
		const legacyDoseId = (day: number) => `${medicationId}-0-${new Date(2026, 11, day).getTime()}`;

		beforeEach(async () => {
			ownerId = await createTestUser(testClient, { username: "report-day-range-owner" });
			cookie = await buildTestSessionCookie(app, ownerId, "report-day-range-owner");
			medicationId = await seedMedication(ownerId, "Range medication");
		});

		afterEach(() => {
			if (originalTimezone === undefined) delete process.env.TZ;
			else process.env.TZ = originalTimezone;
		});

		async function seedDoses(days: { day: number; doseId: string }[]) {
			for (const { day, doseId } of days) {
				await testClient.execute({
					sql: "INSERT INTO dose_tracking (user_id, dose_id, taken_at, dismissed) VALUES (?, ?, ?, 0)",
					args: [ownerId, doseId, Math.floor(Date.UTC(2026, 11, day, 8) / 1000)],
				});
			}
		}

		const canonicalDays = (days: number[]) => days.map((day) => ({ day, doseId: canonicalDoseId(day) }));

		/** Calendar days (December 2026) of the doses in the report, read from their recorded taken times. */
		async function reportedDays(
			timezone: string,
			startDate: string,
			endDate: string,
			days: { fromDay: string; untilDay: string } | null = null
		): Promise<number[]> {
			await testClient.execute({
				sql: "INSERT INTO user_settings (user_id, timezone) VALUES (?, ?)",
				args: [ownerId, timezone],
			});
			const response = await app.inject({
				method: "POST",
				url: "/medications/report-data",
				headers: { cookie },
				payload: { medicationIds: [medicationId], startDate, endDate, ...days },
			});
			expect(response.statusCode, response.body).toBe(200);
			const report = response.json()[medicationId];
			if (report.dosesTaken === 0) return [];
			const first = new Date(report.firstDoseAt).getUTCDate();
			const last = new Date(report.lastDoseAt).getUTCDate();
			return report.dosesTaken === 1 ? [first] : [first, last];
		}

		it.each([
			["America/New_York", "2026-12-19T05:00:00.000Z", "2026-12-21T05:00:00.000Z"],
			["Pacific/Auckland", "2026-12-18T11:00:00.000Z", "2026-12-20T11:00:00.000Z"],
			["Europe/Berlin", "2026-12-18T23:00:00.000Z", "2026-12-20T23:00:00.000Z"],
			["UTC", "2026-12-19T00:00:00.000Z", "2026-12-21T00:00:00.000Z"],
		])("reports exactly the selected calendar days for a user in %s", async (timezone, startDate, endDate) => {
			await seedDoses(canonicalDays([18, 19, 20, 21]));

			expect(await reportedDays(timezone, startDate, endDate)).toEqual([19, 20]);
		});

		it("keeps the first selected day for a user west of UTC on a UTC server", async () => {
			await seedDoses(canonicalDays([19]));

			const days = await reportedDays("America/New_York", "2026-12-19T05:00:00.000Z", "2026-12-20T05:00:00.000Z");

			expect(days).toEqual([19]);
		});

		it("does not leak the day after the range for a user east of UTC", async () => {
			await seedDoses(canonicalDays([20]));

			const days = await reportedDays("Pacific/Auckland", "2026-12-18T11:00:00.000Z", "2026-12-19T11:00:00.000Z");

			expect(days).toEqual([]);
		});

		it("includes days whose midnight lies inside a range that starts and ends mid-day", async () => {
			await seedDoses(canonicalDays([19, 20, 21, 22]));

			// 10:00 in New York on both boundaries: Dec 19 midnight is before the start, Dec 21 midnight before the end.
			const days = await reportedDays("America/New_York", "2026-12-19T15:00:00.000Z", "2026-12-21T15:00:00.000Z");

			expect(days).toEqual([20, 21]);
		});

		it("reports legacy and canonical rows of a non-UTC server in one range", async () => {
			process.env.TZ = "Europe/Berlin";
			await seedDoses([
				{ day: 19, doseId: legacyDoseId(19) },
				{ day: 20, doseId: canonicalDoseId(20) },
				{ day: 21, doseId: legacyDoseId(21) },
			]);

			expect(await reportedDays("Europe/Berlin", "2026-12-18T23:00:00.000Z", "2026-12-20T23:00:00.000Z")).toEqual([
				19, 20,
			]);
		});

		it("reports legacy rows of a server east of the user's time zone on the selected day", async () => {
			process.env.TZ = "Pacific/Auckland";
			await seedDoses([
				{ day: 19, doseId: legacyDoseId(19) },
				{ day: 20, doseId: legacyDoseId(20) },
			]);

			// Auckland midnight of Dec 19 (Dec 18 11:00Z) lies before the New York range start (Dec 19 05:00Z).
			const days = await reportedDays("America/New_York", "2026-12-19T05:00:00.000Z", "2026-12-20T05:00:00.000Z");

			expect(days).toEqual([19]);
		});

		describe("with explicit calendar days", () => {
			it("reports the picked New York days for an account in UTC", async () => {
				await seedDoses(canonicalDays([18, 19, 20]));

				// Dec 19 00:00 to Dec 20 00:00 in New York is Dec 19 05:00Z to Dec 20 05:00Z.
				const days = await reportedDays("UTC", "2026-12-19T05:00:00.000Z", "2026-12-20T05:00:00.000Z", {
					fromDay: "2026-12-19",
					untilDay: "2026-12-20",
				});

				expect(days).toEqual([19]);
			});

			it("reports the picked Auckland days for an account in UTC-11", async () => {
				await seedDoses(canonicalDays([18, 19, 20, 21]));

				// Dec 19 00:00 to Dec 21 00:00 in Auckland is Dec 18 11:00Z to Dec 20 11:00Z.
				const days = await reportedDays("Pacific/Pago_Pago", "2026-12-18T11:00:00.000Z", "2026-12-20T11:00:00.000Z", {
					fromDay: "2026-12-19",
					untilDay: "2026-12-21",
				});

				expect(days).toEqual([19, 20]);
			});

			it("reports no scheduled dose when the picked range contains no midnight", async () => {
				await seedDoses(canonicalDays([19, 20]));

				const days = await reportedDays("UTC", "2026-12-19T13:00:00.000Z", "2026-12-19T23:00:00.000Z", {
					fromDay: "2026-12-20",
					untilDay: "2026-12-20",
				});

				expect(days).toEqual([]);
			});

			it("matches legacy rows of a non-UTC server by their calendar day", async () => {
				process.env.TZ = "Europe/Berlin";
				await seedDoses([
					{ day: 19, doseId: legacyDoseId(19) },
					{ day: 20, doseId: canonicalDoseId(20) },
					{ day: 21, doseId: legacyDoseId(21) },
				]);

				const days = await reportedDays("UTC", "2026-12-19T05:00:00.000Z", "2026-12-21T05:00:00.000Z", {
					fromDay: "2026-12-19",
					untilDay: "2026-12-21",
				});

				expect(days).toEqual([19, 20]);
			});

			it("keeps the instants for as-needed events and refills", async () => {
				await testClient.execute({
					sql: "INSERT INTO refill_history (user_id, medication_id, packs_added, loose_pills_added, refill_date) VALUES (?, ?, 1, 0, ?), (?, ?, 1, 0, ?)",
					args: [
						ownerId,
						medicationId,
						Math.floor(Date.parse("2026-12-19T12:00:00.000Z") / 1000),
						ownerId,
						medicationId,
						Math.floor(Date.parse("2026-12-20T12:00:00.000Z") / 1000),
					],
				});
				await testClient.execute({
					sql: "INSERT INTO user_settings (user_id, timezone) VALUES (?, 'UTC')",
					args: [ownerId],
				});

				const response = await app.inject({
					method: "POST",
					url: "/medications/report-data",
					headers: { cookie },
					payload: {
						medicationIds: [medicationId],
						startDate: "2026-12-19T05:00:00.000Z",
						endDate: "2026-12-20T05:00:00.000Z",
						fromDay: "2026-12-19",
						untilDay: "2026-12-20",
					},
				});

				expect(response.statusCode, response.body).toBe(200);
				expect(response.json()[medicationId].refills).toHaveLength(1);
			});

			const range = { startDate: "2026-12-19T05:00:00.000Z", endDate: "2026-12-20T05:00:00.000Z" };
			it.each([
				["fromDay without untilDay", { ...range, fromDay: "2026-12-19" }],
				["untilDay without fromDay", { ...range, untilDay: "2026-12-20" }],
				["days without instants", { fromDay: "2026-12-19", untilDay: "2026-12-20" }],
				["a day without zero padding", { ...range, fromDay: "2026-12-9", untilDay: "2026-12-20" }],
				["a date-time instead of a day", { ...range, fromDay: "2026-12-19T00:00:00Z", untilDay: "2026-12-20" }],
				["an impossible calendar day", { ...range, fromDay: "2026-02-30", untilDay: "2026-12-20" }],
				["a day range that ends before it starts", { ...range, fromDay: "2026-12-20", untilDay: "2026-12-19" }],
				["a non-string day", { ...range, fromDay: 20261219, untilDay: "2026-12-20" }],
			])("rejects %s", async (_title, payload) => {
				const response = await app.inject({
					method: "POST",
					url: "/medications/report-data",
					headers: { cookie },
					payload: { medicationIds: [medicationId], ...payload },
				});

				expect(response.statusCode, response.body).toBe(400);
			});
		});
	});

	describe("Report route doses recorded under both the legacy and the canonical dose ID", () => {
		let cookie: string;
		let ownerId: number;
		let medicationId: number;
		const originalTimezone = process.env.TZ;

		const canonicalDoseId = (day: number, person?: string) =>
			`${medicationId}-0-${Date.UTC(2026, 11, day)}${person ? `-${person}` : ""}`;
		const legacyDoseId = (day: number, person?: string) =>
			`${medicationId}-0-${new Date(2026, 11, day).getTime()}${person ? `-${person}` : ""}`;

		beforeEach(async () => {
			ownerId = await createTestUser(testClient, { username: "report-sibling-owner" });
			cookie = await buildTestSessionCookie(app, ownerId, "report-sibling-owner");
			medicationId = await seedMedication(ownerId, "Sibling medication");
			await testClient.execute({
				sql: "INSERT INTO user_settings (user_id, timezone) VALUES (?, 'Europe/Berlin')",
				args: [ownerId],
			});
		});

		afterEach(() => {
			if (originalTimezone === undefined) delete process.env.TZ;
			else process.env.TZ = originalTimezone;
		});

		async function seedRow(input: {
			doseId: string;
			state?: "taken" | "skipped";
			source?: "manual" | "automatic";
			takenHour?: number;
			journal?: { mood: "good" | "bad" | "neutral"; note: string };
		}) {
			const skipped = input.state === "skipped";
			const inserted = await testClient.execute({
				sql: "INSERT INTO dose_tracking (user_id, dose_id, taken_at, dismissed, taken_source) VALUES (?, ?, ?, ?, ?) RETURNING id",
				args: [
					ownerId,
					input.doseId,
					skipped ? 0 : Math.floor(Date.UTC(2026, 11, 19, input.takenHour ?? 8) / 1000),
					skipped ? 1 : 0,
					input.source ?? "manual",
				],
			});
			if (!input.journal) return;
			await testClient.execute({
				sql: "INSERT INTO intake_journal (user_id, dose_tracking_id, medication_id, scheduled_for, mood, note) VALUES (?, ?, ?, ?, ?, ?)",
				args: [
					ownerId,
					Number(inserted.rows[0].id),
					medicationId,
					Math.floor(Date.UTC(2026, 11, 19, 8) / 1000),
					input.journal.mood,
					input.journal.note,
				],
			});
		}

		async function fetchReport(takenByFilter?: string[]) {
			const response = await app.inject({
				method: "POST",
				url: "/medications/report-data",
				headers: { cookie },
				payload: {
					medicationIds: [medicationId],
					startDate: "2026-12-18T23:00:00.000Z",
					endDate: "2026-12-20T23:00:00.000Z",
					fromDay: "2026-12-19",
					untilDay: "2026-12-21",
					takenByFilter,
				},
			});
			expect(response.statusCode, response.body).toBe(200);
			return response.json()[medicationId];
		}

		it("counts a canonical row and its legacy sibling of one taken dose once", async () => {
			process.env.TZ = "Europe/Berlin";
			await seedRow({ doseId: canonicalDoseId(19) });
			await seedRow({ doseId: legacyDoseId(19), takenHour: 9 });
			await seedRow({ doseId: canonicalDoseId(20) });

			const report = await fetchReport();

			expect(report.dosesTaken).toBe(2);
			expect(report.dosesSkipped).toBe(0);
		});

		it.each([
			["a skipped legacy sibling", "canonical", "legacy"],
			["a skipped canonical sibling", "legacy", "canonical"],
		])("lets the taken row win once over %s", async (_title, takenForm, skippedForm) => {
			process.env.TZ = "Europe/Berlin";
			const doseIdFor = (form: string) => (form === "legacy" ? legacyDoseId(19) : canonicalDoseId(19));
			await seedRow({ doseId: doseIdFor(takenForm), state: "taken" });
			await seedRow({ doseId: doseIdFor(skippedForm), state: "skipped" });

			const report = await fetchReport();

			expect(report.dosesTaken).toBe(1);
			expect(report.dosesSkipped).toBe(0);
		});

		it("counts two skipped siblings of one dose once", async () => {
			process.env.TZ = "Europe/Berlin";
			await seedRow({ doseId: canonicalDoseId(19), state: "skipped" });
			await seedRow({ doseId: legacyDoseId(19), state: "skipped" });

			const report = await fetchReport();

			expect(report.dosesTaken).toBe(0);
			expect(report.dosesSkipped).toBe(1);
		});

		it("takes the source of the effective row when siblings differ", async () => {
			process.env.TZ = "Europe/Berlin";
			await seedRow({ doseId: legacyDoseId(19), source: "automatic" });
			await seedRow({ doseId: canonicalDoseId(19), source: "manual" });

			const report = await fetchReport();

			expect(report.dosesTaken).toBe(1);
			expect(report.automaticDosesTaken).toBe(0);
		});

		it("counts one dose per person when a person's dose exists under both ID forms", async () => {
			process.env.TZ = "Europe/Berlin";
			await seedRow({ doseId: canonicalDoseId(19, "Alice") });
			await seedRow({ doseId: legacyDoseId(19, "Alice") });
			await seedRow({ doseId: canonicalDoseId(19, "Bob") });

			expect((await fetchReport()).dosesTaken).toBe(2);
			expect((await fetchReport(["alice"])).dosesTaken).toBe(1);
		});

		it("reports the journal entry of the sibling row when the effective row has none", async () => {
			process.env.TZ = "Europe/Berlin";
			await seedRow({ doseId: canonicalDoseId(19), state: "taken" });
			await seedRow({ doseId: legacyDoseId(19), state: "skipped", journal: { mood: "good", note: "Sibling note" } });

			const report = await fetchReport();

			expect(report.dosesTaken).toBe(1);
			expect(report.journalEntries).toEqual([
				expect.objectContaining({ dismissed: false, mood: "good", note: "Sibling note" }),
			]);
			expect(report.moodSummary.good).toBe(1);
		});

		it("reports only the effective row's journal entry when both siblings have one", async () => {
			process.env.TZ = "Europe/Berlin";
			await seedRow({ doseId: legacyDoseId(19), journal: { mood: "bad", note: "Legacy note" } });
			await seedRow({ doseId: canonicalDoseId(19), journal: { mood: "good", note: "Canonical note" } });

			const report = await fetchReport();

			expect(report.journalEntries).toHaveLength(1);
			expect(report.journalEntries[0]).toEqual(expect.objectContaining({ mood: "good", note: "Canonical note" }));
			expect(report.moodSummary).toEqual(expect.objectContaining({ good: 1, bad: 0 }));
		});

		it.each(["Europe/Berlin", "UTC"])(
			"keeps unaffected single rows unchanged on a %s server",
			async (serverTimezone) => {
				process.env.TZ = serverTimezone;
				await seedRow({ doseId: canonicalDoseId(19), journal: { mood: "good", note: "Canonical note" } });
				await seedRow({ doseId: legacyDoseId(20), state: "skipped" });

				const report = await fetchReport();

				expect(report.dosesTaken).toBe(1);
				expect(report.dosesSkipped).toBe(1);
				expect(report.journalEntries).toHaveLength(1);
				expect(report.moodSummary.good).toBe(1);
			}
		);
	});
});
