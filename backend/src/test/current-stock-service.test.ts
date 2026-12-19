import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { doseTracking, medications } from "../db/schema.js";
import {
	computeMedicationCurrentStock,
	computeMedicationCurrentStockRaw,
	floorToStockMilli,
	groupDosesByMedication,
} from "../services/current-stock.js";
import { buildDoseId } from "../utils/dose-id.js";

type MedicationRow = typeof medications.$inferSelect;
type DoseRow = typeof doseTracking.$inferSelect;

function medication(overrides: Partial<MedicationRow> = {}): MedicationRow {
	return {
		id: 7,
		userId: 1,
		name: "Current stock medication",
		genericName: null,
		takenByJson: "[]",
		packageType: "blister",
		medicationForm: "tablet",
		pillForm: null,
		lifecycleCategory: "refill_when_empty",
		packageAmountValue: 0,
		packageAmountUnit: "ml",
		packCount: 1,
		blistersPerPack: 1,
		pillsPerBlister: 10,
		totalPills: null,
		looseTablets: 0,
		stockAdjustment: 0,
		scheduleStockRebaseMilli: 0,
		lastStockCorrectionAt: null,
		pillWeightMg: null,
		doseUnit: "mg",
		usageJson: "[]",
		everyJson: "[]",
		startJson: "[]",
		intakesJson: JSON.stringify([
			{ usage: 1, every: 1, start: "2026-03-10T08:00:00", takenBy: null, intakeRemindersEnabled: false },
		]),
		imageUrl: null,
		expiryDate: null,
		notes: null,
		intakeRemindersEnabled: false,
		medicationStartDate: "",
		medicationEndDate: null,
		autoMarkObsoleteAfterEndDate: true,
		isObsolete: false,
		obsoleteAt: null,
		prescriptionEnabled: false,
		prescriptionAuthorizedRefills: null,
		prescriptionRemainingRefills: null,
		prescriptionLowRefillThreshold: 1,
		prescriptionExpiryDate: null,
		dismissedUntil: null,
		updatedAt: new Date("2026-03-10T00:00:00.000Z"),
		...overrides,
	};
}

function dose(overrides: Partial<DoseRow> = {}): DoseRow {
	return {
		id: 1,
		userId: 1,
		doseId: buildDoseId(7, 0, new Date("2026-03-10T00:00:00.000Z").getTime()),
		takenAt: new Date("2026-03-10T08:05:00.000Z"),
		markedBy: null,
		takenSource: "manual",
		dismissed: false,
		...overrides,
	};
}

describe("computeMedicationCurrentStock", () => {
	const originalTimezone = process.env.TZ;

	beforeEach(() => {
		process.env.TZ = "UTC";
	});

	afterEach(() => {
		if (originalTimezone === undefined) {
			delete process.env.TZ;
		} else {
			process.env.TZ = originalTimezone;
		}
	});

	it("uses package-specific capacity, applies corrections, and never returns negative stock", () => {
		expect(
			computeMedicationCurrentStock({
				medication: medication({
					packCount: 2,
					blistersPerPack: 3,
					pillsPerBlister: 4,
					looseTablets: 3,
					stockAdjustment: -2,
				}),
				doses: [],
				stockCalculationMode: "manual",
			})
		).toBe(25);

		expect(
			computeMedicationCurrentStock({
				medication: medication({ packageType: "bottle", looseTablets: 7, stockAdjustment: -3 }),
				doses: [],
				stockCalculationMode: "manual",
			})
		).toBe(4);

		expect(
			computeMedicationCurrentStock({
				medication: medication({ packCount: 0, looseTablets: 1, stockAdjustment: -4 }),
				doses: [],
				stockCalculationMode: "manual",
			})
		).toBe(0);
	});

	it("deducts automatic occurrences per medication recipient after a stock correction boundary", () => {
		const currentStock = computeMedicationCurrentStock({
			medication: medication({
				takenByJson: JSON.stringify(["Ava", "Ben"]),
				lastStockCorrectionAt: new Date("2026-03-11T12:00:00.000Z"),
			}),
			doses: [],
			stockCalculationMode: "automatic",
			nowMs: new Date("2026-03-13T09:00:00.000Z").getTime(),
		});

		expect(currentStock).toBe(6);
	});

	it("counts manual doses only for their intake, on or after its start date, and after corrections", () => {
		const march11 = new Date("2026-03-11T00:00:00.000Z").getTime();
		const march12 = new Date("2026-03-12T00:00:00.000Z").getTime();
		const correctionAt = new Date("2026-03-12T10:00:00.000Z");
		const currentStock = computeMedicationCurrentStock({
			medication: medication({
				packCount: 0,
				looseTablets: 5,
				lastStockCorrectionAt: correctionAt,
				intakesJson: JSON.stringify([
					{ usage: 1, every: 1, start: "2026-03-12T08:00:00", takenBy: null, intakeRemindersEnabled: false },
				]),
			}),
			doses: [
				dose({ doseId: buildDoseId(7, 0, march11), takenAt: new Date("2026-03-12T11:00:00.000Z") }),
				dose({ id: 2, doseId: buildDoseId(7, 0, march12), takenAt: correctionAt }),
				dose({ id: 3, doseId: buildDoseId(7, 0, march12), takenAt: new Date("2026-03-12T11:00:00.000Z") }),
				dose({ id: 4, doseId: buildDoseId(7, 1, march12), takenAt: new Date("2026-03-12T11:00:00.000Z") }),
				dose({ id: 5, doseId: buildDoseId(7, 0, march12), dismissed: true }),
			],
			stockCalculationMode: "manual",
		});

		expect(currentStock).toBe(4);
	});

	it("falls back to legacy schedules and ignores malformed schedule or dose data", () => {
		const nowMs = new Date("2026-03-10T09:00:00.000Z").getTime();
		const legacyStock = computeMedicationCurrentStock({
			medication: medication({
				packCount: 0,
				looseTablets: 5,
				intakesJson: "not-json",
				usageJson: "[2]",
				everyJson: "[1]",
				startJson: '["2026-03-10T08:00:00"]',
			}),
			doses: [dose({ doseId: "invalid-dose" })],
			stockCalculationMode: "automatic",
			nowMs,
		});
		const malformedScheduleStock = computeMedicationCurrentStock({
			medication: medication({
				packCount: 0,
				looseTablets: 5,
				intakesJson: JSON.stringify([{ usage: 2, every: 1, start: "invalid" }]),
			}),
			doses: [dose({ doseId: "invalid-dose" })],
			stockCalculationMode: "automatic",
			nowMs,
		});

		expect(legacyStock).toBe(3);
		expect(malformedScheduleStock).toBe(5);
	});

	const scheduleRebaseTitle = "applies exact schedule rebases before rounding in %s mode";
	it.each(["automatic", "manual"] as const)(scheduleRebaseTitle, (stockCalculationMode) => {
		const rebasedMedication = medication({
			packCount: 0,
			looseTablets: 10,
			scheduleStockRebaseMilli: -1500,
			intakesJson: "[]",
			usageJson: "[]",
			everyJson: "[]",
			startJson: "[]",
		});
		const options = { medication: rebasedMedication, doses: [], stockCalculationMode };

		expect(computeMedicationCurrentStockRaw(options)).toBe(8.5);
		expect(computeMedicationCurrentStock(options)).toBe(8);
	});

	const activeAsNeededEffectsTitle =
		"subtracts exact active as-needed milli effects and retains scheduled-dose identity in %s mode";
	it.each(["automatic", "manual"] as const)(activeAsNeededEffectsTitle, (stockCalculationMode) => {
		const scheduledDose = dose({ doseId: buildDoseId(7, 0, new Date("2026-03-10T00:00:00.000Z").getTime()) });
		const anchor = dose({ id: 2, doseId: "as-needed:2dfe2cca-1b2e-4a2c-9c31-d5aa9f5b0dce" });
		const options = {
			medication: medication({ packCount: 0, looseTablets: 3 }),
			doses: [scheduledDose, anchor],
			stockCalculationMode,
			asNeededStockEffectMilli: 1500,
			nowMs: new Date("2026-03-10T12:00:00.000Z").getTime(),
		};
		expect(computeMedicationCurrentStockRaw(options)).toBe(0.5);
		expect(computeMedicationCurrentStock(options)).toBe(0);
		expect(computeMedicationCurrentStockRaw({ ...options, asNeededStockEffectMilli: 9_000 })).toBe(0);
	});
});

describe("floorToStockMilli", () => {
	it("never rounds a snapshot up past the true amount", () => {
		expect(floorToStockMilli(10 - 3 * 0.3334 + 10)).toBe(18_999);
		expect(floorToStockMilli(0.0004)).toBe(0);
		expect(floorToStockMilli(-2.0005)).toBe(-2001);
	});

	it("absorbs floating-point noise around exact thousandths", () => {
		expect(floorToStockMilli(19.000000000000004)).toBe(19_000);
		expect(floorToStockMilli(18.999999999999996)).toBe(19_000);
		expect(floorToStockMilli(0.1 + 0.2)).toBe(300);
	});
});

describe("whole-unit stock floor", () => {
	const originalTimezone = process.env.TZ;

	beforeEach(() => {
		process.env.TZ = "UTC";
	});

	afterEach(() => {
		if (originalTimezone === undefined) {
			delete process.env.TZ;
		} else {
			process.env.TZ = originalTimezone;
		}
	});

	it("is not floored one unit short by float noise from ten manually taken 0.7-unit doses", () => {
		const fractionalMedication = medication({
			packCount: 0,
			looseTablets: 10,
			intakesJson: JSON.stringify([
				{ usage: 0.7, every: 1, start: "2026-03-10T08:00:00", takenBy: null, intakeRemindersEnabled: false },
			]),
		});
		const doses = Array.from({ length: 10 }, (_, day) =>
			dose({ id: day + 1, doseId: buildDoseId(7, 0, new Date(2026, 2, 10 + day).getTime()) })
		);
		// 10 - (0.7 added ten times) is 2.999999999999999 without noise tolerance.
		const options = { medication: fractionalMedication, doses, stockCalculationMode: "manual" as const };

		expect(computeMedicationCurrentStockRaw(options)).toBe(3);
		expect(computeMedicationCurrentStock(options)).toBe(3);
	});

	it("still floors a genuine remainder below the next whole unit", () => {
		const options = {
			medication: medication({ packCount: 0, looseTablets: 100, scheduleStockRebaseMilli: -40, intakesJson: "[]" }),
			doses: [],
			stockCalculationMode: "manual" as const,
		};

		expect(computeMedicationCurrentStockRaw(options)).toBe(99.96);
		expect(computeMedicationCurrentStock(options)).toBe(99);
	});
});

// A stock correction or refill at instant T stores the physical stock at T as its baseline. That stock already reflects
// every dose taken before T and every scheduled occurrence before T, so after T only a manual dose taken after T,
// an automatic occurrence after T, or an early-taken dose recorded after T reduces it. A dose taken before T whose
// occurrence follows T contributes nothing, neither when recorded nor when its occurrence passes. The same matrix
// (identical scenarios and numbers) runs against the frontend calculation in frontend/src/test/utils/schedule.test.ts.
describe("stock baseline after a correction or refill", () => {
	const originalTimezone = process.env.TZ;

	afterEach(() => {
		if (originalTimezone === undefined) {
			delete process.env.TZ;
		} else {
			process.env.TZ = originalTimezone;
		}
	});

	type Mode = "automatic" | "manual";
	type CorrectionEvent = "correct to 9" | "unchanged save" | "refill +10";
	type DoseTiming = "taken 06:00" | "taken 07:30" | "not taken" | "taken 08:30";

	const at = (day: number, hour: number, minute = 0) => new Date(2026, 2, day, hour, minute, 0);
	let march10: number;
	let correctionAt: Date;
	let readingTimes: Date[];
	let takenAtByTiming: Record<DoseTiming, Date | null>;

	// Built after the timezone is fixed. The 08:00 occurrence of day 10 follows the correction at 07:00. Readings: at
	// the correction, 07:30, 09:00, and 09:00 on the next day.
	beforeEach(() => {
		process.env.TZ = "UTC";
		march10 = new Date(2026, 2, 10).getTime();
		correctionAt = at(10, 7);
		readingTimes = [correctionAt, at(10, 7, 30), at(10, 9), at(11, 9)];
		takenAtByTiming = {
			"taken 06:00": at(10, 6),
			"taken 07:30": at(10, 7, 30),
			"not taken": null,
			"taken 08:30": at(10, 8, 30),
		};
	});

	function stockBeforeAnyCorrection(): MedicationRow {
		return medication({ packCount: 0, looseTablets: 10 });
	}

	function recordedDoses(timing: DoseTiming, nowMs: number): DoseRow[] {
		const takenAt = takenAtByTiming[timing];
		if (takenAt === null || takenAt.getTime() > nowMs) return [];
		return [dose({ doseId: buildDoseId(7, 0, march10), takenAt })];
	}

	function displayedStock(state: MedicationRow, timing: DoseTiming, mode: Mode, nowMs: number): number {
		return computeMedicationCurrentStock({
			medication: state,
			doses: recordedDoses(timing, nowMs),
			stockCalculationMode: mode,
			nowMs,
		});
	}

	function savedAt(baseline: number, instant: Date): MedicationRow {
		return medication({ packCount: 0, looseTablets: baseline, lastStockCorrectionAt: instant });
	}

	function baselineFor(event: CorrectionEvent, previousDisplayed: number): number {
		if (event === "correct to 9") return 9;
		if (event === "unchanged save") return previousDisplayed;
		return previousDisplayed + 10;
	}

	const matrix: Array<{ mode: Mode; event: CorrectionEvent; timing: DoseTiming; expected: number[] }> = [
		{ mode: "automatic", event: "correct to 9", timing: "taken 06:00", expected: [9, 9, 9, 8] },
		{ mode: "automatic", event: "correct to 9", timing: "taken 07:30", expected: [9, 8, 8, 7] },
		{ mode: "automatic", event: "correct to 9", timing: "not taken", expected: [9, 9, 8, 7] },
		{ mode: "automatic", event: "correct to 9", timing: "taken 08:30", expected: [9, 9, 8, 7] },
		{ mode: "automatic", event: "unchanged save", timing: "taken 06:00", expected: [9, 9, 9, 8] },
		{ mode: "automatic", event: "unchanged save", timing: "taken 07:30", expected: [10, 9, 9, 8] },
		{ mode: "automatic", event: "unchanged save", timing: "not taken", expected: [10, 10, 9, 8] },
		{ mode: "automatic", event: "unchanged save", timing: "taken 08:30", expected: [10, 10, 9, 8] },
		{ mode: "automatic", event: "refill +10", timing: "taken 06:00", expected: [19, 19, 19, 18] },
		{ mode: "automatic", event: "refill +10", timing: "taken 07:30", expected: [20, 19, 19, 18] },
		{ mode: "automatic", event: "refill +10", timing: "not taken", expected: [20, 20, 19, 18] },
		{ mode: "automatic", event: "refill +10", timing: "taken 08:30", expected: [20, 20, 19, 18] },
		{ mode: "manual", event: "correct to 9", timing: "taken 06:00", expected: [9, 9, 9, 9] },
		{ mode: "manual", event: "correct to 9", timing: "taken 07:30", expected: [9, 8, 8, 8] },
		{ mode: "manual", event: "correct to 9", timing: "not taken", expected: [9, 9, 9, 9] },
		{ mode: "manual", event: "correct to 9", timing: "taken 08:30", expected: [9, 9, 8, 8] },
		{ mode: "manual", event: "unchanged save", timing: "taken 06:00", expected: [9, 9, 9, 9] },
		{ mode: "manual", event: "unchanged save", timing: "taken 07:30", expected: [10, 9, 9, 9] },
		{ mode: "manual", event: "unchanged save", timing: "not taken", expected: [10, 10, 10, 10] },
		{ mode: "manual", event: "unchanged save", timing: "taken 08:30", expected: [10, 10, 9, 9] },
		{ mode: "manual", event: "refill +10", timing: "taken 06:00", expected: [19, 19, 19, 19] },
		{ mode: "manual", event: "refill +10", timing: "taken 07:30", expected: [20, 19, 19, 19] },
		{ mode: "manual", event: "refill +10", timing: "not taken", expected: [20, 20, 20, 20] },
		{ mode: "manual", event: "refill +10", timing: "taken 08:30", expected: [20, 20, 19, 19] },
	];

	it.each(matrix)("$mode mode, $event, dose $timing", ({ mode, event, timing, expected }) => {
		const previousDisplayed = displayedStock(stockBeforeAnyCorrection(), timing, mode, correctionAt.getTime());
		const corrected = savedAt(baselineFor(event, previousDisplayed), correctionAt);

		const readings = readingTimes.map((reading) => displayedStock(corrected, timing, mode, reading.getTime()));

		expect(readings).toEqual(expected);
	});

	const unchangedSaves = matrix.filter((entry) => entry.event === "unchanged save");

	it.each(unchangedSaves)(
		"$mode mode, three consecutive unchanged saves, dose $timing",
		({ mode, timing, expected }) => {
			let state = stockBeforeAnyCorrection();
			const saveInstants = [at(10, 7), at(10, 7, 1), at(10, 7, 2)];
			for (const instant of saveInstants) {
				const displayedBeforeSave = displayedStock(state, timing, mode, instant.getTime());
				state = savedAt(displayedBeforeSave, instant);
				// Every save leaves the displayed value as the first save left it.
				expect(displayedStock(state, timing, mode, instant.getTime())).toBe(expected[0]);
			}

			expect(readingTimes.slice(1).map((reading) => displayedStock(state, timing, mode, reading.getTime()))).toEqual(
				expected.slice(1)
			);
		}
	);

	it("does not count a dose whose occurrence precedes the correction instant", () => {
		const lateCorrection = savedAt(19, at(10, 9));

		expect(
			computeMedicationCurrentStockRaw({
				medication: lateCorrection,
				doses: recordedDoses("taken 06:00", at(10, 10).getTime()),
				stockCalculationMode: "automatic",
				nowMs: at(10, 10).getTime(),
			})
		).toBe(19);
	});

	it("treats a dose for a later day taken before the correction as already reflected", () => {
		const march11 = new Date(2026, 2, 11).getTime();
		const options = {
			medication: savedAt(9, correctionAt),
			doses: [dose({ doseId: buildDoseId(7, 0, march11), takenAt: at(10, 6) })],
			stockCalculationMode: "automatic" as const,
		};

		// The day 10 occurrence deducts one unit. The day 11 dose was taken before the correction, so its occurrence does not.
		expect(computeMedicationCurrentStockRaw({ ...options, nowMs: at(10, 9).getTime() })).toBe(8);
		expect(computeMedicationCurrentStockRaw({ ...options, nowMs: at(11, 9).getTime() })).toBe(8);
		expect(computeMedicationCurrentStockRaw({ ...options, doses: [], nowMs: at(11, 9).getTime() })).toBe(7);
	});

	it("deducts only the intake of a person who did not take an early dose before the correction", () => {
		const options = {
			medication: medication({
				packCount: 0,
				looseTablets: 9,
				takenByJson: JSON.stringify(["Anna", "Ben"]),
				lastStockCorrectionAt: correctionAt,
			}),
			doses: [dose({ doseId: buildDoseId(7, 0, march10, "Anna"), takenAt: at(10, 6) })],
			stockCalculationMode: "automatic" as const,
		};

		// Both people count at 08:00; Anna's dose is already part of the baseline, Ben's is not.
		expect(computeMedicationCurrentStockRaw({ ...options, nowMs: at(10, 7, 30).getTime() })).toBe(9);
		expect(computeMedicationCurrentStockRaw({ ...options, nowMs: at(10, 9).getTime() })).toBe(8);
	});
});

describe("groupDosesByMedication", () => {
	it("groups rows by the medication in their dose ID and ignores unparseable IDs", () => {
		const first = dose({ id: 1, doseId: "7-0-1773139200000" });
		const second = dose({ id: 2, doseId: "7-1-1773139200000" });
		const other = dose({ id: 3, doseId: "8-0-1773139200000" });
		const invalid = dose({ id: 4, doseId: "as-needed:opaque-anchor" });

		const grouped = groupDosesByMedication([first, other, invalid, second]);

		expect(grouped.get(7)).toEqual([first, second]);
		expect(grouped.get(8)).toEqual([other]);
		expect(grouped.size).toBe(2);
	});
});
