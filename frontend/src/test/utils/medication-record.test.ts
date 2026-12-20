import { describe, expect, it } from "vitest";
import type { Medication } from "../../types";
import { isSameMedicationRecord } from "../../utils/medication-record";

function createMedication(overrides: Partial<Medication> = {}): Medication {
	return {
		id: 1,
		name: "Med",
		packCount: 2,
		blistersPerPack: 1,
		pillsPerBlister: 20,
		looseTablets: 3,
		takenBy: ["Alice"],
		packageType: "blister",
		blisters: [{ usage: 1, every: 1, start: "2024-01-01T09:00:00Z" }],
		updatedAt: "2024-01-15T10:00:00Z",
		...overrides,
	} as Medication;
}

describe("isSameMedicationRecord", () => {
	it("treats structurally equal copies as the same record", () => {
		expect(isSameMedicationRecord(createMedication(), createMedication())).toBe(true);
	});

	it("notices a changed package size although stock fields and update time are equal", () => {
		expect(isSameMedicationRecord(createMedication(), createMedication({ pillsPerBlister: 40 }))).toBe(false);
	});

	it("notices changes in nested arrays and objects", () => {
		expect(isSameMedicationRecord(createMedication(), createMedication({ takenBy: ["Alice", "Bob"] }))).toBe(false);
		expect(
			isSameMedicationRecord(
				createMedication(),
				createMedication({ blisters: [{ usage: 2, every: 1, start: "2024-01-01T09:00:00Z" }] })
			)
		).toBe(false);
	});

	it("does not depend on the key order", () => {
		const a = createMedication();
		const reordered = Object.fromEntries(Object.entries(a).reverse()) as unknown as Medication;
		expect(isSameMedicationRecord(a, reordered)).toBe(true);
	});

	it("tells a missing field from a null field", () => {
		expect(
			isSameMedicationRecord(createMedication({ updatedAt: null }), createMedication({ updatedAt: undefined }))
		).toBe(false);
	});
});
