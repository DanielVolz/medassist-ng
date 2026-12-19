import { afterEach, describe, expect, it } from "vitest";
import {
	canonicalizeDoseDayKey,
	canonicalizeDoseId,
	doseDayKeyToLocalDayStartMs,
	getDoseDayKeyMs,
	isCanonicalDoseDayKey,
	toLegacyDoseId,
} from "./dose-id.js";

const originalTimezone = process.env.TZ;
const timezones = ["Europe/Berlin", "America/New_York", "Asia/Tokyo", "Pacific/Auckland", "Pacific/Honolulu", "UTC"];

function withTimezone<T>(timezone: string, action: () => T): T {
	process.env.TZ = timezone;
	return action();
}

afterEach(() => {
	if (originalTimezone === undefined) delete process.env.TZ;
	else process.env.TZ = originalTimezone;
});

describe("dose day keys", () => {
	it("is identical in every time zone for the same calendar date", () => {
		const keys = timezones.map((timezone) =>
			withTimezone(timezone, () => getDoseDayKeyMs(new Date(2026, 11, 19, 8, 30)))
		);

		expect(new Set(keys)).toEqual(new Set([Date.UTC(2026, 11, 19)]));
	});

	it("shows why the legacy key differed between time zones", () => {
		const legacyKeys = timezones.map((timezone) =>
			withTimezone(timezone, () => new Date(2026, 11, 19, 8, 30).setHours(0, 0, 0, 0))
		);

		expect(new Set(legacyKeys).size).toBeGreaterThan(1);
	});

	it.each(timezones)("resolves canonical keys to local midnight of the same date in %s", (timezone) => {
		withTimezone(timezone, () => {
			const local = doseDayKeyToLocalDayStartMs(Date.UTC(2026, 11, 19));

			expect(local).toBe(new Date(2026, 11, 19).getTime());
		});
	});

	it.each(timezones)("resolves legacy keys created in the same runtime in %s", (timezone) => {
		withTimezone(timezone, () => {
			const legacy = new Date(2026, 11, 19, 8, 30).setHours(0, 0, 0, 0);

			expect(doseDayKeyToLocalDayStartMs(legacy)).toBe(new Date(2026, 11, 19).getTime());
		});
	});

	it.each(timezones)("canonicalizes legacy keys created in the same runtime in %s", (timezone) => {
		withTimezone(timezone, () => {
			const legacy = new Date(2026, 6, 4).getTime();

			expect(canonicalizeDoseDayKey(legacy)).toBe(Date.UTC(2026, 6, 4));
		});
	});

	it("keeps canonical keys and keys from other time zones unchanged", () => {
		withTimezone("Europe/Berlin", () => {
			const canonical = Date.UTC(2026, 11, 19);
			const newYorkLegacy = new Date("2026-12-19T05:00:00.000Z").getTime();

			expect(canonicalizeDoseDayKey(canonical)).toBe(canonical);
			expect(canonicalizeDoseDayKey(newYorkLegacy)).toBe(newYorkLegacy);
		});
	});

	it("canonicalizes dose IDs and preserves person suffixes", () => {
		withTimezone("Europe/Berlin", () => {
			const legacy = new Date(2026, 11, 19).getTime();
			const canonical = Date.UTC(2026, 11, 19);

			expect(canonicalizeDoseId(`7-0-${legacy}`)).toBe(`7-0-${canonical}`);
			expect(canonicalizeDoseId(`7-1-${legacy}-Anna-Maria`)).toBe(`7-1-${canonical}-Anna-Maria`);
			expect(canonicalizeDoseId(`7-0-${canonical}`)).toBe(`7-0-${canonical}`);
			expect(canonicalizeDoseId("as-needed-anchor")).toBe("as-needed-anchor");
		});
	});

	it.each(timezones)("round-trips canonical and legacy dose IDs in %s", (timezone) => {
		withTimezone(timezone, () => {
			const canonical = `7-1-${Date.UTC(2026, 11, 19)}-Anna-Maria`;
			const legacy = `7-1-${new Date(2026, 11, 19).getTime()}-Anna-Maria`;

			expect(toLegacyDoseId(canonical)).toBe(legacy);
			expect(canonicalizeDoseId(legacy)).toBe(canonical);
		});
	});

	it("leaves IDs without a canonical day key unchanged when deriving the legacy form", () => {
		withTimezone("Europe/Berlin", () => {
			const newYorkLegacy = `7-0-${new Date("2026-12-19T05:00:00.000Z").getTime()}`;

			expect(toLegacyDoseId(newYorkLegacy)).toBe(newYorkLegacy);
			expect(toLegacyDoseId("as-needed-anchor")).toBe("as-needed-anchor");
		});
	});

	it("tells canonical day keys from legacy local-midnight keys", () => {
		withTimezone("America/New_York", () => {
			expect(isCanonicalDoseDayKey(Date.UTC(2026, 11, 19))).toBe(true);
			expect(isCanonicalDoseDayKey(new Date(2026, 11, 19).getTime())).toBe(false);
		});
	});
});
