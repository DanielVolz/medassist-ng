import { afterEach, describe, expect, it } from "vitest";
import { canonicalizeStoredDoseIds, resolveEffectiveDoseRows, toStoredDoseId } from "../../utils/dose-id-aliases";

const originalTimezone = process.env.TZ;

afterEach(() => {
	if (originalTimezone === undefined) delete process.env.TZ;
	else process.env.TZ = originalTimezone;
});

describe("dose ID aliases", () => {
	it("recognizes legacy dose IDs recorded in this browser's time zone", () => {
		process.env.TZ = "Europe/Berlin";
		const legacyId = `7-0-${new Date(2026, 11, 19).getTime()}`;
		const canonicalId = `7-0-${Date.UTC(2026, 11, 19)}`;

		expect(canonicalizeStoredDoseIds([legacyId])).toEqual([canonicalId]);
		expect(toStoredDoseId(canonicalId)).toBe(legacyId);
	});

	it("keeps person suffixes on aliased IDs", () => {
		process.env.TZ = "America/New_York";
		const legacyId = `7-1-${new Date(2026, 11, 19).getTime()}-Anna-Maria`;
		const canonicalId = `7-1-${Date.UTC(2026, 11, 19)}-Anna-Maria`;

		expect(canonicalizeStoredDoseIds([legacyId])).toEqual([canonicalId]);
		expect(toStoredDoseId(canonicalId)).toBe(legacyId);
	});

	it("leaves canonical IDs unchanged and addresses them directly", () => {
		process.env.TZ = "Asia/Tokyo";
		const canonicalId = `7-0-${Date.UTC(2026, 11, 19)}`;

		expect(canonicalizeStoredDoseIds([canonicalId])).toEqual([canonicalId]);
		expect(toStoredDoseId(canonicalId)).toBe(canonicalId);
	});

	it("drops aliases from earlier payloads", () => {
		process.env.TZ = "Europe/Berlin";
		const legacyId = `7-0-${new Date(2026, 11, 19).getTime()}`;
		const canonicalId = `7-0-${Date.UTC(2026, 11, 19)}`;

		canonicalizeStoredDoseIds([legacyId]);
		canonicalizeStoredDoseIds([canonicalId]);

		expect(toStoredDoseId(canonicalId)).toBe(canonicalId);
	});

	it("does not rewrite IDs recorded in a different time zone", () => {
		process.env.TZ = "Europe/Berlin";
		const newYorkLegacyId = `7-0-${Date.parse("2026-12-19T05:00:00.000Z")}`;

		expect(canonicalizeStoredDoseIds([newYorkLegacyId])).toEqual([newYorkLegacyId]);
	});

	it("addresses the canonical row when a legacy and a canonical row exist for the same dose", () => {
		process.env.TZ = "Europe/Berlin";
		const legacyId = `7-0-${new Date(2026, 11, 19).getTime()}`;
		const canonicalId = `7-0-${Date.UTC(2026, 11, 19)}`;

		expect(canonicalizeStoredDoseIds([legacyId, canonicalId])).toEqual([canonicalId, canonicalId]);
		expect(toStoredDoseId(canonicalId)).toBe(canonicalId);
	});

	it("still aliases a legacy row whose canonical sibling belongs to another dose", () => {
		process.env.TZ = "Europe/Berlin";
		const legacyId = `7-0-${new Date(2026, 11, 19).getTime()}`;
		const otherCanonicalId = `7-1-${Date.UTC(2026, 11, 19)}`;

		canonicalizeStoredDoseIds([otherCanonicalId, legacyId]);

		expect(toStoredDoseId(`7-0-${Date.UTC(2026, 11, 19)}`)).toBe(legacyId);
	});

	describe("resolveEffectiveDoseRows", () => {
		const legacyId = () => `7-0-${new Date(2026, 11, 19).getTime()}`;
		const canonicalId = `7-0-${Date.UTC(2026, 11, 19)}`;

		it("collapses a legacy and a canonical row to one entry and lets the taken row win over the skipped one", () => {
			process.env.TZ = "Europe/Berlin";
			const taken = { doseId: legacyId(), dismissed: false };
			const skipped = { doseId: canonicalId, dismissed: true };

			const resolved = resolveEffectiveDoseRows([skipped, taken]);

			expect(resolved).toEqual([{ doseId: canonicalId, row: taken, skipped: false, rows: [skipped, taken] }]);
		});

		it.each([
			["a legacy automatic row before a canonical manual row", true],
			["a canonical manual row before a legacy automatic row", false],
		])("prefers the canonical row among taken rows regardless of order: %s", (_title, legacyFirst) => {
			process.env.TZ = "Europe/Berlin";
			const legacyAutomatic = { doseId: legacyId(), dismissed: false, takenSource: "automatic", takenAt: 1 };
			const canonicalManual = { doseId: canonicalId, dismissed: false, takenSource: "manual", takenAt: 2 };

			const [resolved] = resolveEffectiveDoseRows(
				legacyFirst ? [legacyAutomatic, canonicalManual] : [canonicalManual, legacyAutomatic]
			);

			expect(resolved.row).toBe(canonicalManual);
			expect(resolved.skipped).toBe(false);
		});

		it.each([
			["a legacy row before a canonical row", true],
			["a canonical row before a legacy row", false],
		])("prefers the canonical row among skipped rows regardless of order: %s", (_title, legacyFirst) => {
			process.env.TZ = "Europe/Berlin";
			const legacySkipped = { doseId: legacyId(), dismissed: true, takenAt: 1 };
			const canonicalSkipped = { doseId: canonicalId, dismissed: true, takenAt: 2 };

			const [resolved] = resolveEffectiveDoseRows(
				legacyFirst ? [legacySkipped, canonicalSkipped] : [canonicalSkipped, legacySkipped]
			);

			expect(resolved.row).toBe(canonicalSkipped);
			expect(resolved.skipped).toBe(true);
		});

		it("lets a taken legacy row beat a skipped canonical row", () => {
			process.env.TZ = "Europe/Berlin";
			const takenLegacy = { doseId: legacyId(), dismissed: false };
			const skippedCanonical = { doseId: canonicalId, dismissed: true };

			expect(resolveEffectiveDoseRows([skippedCanonical, takenLegacy])[0].row).toBe(takenLegacy);
			expect(resolveEffectiveDoseRows([takenLegacy, skippedCanonical])[0].row).toBe(takenLegacy);
		});

		it("reports a dose as skipped only when every row of it is skipped", () => {
			process.env.TZ = "Europe/Berlin";

			const resolved = resolveEffectiveDoseRows([
				{ doseId: legacyId(), dismissed: true },
				{ doseId: canonicalId, skipped: true },
			]);

			expect(resolved).toHaveLength(1);
			expect(resolved[0]).toMatchObject({ doseId: canonicalId, skipped: true });
		});

		it("keeps rows of different doses apart", () => {
			process.env.TZ = "Europe/Berlin";

			const resolved = resolveEffectiveDoseRows([
				{ doseId: canonicalId, dismissed: false },
				{ doseId: `7-1-${Date.UTC(2026, 11, 19)}`, dismissed: true },
			]);

			expect(resolved.map(({ doseId, skipped }) => [doseId, skipped])).toEqual([
				[canonicalId, false],
				[`7-1-${Date.UTC(2026, 11, 19)}`, true],
			]);
		});
	});
});
