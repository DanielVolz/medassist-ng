import { getDoseDayKeyMs } from "@medassist/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getDoseDayKeyInTimezone } from "../utils/dose-id.js";
import {
	cleanOldIntakeReminders,
	getTodaysIntakes,
	type Intake,
	type IntakeReminderEntry,
} from "../utils/scheduler-utils.js";

const originalTimezone = process.env.TZ;
const DAY_MS = 86_400_000;
const HALF_HOUR_MS = 30 * 60_000;
// The sweeps make tens of thousands of calls that each format time zones, so a loaded runner needs more than the default.
const SWEEP_TIMEOUT_MS = 60_000;

/**
 * Intake starts are zone-less wall-clock strings, so an occurrence belongs to the calendar date it shows on the
 * wall. "Today" for a user is therefore a calendar date, and the day key in a scheduled dose ID names the same date.
 */
const serverZones = ["UTC", "Europe/Berlin", "America/New_York", "Pacific/Auckland"];
const userZones = ["UTC", "America/Los_Angeles", "Pacific/Auckland", "Pacific/Kiritimati"];
// Every 2026 clock change of the zones above, with the surrounding hours of the day before and after, plus a year
// boundary: US spring-forward (Mar 8) and fall-back (Nov 1), EU spring-forward (Mar 29) and fall-back (Oct 25), and
// Auckland fall-back (Apr 5) and spring-forward (Sep 27).
const centerDays = ["2026-03-08", "2026-03-29", "2026-04-05", "2026-09-27", "2026-10-25", "2026-11-01", "2026-12-31"];
const startTimes = ["00:00", "02:30", "23:30"];

function dayKeyOf(day: string): number {
	const [year, month, date] = day.split("-").map(Number);
	return Date.UTC(year, month - 1, date);
}

function intakeOf(start: string, extra: Partial<Intake> = {}): Intake {
	return { usage: 1, every: 1, start, takenBy: null, intakeRemindersEnabled: true, ...extra };
}

function expectedOccurrenceCount(intake: Intake, todayKey: number): number {
	const dayDiff = (todayKey - dayKeyOf(intake.start.slice(0, 10))) / DAY_MS;
	if (dayDiff < 0) return 0;
	if (intake.scheduleMode === "weekdays") {
		const weekday = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"][new Date(todayKey).getUTCDay()];
		return intake.weekdays?.includes(weekday as never) ? 1 : 0;
	}
	return dayDiff % intake.every === 0 ? 1 : 0;
}

function buildIntakeSets(): Intake[][] {
	return startTimes.flatMap((time) => [
		[intakeOf(`2026-01-05T${time}:00.000`)],
		[intakeOf(`2026-01-05T${time}:00.000`, { every: 3 })],
		[intakeOf(`2026-01-05T${time}:00.000`, { scheduleMode: "weekdays", weekdays: ["mon", "wed", "sun"] })],
		[intakeOf(`2027-01-02T${time}:00.000`)],
	]);
}

function forEachInstant(callback: (now: Date, serverZone: string, userZone: string, todayKey: number) => void) {
	for (const serverZone of serverZones) {
		process.env.TZ = serverZone;
		for (const userZone of userZones) {
			for (const centerDay of centerDays) {
				for (let step = -36; step <= 72; step += 3) {
					const now = new Date(dayKeyOf(centerDay) + step * HALF_HOUR_MS);
					vi.setSystemTime(now);
					callback(now, serverZone, userZone, getDoseDayKeyInTimezone(userZone, now));
				}
			}
		}
	}
}

describe("today's intakes follow the user's calendar day regardless of the server time zone", () => {
	afterEach(() => {
		vi.useRealTimers();
		if (originalTimezone === undefined) delete process.env.TZ;
		else process.env.TZ = originalTimezone;
	});

	it(
		"returns exactly the occurrences whose calendar date is the user's today",
		() => {
			vi.useFakeTimers({ toFake: ["Date"] });
			const intakeSets = buildIntakeSets();
			const failures: string[] = [];
			let daysWithOccurrence = 0;
			let daysWithoutOccurrence = 0;

			forEachInstant((now, serverZone, userZone, todayKey) => {
				for (const intakes of intakeSets) {
					const result = getTodaysIntakes("Med", intakes, [], null, "en-US", userZone, 1);
					const expectedCount = expectedOccurrenceCount(intakes[0], todayKey);
					if (expectedCount > 0) daysWithOccurrence += 1;
					else daysWithoutOccurrence += 1;
					const onOtherDay = result.some((entry) => getDoseDayKeyMs(entry.intakeTime) !== todayKey);
					if (result.length !== expectedCount || onOtherDay) {
						failures.push(
							`server=${serverZone} user=${userZone} now=${now.toISOString()} start=${intakes[0].start} expected=${expectedCount} got=${result.map((entry) => entry.intakeTime.toISOString()).join(",")}`
						);
					}
				}
			});

			expect(failures.slice(0, 10)).toEqual([]);
			expect(daysWithOccurrence).toBeGreaterThan(0);
			expect(daysWithoutOccurrence).toBeGreaterThan(0);
		},
		SWEEP_TIMEOUT_MS
	);

	it(
		"keeps reminder state from the user's today onwards and drops earlier days",
		() => {
			vi.useFakeTimers({ toFake: ["Date"] });
			const failures: string[] = [];

			forEachInstant((now, serverZone, userZone, todayKey) => {
				const reminders: Record<string, IntakeReminderEntry> = {};
				const expectedKeys: string[] = [];
				for (const dayOffset of [-2, -1, 0, 1]) {
					const date = new Date(todayKey + dayOffset * DAY_MS);
					const occurrenceMs = new Date(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate(), 0, 30).getTime();
					const key = `user_1:dose:1-0-${date.getTime()}:${occurrenceMs}`;
					reminders[key] = { firstSentAt: 0, lastSentAt: 0, sendCount: 0 };
					if (dayOffset >= 0) expectedKeys.push(key);
				}
				const kept = Object.keys(cleanOldIntakeReminders(reminders, userZone));
				if (kept.join("|") !== expectedKeys.join("|")) {
					failures.push(`server=${serverZone} user=${userZone} now=${now.toISOString()} kept=${kept.length}`);
				}
			});

			expect(failures.slice(0, 10)).toEqual([]);
		},
		SWEEP_TIMEOUT_MS
	);
});
