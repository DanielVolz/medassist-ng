import { afterEach, describe, expect, it } from "vitest";
import { canonicalizeStoredDoseIds, toStoredDoseId } from "../../utils/dose-id-aliases";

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
});
