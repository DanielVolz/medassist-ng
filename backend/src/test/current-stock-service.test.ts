import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { doseTracking, medications } from "../db/schema.js";
import {
	computeMedicationConsumed,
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

describe("consumption cutoff on the stock correction day", () => {
	const originalTimezone = process.env.TZ;
	let march10: number;
	let correctionAt: Date;
	let readings: number[];

	beforeEach(() => {
		process.env.TZ = "UTC";
		march10 = new Date(2026, 2, 10).getTime();
		correctionAt = new Date(2026, 2, 10, 7, 0, 0);
		readings = [new Date(2026, 2, 10, 7, 30, 0).getTime(), new Date(2026, 2, 10, 9, 0, 0).getTime()];
	});

	afterEach(() => {
		if (originalTimezone === undefined) {
			delete process.env.TZ;
		} else {
			process.env.TZ = originalTimezone;
		}
	});

	function takenAt(hour: number, minute = 0): Date {
		return new Date(2026, 2, 10, hour, minute, 0);
	}

	// The 08:00 dose is taken at 06:00. A refill at 07:00 on top of 10 units leaves 9 + 10 units; the refill stores
	// the consumption that stays counted so that the dose is not subtracted a second time.
	function refilledMedication(storedStock: number) {
		return medication({ packCount: 0, looseTablets: storedStock, lastStockCorrectionAt: correctionAt });
	}

	it("keeps a dose taken before its 08:00 occurrence counted from the correction instant in automatic mode", () => {
		const earlyDose = dose({ doseId: buildDoseId(7, 0, march10), takenAt: takenAt(6) });
		const options = {
			medication: refilledMedication(20),
			doses: [earlyDose],
			stockCalculationMode: "automatic" as const,
		};

		expect(computeMedicationConsumed({ ...options, nowMs: correctionAt.getTime() })).toBe(1);
		for (const nowMs of readings) {
			expect(computeMedicationCurrentStockRaw({ ...options, nowMs })).toBe(19);
		}
	});

	it("still deducts an untaken dose at its occurrence after the correction instant", () => {
		const options = {
			medication: refilledMedication(20),
			doses: [],
			stockCalculationMode: "automatic" as const,
		};

		expect(computeMedicationConsumed({ ...options, nowMs: correctionAt.getTime() })).toBe(0);
		expect(computeMedicationCurrentStockRaw({ ...options, nowMs: readings[0] })).toBe(20);
		expect(computeMedicationCurrentStockRaw({ ...options, nowMs: readings[1] })).toBe(19);
	});

	it("does not count a dose whose occurrence precedes the correction instant", () => {
		const options = {
			medication: refilledMedication(19),
			doses: [dose({ doseId: buildDoseId(7, 0, march10), takenAt: takenAt(6) })],
			stockCalculationMode: "automatic" as const,
		};
		const afterOccurrence = new Date(2026, 2, 10, 9, 0, 0);
		const lateCorrection = { ...options.medication, lastStockCorrectionAt: afterOccurrence };

		// The 08:00 occurrence is already counted in the stock a 09:00 correction starts from.
		expect(
			computeMedicationConsumed({ ...options, medication: lateCorrection, nowMs: afterOccurrence.getTime() })
		).toBe(0);
		expect(
			computeMedicationCurrentStockRaw({
				...options,
				medication: lateCorrection,
				nowMs: new Date(2026, 2, 10, 10, 0, 0).getTime(),
			})
		).toBe(19);
	});

	it("keeps manual mode unchanged: only doses recorded after the correction instant count", () => {
		const options = {
			medication: refilledMedication(19),
			doses: [dose({ doseId: buildDoseId(7, 0, march10), takenAt: takenAt(6) })],
			stockCalculationMode: "manual" as const,
		};

		for (const nowMs of readings) {
			expect(computeMedicationCurrentStockRaw({ ...options, nowMs })).toBe(19);
		}
		const laterDose = dose({ doseId: buildDoseId(7, 0, march10), takenAt: takenAt(7, 30) });
		expect(computeMedicationCurrentStockRaw({ ...options, doses: [laterDose], nowMs: readings[1] })).toBe(18);
	});

	it("keeps an explicit correction after an early dose stable when the occurrence passes", () => {
		// A correction to 10 units at 07:00 that was counted after the 06:00 dose has no retained consumption
		// compensation. The early dose is deducted from the corrected value immediately and its 08:00 occurrence does
		// not deduct it a second time, so the reading does not change at 08:00.
		const options = {
			medication: refilledMedication(10),
			doses: [dose({ doseId: buildDoseId(7, 0, march10), takenAt: takenAt(6) })],
			stockCalculationMode: "automatic" as const,
		};

		for (const nowMs of readings) {
			expect(computeMedicationCurrentStockRaw({ ...options, nowMs })).toBe(9);
		}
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
