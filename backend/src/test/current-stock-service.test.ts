import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { doseTracking, medications } from "../db/schema.js";
import {
	computeMedicationCurrentStock,
	computeMedicationCurrentStockRaw,
	computeMedicationStocks,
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

	it("counts an early dose across its occurrence after a same-day correction", () => {
		const options = {
			medication: medication({ lastStockCorrectionAt: new Date("2026-03-10T07:00:00.000Z") }),
			doses: [dose({ takenAt: new Date("2026-03-10T06:00:00.000Z") })],
			stockCalculationMode: "automatic" as const,
		};
		for (const time of ["07:00", "07:30", "08:00", "09:00"]) {
			expect(computeMedicationCurrentStock({ ...options, nowMs: Date.parse(`2026-03-10T${time}:00Z`) })).toBe(9);
		}
	});

	it("does not count a same-day marked dose whose occurrence is at or before the correction", () => {
		const options = {
			medication: medication({ lastStockCorrectionAt: new Date("2026-03-10T08:00:00.000Z") }),
			doses: [dose({ takenAt: new Date("2026-03-10T06:00:00.000Z") })],
			stockCalculationMode: "automatic" as const,
			nowMs: Date.parse("2026-03-10T09:00:00Z"),
		};
		expect(computeMedicationCurrentStock(options)).toBe(10);
	});

	it("counts early doses once per recipient when automatic consumption takes over", () => {
		const day = Date.UTC(2026, 2, 10);
		const options = {
			medication: medication({
				takenByJson: JSON.stringify(["Ava", "Ben"]),
				lastStockCorrectionAt: new Date("2026-03-10T07:00:00Z"),
			}),
			doses: [dose({ doseId: buildDoseId(7, 0, day, "Ava") }), dose({ id: 2, doseId: buildDoseId(7, 0, day, "Ben") })],
			stockCalculationMode: "automatic" as const,
		};
		for (const time of ["07:30", "08:00", "09:00"]) {
			expect(computeMedicationCurrentStock({ ...options, nowMs: Date.parse(`2026-03-10T${time}:00Z`) })).toBe(8);
		}
	});

	it("uses the local occurrence time across a daylight-saving transition", () => {
		process.env.TZ = "Europe/Berlin";
		const options = {
			medication: medication({
				intakesJson: JSON.stringify([
					{ usage: 1, every: 1, start: "2026-03-29T08:00:00", takenBy: null, intakeRemindersEnabled: false },
				]),
				lastStockCorrectionAt: new Date("2026-03-29T05:00:00Z"),
			}),
			doses: [dose({ doseId: buildDoseId(7, 0, Date.UTC(2026, 2, 29)) })],
			stockCalculationMode: "automatic" as const,
		};
		for (const nowMs of [Date.parse("2026-03-29T05:30:00Z"), Date.parse("2026-03-29T07:00:00Z")]) {
			expect(computeMedicationCurrentStock({ ...options, nowMs })).toBe(9);
		}
	});

	it("counts manual doses only for their intake, on or after its start date, and after corrections", () => {
		const march11 = new Date("2026-03-11T00:00:00.000Z").getTime();
		const march12 = new Date("2026-03-12T00:00:00.000Z").getTime();
		const march13 = new Date("2026-03-13T00:00:00.000Z").getTime();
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
				dose({ id: 3, doseId: buildDoseId(7, 0, march13), takenAt: new Date("2026-03-12T11:00:00.000Z") }),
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

describe("one dose stored under the legacy and the canonical ID", () => {
	const originalTimezone = process.env.TZ;

	// Both forms can only coexist on a non-UTC server, where the legacy ID carries local midnight.
	beforeEach(() => {
		process.env.TZ = "Europe/Berlin";
	});

	afterEach(() => {
		if (originalTimezone === undefined) {
			delete process.env.TZ;
		} else {
			process.env.TZ = originalTimezone;
		}
	});

	const canonicalDoseId = (suffix = "") => `7-0-${Date.UTC(2026, 2, 12)}${suffix}`;
	const legacyDoseId = (suffix = "") => `7-0-${new Date(2026, 2, 12).getTime()}${suffix}`;
	const beforeIntakeStartMs = new Date("2026-03-09T12:00:00.000Z").getTime();

	function stockOf(doses: DoseRow[], mode: "automatic" | "manual", overrides: Partial<MedicationRow> = {}) {
		return computeMedicationCurrentStockRaw({
			medication: medication(overrides),
			doses,
			stockCalculationMode: mode,
			nowMs: beforeIntakeStartMs,
		});
	}

	it("builds a legacy ID that differs from the canonical one on this server", () => {
		expect(legacyDoseId()).not.toBe(canonicalDoseId());
	});

	it.each(["automatic", "manual"] as const)("counts a dose taken under both forms once in %s mode", (mode) => {
		const both = [dose({ id: 1, doseId: legacyDoseId() }), dose({ id: 2, doseId: canonicalDoseId() })];

		expect(stockOf(both, mode)).toBe(9);
		expect(stockOf([...both].reverse(), mode)).toBe(9);
	});

	it.each(["automatic", "manual"] as const)("keeps the stock of a dose stored under one form in %s mode", (mode) => {
		expect(stockOf([dose({ id: 1, doseId: legacyDoseId() })], mode)).toBe(9);
		expect(stockOf([dose({ id: 2, doseId: canonicalDoseId() })], mode)).toBe(9);
	});

	it("lets a taken row win over a skipped sibling and ignores a dose skipped under both forms", () => {
		const takenLegacy = dose({ id: 1, doseId: legacyDoseId() });
		const skippedCanonical = dose({ id: 2, doseId: canonicalDoseId(), dismissed: true });
		const skippedLegacy = dose({ id: 3, doseId: legacyDoseId(), dismissed: true });

		expect(stockOf([skippedCanonical, takenLegacy], "manual")).toBe(9);
		expect(stockOf([skippedLegacy, skippedCanonical], "manual")).toBe(10);
	});

	it("counts doses of different people on the same day separately", () => {
		const doses = [
			dose({ id: 1, doseId: legacyDoseId("-Ana") }),
			dose({ id: 2, doseId: canonicalDoseId("-Ana") }),
			dose({ id: 3, doseId: legacyDoseId("-Ben") }),
			dose({ id: 4, doseId: canonicalDoseId("-Ben") }),
		];

		expect(stockOf(doses, "manual")).toBe(8);
	});

	it("compares the correction baseline with the takenAt of the effective canonical row, in any row order", () => {
		const correctionAt = new Date("2026-03-12T12:00:00.000Z");
		const beforeCorrection = new Date("2026-03-12T08:00:00.000Z");
		const afterCorrection = new Date("2026-03-12T14:00:00.000Z");
		const stockAfterCorrection = (canonicalTakenAt: Date, legacyTakenAt: Date, legacyFirst: boolean) => {
			const canonical = dose({ id: 1, doseId: canonicalDoseId(), takenAt: canonicalTakenAt });
			const legacy = dose({ id: 2, doseId: legacyDoseId(), takenAt: legacyTakenAt });
			return stockOf(legacyFirst ? [legacy, canonical] : [canonical, legacy], "manual", {
				lastStockCorrectionAt: correctionAt,
			});
		};

		expect(stockAfterCorrection(beforeCorrection, afterCorrection, true)).toBe(10);
		expect(stockAfterCorrection(beforeCorrection, afterCorrection, false)).toBe(10);
		expect(stockAfterCorrection(afterCorrection, beforeCorrection, true)).toBe(9);
		expect(stockAfterCorrection(afterCorrection, beforeCorrection, false)).toBe(9);
	});
});

describe("computeMedicationStocks", () => {
	it("returns floored and exact stock per medication from only that medication's doses and as-needed effect", () => {
		const first = medication({ id: 7, looseTablets: 5, scheduleStockRebaseMilli: 250 });
		const second = medication({ id: 8, looseTablets: 20 });
		const doses = [
			dose({ id: 1, doseId: buildDoseId(7, 0, new Date("2026-03-10T00:00:00.000Z").getTime()) }),
			dose({ id: 2, doseId: buildDoseId(8, 0, new Date("2026-03-10T00:00:00.000Z").getTime()) }),
			dose({ id: 3, doseId: buildDoseId(8, 0, new Date("2026-03-11T00:00:00.000Z").getTime()) }),
		];

		const stocks = computeMedicationStocks({
			medications: [first, second],
			doses,
			stockCalculationMode: "manual",
			asNeededStockEffectsMilli: new Map([[7, 1500]]),
		});

		// 10 sealed + 5 loose + 0.25 rebase - 1 taken - 1.5 as-needed; 10 sealed + 20 loose - 2 taken
		expect(stocks).toEqual([
			{ medicationId: 7, currentStock: 12, currentStockExact: 12.75 },
			{ medicationId: 8, currentStock: 28, currentStockExact: 28 },
		]);
		expect(stocks[0].currentStockExact).toBe(
			computeMedicationCurrentStockRaw({
				medication: first,
				doses: [doses[0]],
				stockCalculationMode: "manual",
				asNeededStockEffectMilli: 1500,
			})
		);
	});
});
