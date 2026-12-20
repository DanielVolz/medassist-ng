import { rmSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { buildTestApp, closeTestApp } from "./setup.js";

const { testClient, testDb, dataDir, sendPushNotificationMock, duringStockEffectRead } = vi.hoisted(() => {
	const { createClient } = require("@libsql/client");
	const { drizzle } = require("drizzle-orm/libsql");
	const { mkdtempSync: makeTempDir } = require("node:fs");
	const { tmpdir: getTmpDir } = require("node:os");
	const { join: joinPath } = require("node:path");
	const client = createClient({ url: ":memory:" });
	return {
		testClient: client,
		testDb: drizzle(client),
		dataDir: makeTempDir(joinPath(getTmpDir(), "medassist-intake-identity-")),
		sendPushNotificationMock: vi.fn(),
		duringStockEffectRead: { run: undefined as (() => Promise<void>) | undefined },
	};
});

vi.mock("../db/client.js", () => ({ db: testDb, migrationsReady: Promise.resolve() }));
vi.mock("../db/path-utils.js", () => ({ getDataDir: () => dataDir }));
vi.mock("../plugins/env.js", () => ({ env: { PUBLIC_APP_URL: undefined, CORS_ORIGINS: "*" } }));
// Lets a test act while the scheduler awaits the stock effects, after it has read the user's dose rows.
vi.mock("../services/as-needed-intakes-service.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../services/as-needed-intakes-service.js")>();
	return {
		...actual,
		getActiveAsNeededStockEffectsMilli: vi.fn(
			async (...args: Parameters<typeof actual.getActiveAsNeededStockEffectsMilli>) => {
				await duringStockEffectRead.run?.();
				return actual.getActiveAsNeededStockEffectsMilli(...args);
			}
		),
	};
});
vi.mock("../services/notification-actions-service.js", () => ({
	createNotificationActionContext: vi.fn(async () => null),
	storeNotificationActionGroupNtfyMessageId: vi.fn(),
}));
vi.mock("../services/notifications/delivery.js", () => ({
	getSmtpConfig: vi.fn(() => ({ host: undefined, user: undefined, pass: undefined, port: 587, secure: false })),
	sendEmailNotification: vi.fn(),
	sendPushNotification: sendPushNotificationMock,
}));
vi.mock("../services/notifications/state.js", () => ({
	updateReminderSentTime: vi.fn(),
	updateUserReminderSentTime: vi.fn(),
}));

const { checkAndSendIntakeRemindersForUser } = await import("../services/intake-reminder-scheduler.js");

const USER_ID = 1;
const MEDICATION_ID = 7;
const originalTimezone = process.env.TZ;

type Settings = Record<string, unknown>;

/** The server runs on UTC; the user's calendar day differs from the UTC date at the chosen instant. */
const zoneCases = [
	{ userTimezone: "America/Los_Angeles", now: "2026-12-21T02:00:00.000Z", markedAt: "2026-12-21T01:00:00.000Z" },
	{ userTimezone: "Pacific/Auckland", now: "2026-12-20T05:00:00.000Z", markedAt: "2026-12-19T20:00:00.000Z" },
	{ userTimezone: "Europe/Berlin", now: "2026-12-20T12:00:00.000Z", markedAt: "2026-12-19T23:30:00.000Z" },
];

const canonicalDoseId = (day: number, intakeIndex = 0) => `${MEDICATION_ID}-${intakeIndex}-${Date.UTC(2026, 11, day)}`;
// Evaluated after the server time zone is set: the local-midnight form older versions wrote.
const legacyDoseId = (day: number, intakeIndex = 0) =>
	`${MEDICATION_ID}-${intakeIndex}-${new Date(2026, 11, day).getTime()}`;

function setClock(serverTimezone: string, now: string) {
	process.env.TZ = serverTimezone;
	vi.setSystemTime(new Date(now));
}

async function insertMedication(
	startTimes: string[],
	medicationId = MEDICATION_ID,
	packCount = 10,
	startDate = "2026-12-01",
	takenBy: string | null = null
) {
	const intakes = startTimes.map((time) => ({
		usage: 1,
		every: 1,
		start: `${startDate}T${time}:00.000`,
		takenBy,
		intakeRemindersEnabled: true,
	}));
	await testClient.execute({
		sql: `INSERT INTO medications (
			id, user_id, name, medication_form, package_type,
			pack_count, blisters_per_pack, pills_per_blister, loose_tablets, stock_adjustment,
			usage_json, every_json, start_json, intakes_json, intake_reminders_enabled
		) VALUES (?, ?, 'Identity Med', 'tablet', 'blister', ?, 1, 10, 10, 0, '[]', '[]', '[]', ?, 1)`,
		args: [medicationId, USER_ID, packCount, JSON.stringify(intakes)],
	});
}

/** A skipped row stores takenAt as epoch 0, as markDoseSkippedForUser writes it. */
async function insertDose(doseId: string, state: "taken" | "skipped", takenAtIso?: string) {
	const takenAtSeconds = state === "skipped" ? 0 : Math.floor(new Date(takenAtIso ?? 0).getTime() / 1000);
	await testClient.execute({
		sql: "INSERT INTO dose_tracking (user_id, dose_id, dismissed, taken_at, taken_source) VALUES (?, ?, ?, ?, 'manual')",
		args: [USER_ID, doseId, state === "skipped" ? 1 : 0, takenAtSeconds],
	});
}

/** An as-needed anchor: a dose row that an as-needed event points at, here under a scheduled dose's identity. */
async function insertAnchor(doseId: string) {
	await insertDose(doseId, "taken", "2026-12-20T00:00:00.000Z");
	const row = await testClient.execute({ sql: "SELECT id FROM dose_tracking WHERE dose_id = ?", args: [doseId] });
	await testClient.execute({
		sql: `INSERT INTO as_needed_intake_events (
			event_id, user_id, medication_id, dose_tracking_id, idempotency_key_hash, request_fingerprint,
			occurred_at, recorded_at, quantity_milli, quantity_unit
		) VALUES ('00000000-0000-4000-8000-000000000001', ?, ?, ?, 'key-hash', 'fingerprint', 1, 1, 1000, 'pills')`,
		args: [USER_ID, MEDICATION_ID, Number(row.rows[0].id)],
	});
}

async function readDoseRows(): Promise<Array<{ doseId: string; dismissed: boolean; takenSource: string }>> {
	const result = await testClient.execute({
		sql: "SELECT dose_id, dismissed, taken_source FROM dose_tracking WHERE user_id = ? ORDER BY dose_id ASC",
		args: [USER_ID],
	});
	return result.rows.map((row: { dose_id: unknown; dismissed: unknown; taken_source: unknown }) => ({
		doseId: String(row.dose_id),
		dismissed: Number(row.dismissed) === 1,
		takenSource: String(row.taken_source),
	}));
}

/** The WHERE clause and bound arguments of a SELECT on dose_tracking; the projected columns do not matter. */
type DoseTrackingRead = { where: string; args: unknown[] };

/** The SELECT statements that read dose_tracking rows. */
function recordDoseTrackingReads(): DoseTrackingRead[] {
	const reads: DoseTrackingRead[] = [];
	const execute = testClient.execute.bind(testClient);
	vi.spyOn(testClient, "execute").mockImplementation((...args: unknown[]) => {
		const statement = args[0] as { sql: string; args: unknown[] };
		if (/^select .* from "dose_tracking"/i.test(statement.sql)) {
			reads.push({ where: statement.sql.slice(statement.sql.indexOf(" where ") + 1), args: statement.args });
		}
		return execute(...(args as Parameters<typeof execute>));
	});
	return reads;
}

/** Stock reads taken doses only: the predicate is `dismissed = false`, not merely a selected column. */
const stockRead: DoseTrackingRead = {
	where: 'where ("dose_tracking"."user_id" = ? and "dose_tracking"."dismissed" = ?)',
	args: [USER_ID, 0],
};

/** The handled-dose read is bounded to the candidates' rows, taken or skipped, by `dose_id in (...)`. */
const candidateRead = (...doseIds: string[]): DoseTrackingRead => ({
	where: `where ("dose_tracking"."user_id" = ? and "dose_tracking"."dose_id" in (${doseIds.map(() => "?").join(", ")}))`,
	args: [USER_ID, ...doseIds],
});

function createLogger() {
	return { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
}

async function runCheck(settings: Settings, logger = createLogger()) {
	await checkAndSendIntakeRemindersForUser(
		{
			userId: USER_ID,
			language: "en-US",
			stockCalculationMode: "automatic",
			emailEnabled: false,
			notificationEmail: null,
			emailIntakeReminders: false,
			shoutrrrEnabled: false,
			shoutrrrUrl: null,
			shoutrrrIntakeReminders: false,
			repeatRemindersEnabled: false,
			reminderRepeatIntervalMinutes: 30,
			maxNaggingReminders: 5,
			skipRemindersForTakenDoses: false,
			...settings,
		} as never,
		logger as never
	);
	return logger;
}

const pushSettings = {
	stockCalculationMode: "manual",
	shoutrrrEnabled: true,
	shoutrrrUrl: "pushover://user@token",
	shoutrrrIntakeReminders: true,
	skipRemindersForTakenDoses: true,
};

describe("intake reminders identify a handled dose by its dose ID", () => {
	let context: Awaited<ReturnType<typeof buildTestApp>>;

	beforeAll(async () => {
		context = await buildTestApp({ client: testClient });
	});

	afterAll(async () => {
		await closeTestApp(context);
		rmSync(dataDir, { recursive: true, force: true });
	});

	beforeEach(async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		duringStockEffectRead.run = undefined;
		sendPushNotificationMock.mockReset();
		sendPushNotificationMock.mockResolvedValue({ success: true });
		await testClient.execute("DROP TRIGGER IF EXISTS simulate_concurrent_dose");
		for (const table of ["as_needed_intake_events", "dose_tracking", "medications", "user_settings", "users"]) {
			await testClient.execute(`DELETE FROM ${table}`);
		}
		await testClient.execute(
			"INSERT INTO users (id, username, auth_provider, is_active) VALUES (1, 'owner', 'local', 1)"
		);
		rmSync(join(dataDir, "intake-reminder-state.json"), { force: true });
	});

	afterEach(() => {
		vi.restoreAllMocks();
		vi.useRealTimers();
		if (originalTimezone === undefined) delete process.env.TZ;
		else process.env.TZ = originalTimezone;
	});

	describe("automatic stock mode: auto-marking", () => {
		describe.each(zoneCases)("UTC server, user in $userTimezone", ({ userTimezone, now, markedAt }) => {
			beforeEach(async () => {
				setClock("UTC", now);
				await insertMedication(["00:30"]);
			});

			it("does not insert a second row for a skipped dose", async () => {
				await insertDose(canonicalDoseId(20), "skipped");

				const logger = await runCheck({ timezone: userTimezone });

				expect(await readDoseRows()).toEqual([{ doseId: canonicalDoseId(20), dismissed: true, takenSource: "manual" }]);
				expect(logger.error).not.toHaveBeenCalled();
			});

			it("does not insert a second row for a dose taken outside the zone-shifted day bounds", async () => {
				await insertDose(canonicalDoseId(20), "taken", markedAt);

				await runCheck({ timezone: userTimezone });

				expect(await readDoseRows()).toEqual([
					{ doseId: canonicalDoseId(20), dismissed: false, takenSource: "manual" },
				]);
			});

			it("still auto-marks a due dose without any row exactly once", async () => {
				await runCheck({ timezone: userTimezone });
				await runCheck({ timezone: userTimezone });

				expect(await readDoseRows()).toEqual([
					{ doseId: canonicalDoseId(20), dismissed: false, takenSource: "automatic" },
				]);
			});
		});

		it("does not insert a second row for a dose skipped under its legacy ID form", async () => {
			setClock("Europe/Berlin", "2026-12-20T12:00:00.000Z");
			await insertMedication(["00:30"]);
			expect(legacyDoseId(20)).not.toBe(canonicalDoseId(20));
			await insertDose(legacyDoseId(20), "skipped");

			const logger = await runCheck({ timezone: "Europe/Berlin" });

			expect(await readDoseRows()).toEqual([{ doseId: legacyDoseId(20), dismissed: true, takenSource: "manual" }]);
			expect(logger.error).not.toHaveBeenCalled();
		});

		it("does not insert a second row for a dose taken under its legacy ID form", async () => {
			setClock("Europe/Berlin", "2026-12-20T12:00:00.000Z");
			await insertMedication(["00:30"]);
			await insertDose(legacyDoseId(20), "taken", "2026-12-19T23:30:00.000Z");

			await runCheck({ timezone: "Europe/Berlin" });

			expect(await readDoseRows()).toEqual([{ doseId: legacyDoseId(20), dismissed: false, takenSource: "manual" }]);
		});

		describe("reads of the user's dose history", () => {
			beforeEach(async () => {
				setClock("UTC", "2026-12-20T12:00:00.000Z");
				// Rows of other days and another medication, one of them skipped, must not matter to today's dose.
				await insertDose(canonicalDoseId(10), "taken", "2026-12-10T00:30:00.000Z");
				await insertDose(canonicalDoseId(11), "skipped");
				await insertDose(`99-0-${Date.UTC(2026, 11, 20)}`, "skipped");
			});

			it("reads only the due dose's rows to decide what is handled, and only taken rows for stock", async () => {
				await insertMedication(["00:30"]);
				const reads = recordDoseTrackingReads();

				await runCheck({ timezone: "UTC" });

				// Candidates first, then stock; no other read of the user's rows.
				expect(reads).toEqual([candidateRead(canonicalDoseId(20)), stockRead]);
				expect((await readDoseRows()).filter((row) => row.takenSource === "automatic")).toEqual([
					{ doseId: canonicalDoseId(20), dismissed: false, takenSource: "automatic" },
				]);
			});

			it("reads no dose rows while no dose is due", async () => {
				await insertMedication(["18:00"]);
				const reads = recordDoseTrackingReads();

				await runCheck({ timezone: "UTC" });

				expect(reads).toEqual([]);
			});

			it("still leaves a skipped due dose alone when unrelated rows exist", async () => {
				await insertMedication(["00:30"]);
				await insertDose(canonicalDoseId(20), "skipped");

				await runCheck({ timezone: "UTC" });

				expect((await readDoseRows()).filter((row) => row.doseId === canonicalDoseId(20))).toEqual([
					{ doseId: canonicalDoseId(20), dismissed: true, takenSource: "manual" },
				]);
			});
		});

		it("keeps going when a row for the dose appears between the read and the insert", async () => {
			setClock("UTC", "2026-12-20T12:00:00.000Z");
			await insertMedication(["00:30", "06:00"]);
			await insertDose(canonicalDoseId(19, 0), "taken", "2026-12-19T00:30:00.000Z");
			await insertDose(canonicalDoseId(19, 1), "taken", "2026-12-19T06:00:00.000Z");
			// A concurrent writer records the first dose right before the scheduler inserts its automatic row.
			await testClient.execute(`CREATE TRIGGER simulate_concurrent_dose BEFORE INSERT ON dose_tracking
				WHEN NEW.taken_source = 'automatic' AND NEW.dose_id = '${canonicalDoseId(20, 0)}'
				BEGIN
					INSERT INTO dose_tracking (user_id, dose_id, dismissed, taken_at, taken_source)
					VALUES (NEW.user_id, NEW.dose_id, 0, 1, 'manual');
				END`);

			const logger = await runCheck({ timezone: "UTC" });

			const todayRows = (await readDoseRows()).filter((row) => row.doseId.includes(`-${Date.UTC(2026, 11, 20)}`));
			expect(todayRows).toEqual([
				{ doseId: canonicalDoseId(20, 0), dismissed: false, takenSource: "manual" },
				{ doseId: canonicalDoseId(20, 1), dismissed: false, takenSource: "automatic" },
			]);
			expect(logger.error).not.toHaveBeenCalled();
			expect(logger.info).toHaveBeenCalledWith(
				expect.stringContaining("Auto-mark skipped because the dose was recorded concurrently")
			);
			expect(logger.info).toHaveBeenCalledWith("[IntakeReminder] Auto-mark completed for userId=1: inserted=1");
		});
	});

	describe("manual stock mode: skipRemindersForTakenDoses", () => {
		describe.each(zoneCases)("UTC server, user in $userTimezone", ({ userTimezone, now, markedAt }) => {
			// The advance reminder fires ten minutes before the next occurrence, which is today's dose by its ID.
			const reminderTime = (nowIso: string) => new Date(new Date(nowIso).getTime() + 10 * 60_000);
			const nextDoseId = (nowIso: string) => {
				const next = reminderTime(nowIso);
				return `${MEDICATION_ID}-0-${Date.UTC(next.getUTCFullYear(), next.getUTCMonth(), next.getUTCDate())}`;
			};
			const startTimeOfDay = (nowIso: string) => reminderTime(nowIso).toISOString().slice(11, 16);

			beforeEach(async () => {
				setClock("UTC", now);
				await insertMedication([startTimeOfDay(now)]);
			});

			it("sends the reminder while the dose has no row", async () => {
				await runCheck({ ...pushSettings, timezone: userTimezone });

				expect(sendPushNotificationMock).toHaveBeenCalledTimes(1);
			});

			it("suppresses the reminder for a dose taken outside the zone-shifted day bounds", async () => {
				await insertDose(nextDoseId(now), "taken", markedAt);

				await runCheck({ ...pushSettings, timezone: userTimezone });

				expect(sendPushNotificationMock).not.toHaveBeenCalled();
			});

			it("suppresses the reminder for a skipped dose", async () => {
				await insertDose(nextDoseId(now), "skipped");

				await runCheck({ ...pushSettings, timezone: userTimezone });

				expect(sendPushNotificationMock).not.toHaveBeenCalled();
			});

			it("keeps the reminder for a dose of another day", async () => {
				await insertDose(`${MEDICATION_ID}-0-${Date.UTC(2026, 10, 1)}`, "taken", markedAt);

				await runCheck({ ...pushSettings, timezone: userTimezone });

				expect(sendPushNotificationMock).toHaveBeenCalledTimes(1);
			});
		});

		describe("repeat reminders for a Los Angeles user on a UTC server", () => {
			// Los Angeles shows 2026-12-20 18:20 while the UTC server is already on 2026-12-21.
			const settings = {
				...pushSettings,
				timezone: "America/Los_Angeles",
				repeatRemindersEnabled: true,
				reminderRepeatIntervalMinutes: 300,
			};

			beforeEach(async () => {
				setClock("UTC", "2026-12-21T02:20:00.000Z");
				await insertMedication(["23:50"]);
				await runCheck(settings);
				expect(sendPushNotificationMock).toHaveBeenCalledTimes(1);
				sendPushNotificationMock.mockClear();
				// One repeat interval later, still 2026-12-20 for the user.
				setClock("UTC", "2026-12-21T07:21:00.000Z");
			});

			it("sends the repeat reminder while the dose has no row", async () => {
				await runCheck(settings);

				expect(sendPushNotificationMock).toHaveBeenCalledTimes(1);
			});

			it("stops the repeat reminder for a dose taken outside the zone-shifted day bounds", async () => {
				await insertDose(canonicalDoseId(20), "taken", "2026-12-21T07:00:00.000Z");

				await runCheck(settings);

				expect(sendPushNotificationMock).not.toHaveBeenCalled();
			});

			it("stops the repeat reminder for a skipped dose", async () => {
				await insertDose(canonicalDoseId(20), "skipped");

				await runCheck(settings);

				expect(sendPushNotificationMock).not.toHaveBeenCalled();
			});
		});

		describe("reads of the user's dose history", () => {
			beforeEach(async () => {
				setClock("UTC", "2026-12-20T12:00:00.000Z");
				await insertMedication(["12:10"]);
				await insertDose(canonicalDoseId(10), "taken", "2026-12-10T12:10:00.000Z");
				await insertDose(canonicalDoseId(11), "skipped");
				await insertDose(`99-0-${Date.UTC(2026, 11, 20)}`, "skipped");
			});

			it("reads only the reminded dose's rows to suppress, and only taken rows for stock", async () => {
				await insertDose(canonicalDoseId(20), "skipped");
				const reads = recordDoseTrackingReads();

				await runCheck({ ...pushSettings, timezone: "UTC" });

				// Stock first, then the candidates right before suppression; no other read of the user's rows.
				expect(reads).toEqual([stockRead, candidateRead(canonicalDoseId(20))]);
				expect(sendPushNotificationMock).not.toHaveBeenCalled();
			});

			it("sends the reminder when only unrelated rows exist", async () => {
				await runCheck({ ...pushSettings, timezone: "UTC" });

				expect(sendPushNotificationMock).toHaveBeenCalledTimes(1);
			});

			it("reads no suppression rows when the filter is off", async () => {
				const reads = recordDoseTrackingReads();

				await runCheck({ ...pushSettings, skipRemindersForTakenDoses: false, timezone: "UTC" });

				expect(reads).toEqual([stockRead]);
				expect(sendPushNotificationMock).toHaveBeenCalledTimes(1);
			});
		});

		describe("a dose handled while the reminder is being prepared", () => {
			beforeEach(async () => {
				setClock("UTC", "2026-12-20T12:00:00.000Z");
				// The advance reminder for today's dose is due ten minutes ahead.
				await insertMedication(["12:10"]);
			});

			it("sends the reminder when nothing is recorded meanwhile", async () => {
				duringStockEffectRead.run = async () => undefined;

				await runCheck({ ...pushSettings, timezone: "UTC" });

				expect(sendPushNotificationMock).toHaveBeenCalledTimes(1);
			});

			it.each(["taken", "skipped"] as const)("suppresses the reminder for a dose %s meanwhile", async (state) => {
				duringStockEffectRead.run = () => insertDose(canonicalDoseId(20), state, "2026-12-20T12:00:00.000Z");

				await runCheck({ ...pushSettings, timezone: "UTC" });

				expect(sendPushNotificationMock).not.toHaveBeenCalled();
			});
		});

		it("suppresses the reminder for a dose skipped under its legacy ID form", async () => {
			setClock("Europe/Berlin", "2026-12-20T12:00:00.000Z");
			// 12:00Z is 13:00 in Berlin, so the dose at 13:10 server time is due in ten minutes.
			await insertMedication(["13:10"]);
			expect(legacyDoseId(20)).not.toBe(canonicalDoseId(20));
			await insertDose(legacyDoseId(20), "skipped");

			await runCheck({ ...pushSettings, timezone: "Europe/Berlin" });

			expect(sendPushNotificationMock).not.toHaveBeenCalled();
		});
	});

	// A medication holds at most 12 intakes, so 25 medications give 300 candidate doses and, with a legacy form each,
	// 600 lookup forms: more than one chunk of 500. The doses of the last medications sit in the second chunk, so a
	// boundary error there would lose a handled dose.
	describe("more candidate doses than one lookup chunk", () => {
		const firstMedicationId = 100;
		const medicationCount = 25;
		const intakesPerMedication = 12;
		const candidateCount = medicationCount * intakesPerMedication;
		const dayKey = Date.UTC(2026, 11, 20);
		const canonicalId = (medicationId: number, intakeIndex: number) => `${medicationId}-${intakeIndex}-${dayKey}`;
		const legacyId = (medicationId: number, intakeIndex: number) =>
			`${medicationId}-${intakeIndex}-${new Date(2026, 11, 20).getTime()}`;
		// Candidate number 252 is the first dose of the 22nd medication; its lookup forms start at index 504.
		const skippedCanonical = canonicalId(121, 0);
		// Evaluated after the server time zone is set, like legacyDoseId.
		const takenLegacy = () => legacyId(124, 11);

		async function insertMedications(startTime: string) {
			for (let offset = 0; offset < medicationCount; offset += 1) {
				await insertMedication(
					Array.from({ length: intakesPerMedication }, () => startTime),
					firstMedicationId + offset,
					100
				);
			}
			await insertDose(skippedCanonical, "skipped");
			await insertDose(takenLegacy(), "taken", "2026-12-19T23:30:00.000Z");
		}

		beforeEach(() => {
			setClock("Europe/Berlin", "2026-12-20T12:00:00.000Z");
			expect(legacyId(124, 11)).not.toBe(canonicalId(124, 11));
		});

		it("does not insert a second row for doses handled in the second chunk when auto-marking", async () => {
			await insertMedications("00:30");

			const logger = await runCheck({ timezone: "Europe/Berlin" });

			const rows = await readDoseRows();
			expect(rows).toHaveLength(candidateCount);
			expect(rows.filter((row) => row.takenSource === "manual").map((row) => row.doseId)).toEqual(
				[skippedCanonical, takenLegacy()].sort()
			);
			expect(logger.error).not.toHaveBeenCalled();
		});

		it("suppresses reminders for doses handled in the second chunk and keeps the others", async () => {
			await insertMedications("13:10");
			await runCheck({ ...pushSettings, timezone: "Europe/Berlin" });

			expect(sendPushNotificationMock).toHaveBeenCalledTimes(1);
			const message = String(sendPushNotificationMock.mock.calls[0][2]);
			const reminderLines = message.split("\n").filter((line) => line.startsWith("•"));
			expect(reminderLines).toHaveLength(candidateCount - 2);
		});
	});

	describe("as-needed anchors on a scheduled identity", () => {
		const forms = [
			{ form: "canonical", doseId: () => canonicalDoseId(20) },
			{ form: "legacy", doseId: () => legacyDoseId(20) },
		];

		beforeEach(() => {
			setClock("Europe/Berlin", "2026-12-20T12:00:00.000Z");
			expect(legacyDoseId(20)).not.toBe(canonicalDoseId(20));
		});

		it.each(forms)("does not auto-mark over a $form anchor and warns", async ({ doseId }) => {
			await insertMedication(["00:30"]);
			await insertAnchor(doseId());

			const logger = await runCheck({ timezone: "Europe/Berlin" });

			expect(await readDoseRows()).toEqual([{ doseId: doseId(), dismissed: false, takenSource: "manual" }]);
			expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("reserved anchor"));
		});

		it.each(forms)("still sends the reminder for a dose whose identity a $form anchor occupies", async ({ doseId }) => {
			// 12:00Z is 13:00 in Berlin, so the dose at 13:10 server time is due in ten minutes.
			await insertMedication(["13:10"]);
			await insertAnchor(doseId());

			await runCheck({ ...pushSettings, timezone: "Europe/Berlin" });

			expect(sendPushNotificationMock).toHaveBeenCalledTimes(1);
		});
	});

	describe("auto-mark across the New York fall-back", () => {
		// 2026-11-01 06:00Z ends daylight time in New York. At 05:30Z New York shows 01:30, and the 06:15Z instant
		// shows as 01:15, which reads as earlier although it is still 45 minutes away.
		it("does not mark a dose that is still in the future, and marks it once it is due", async () => {
			setClock("UTC", "2026-11-01T05:30:00.000Z");
			await insertMedication(["06:15"], MEDICATION_ID, 10, "2026-10-01");

			await runCheck({ timezone: "America/New_York" });
			expect(await readDoseRows()).toEqual([]);

			vi.setSystemTime(new Date("2026-11-01T06:15:00.000Z"));
			await runCheck({ timezone: "America/New_York" });
			expect(await readDoseRows()).toEqual([
				{ doseId: `${MEDICATION_ID}-0-${Date.UTC(2026, 10, 1)}`, dismissed: false, takenSource: "automatic" },
			]);
		});
	});

	describe("intakes assigned to a person", () => {
		// The suffix is part of the dose ID; a hyphen in the name must not break the lookup forms.
		const person = "Mary-Jane";
		const forms = [
			{ form: "canonical", doseId: () => `${canonicalDoseId(20)}-${person}` },
			{ form: "legacy", doseId: () => `${legacyDoseId(20)}-${person}` },
		];
		const otherPersonDoseId = `${canonicalDoseId(20)}-Bob`;

		beforeEach(() => {
			setClock("Europe/Berlin", "2026-12-20T12:00:00.000Z");
			expect(legacyDoseId(20)).not.toBe(canonicalDoseId(20));
		});

		it.each(forms)("does not auto-mark a dose handled under its $form ID", async ({ doseId }) => {
			await insertMedication(["00:30"], MEDICATION_ID, 10, "2026-12-01", person);
			await insertDose(doseId(), "taken", "2026-12-19T23:30:00.000Z");

			await runCheck({ timezone: "Europe/Berlin" });

			expect(await readDoseRows()).toEqual([{ doseId: doseId(), dismissed: false, takenSource: "manual" }]);
		});

		it("auto-marks the dose when only another person's dose is recorded", async () => {
			await insertMedication(["00:30"], MEDICATION_ID, 10, "2026-12-01", person);
			await insertDose(otherPersonDoseId, "taken", "2026-12-19T23:30:00.000Z");

			await runCheck({ timezone: "Europe/Berlin" });

			expect(await readDoseRows()).toEqual([
				{ doseId: otherPersonDoseId, dismissed: false, takenSource: "manual" },
				{ doseId: `${canonicalDoseId(20)}-${person}`, dismissed: false, takenSource: "automatic" },
			]);
		});

		it.each(forms)("suppresses the reminder for a dose skipped under its $form ID", async ({ doseId }) => {
			// 12:00Z is 13:00 in Berlin, so the dose at 13:10 server time is due in ten minutes.
			await insertMedication(["13:10"], MEDICATION_ID, 10, "2026-12-01", person);
			await insertDose(doseId(), "skipped");

			await runCheck({ ...pushSettings, timezone: "Europe/Berlin" });

			expect(sendPushNotificationMock).not.toHaveBeenCalled();
		});

		it("keeps the reminder when only another person's dose is skipped", async () => {
			await insertMedication(["13:10"], MEDICATION_ID, 10, "2026-12-01", person);
			await insertDose(otherPersonDoseId, "skipped");

			await runCheck({ ...pushSettings, timezone: "Europe/Berlin" });

			expect(sendPushNotificationMock).toHaveBeenCalledTimes(1);
		});
	});
});
