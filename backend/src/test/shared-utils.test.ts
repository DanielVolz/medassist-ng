import { describe, expect, it, vi } from "vitest";
import { getDeliveryError } from "../services/notifications/delivery-result.js";
import { normalizeDateTime } from "../utils/date-time.js";
import {
	buildDoseId,
	collapseToEffectiveDoseRows,
	getDoseDayKeyInTimezone,
	getDoseIdLookupForms,
	getTodayDoseDayKeys,
	isFutureDoseDay,
	parseDoseId,
	pickEffectiveDoseRow,
} from "../utils/dose-id.js";
import { escapeHtml, toHtmlText } from "../utils/html.js";

describe("shared backend utility regressions", () => {
	it("normalizes supported date-time inputs and rejects invalid values", () => {
		expect(normalizeDateTime(new Date("2026-01-01T00:00:00.000Z"))).toBe("2026-01-01T00:00:00.000Z");
		expect(normalizeDateTime(1_767_225_600)).toBe("2026-01-01T00:00:00.000Z");
		expect(normalizeDateTime(1_767_225_600_000)).toBe("2026-01-01T00:00:00.000Z");
		expect(normalizeDateTime("2026-01-01T00:00:00.000Z")).toBe("2026-01-01T00:00:00.000Z");
		expect(normalizeDateTime("not-a-date")).toBeNull();
		expect(normalizeDateTime({ value: "2026-01-01" })).toBeNull();
		expect(normalizeDateTime(null)).toBeNull();
	});

	it("round-trips dose IDs and preserves multi-part person suffixes", () => {
		const doseId = buildDoseId(42, 1, 1_767_225_600_000, "Daniel-Volz");

		expect(doseId).toBe("42-1-1767225600000-Daniel-Volz");
		expect(parseDoseId(doseId)).toEqual({
			medicationId: 42,
			intakeIndex: 1,
			timestampMs: new Date(2026, 0, 1).getTime(),
			dayKeyMs: 1_767_225_600_000,
			personSuffix: "Daniel-Volz",
		});
	});

	it.each(["Europe/Berlin", "America/New_York", "Pacific/Auckland"])(
		"resolves canonical and legacy day keys to the same local day in %s",
		(timezone) => {
			const originalTimezone = process.env.TZ;
			process.env.TZ = timezone;
			try {
				const localMidnight = new Date(2026, 11, 19).getTime();
				const canonical = parseDoseId(`7-0-${Date.UTC(2026, 11, 19)}`);
				const legacy = parseDoseId(`7-0-${localMidnight}`);

				expect(canonical?.timestampMs).toBe(localMidnight);
				expect(legacy?.timestampMs).toBe(localMidnight);
				expect(canonical?.dayKeyMs).toBe(Date.UTC(2026, 11, 19));
			} finally {
				if (originalTimezone === undefined) delete process.env.TZ;
				else process.env.TZ = originalTimezone;
			}
		}
	);

	it.each([
		["Europe/Berlin", 2],
		["America/New_York", 2],
		["UTC", 1],
	])("looks up canonical and server-time-zone legacy dose IDs in %s", (timezone, formCount) => {
		const originalTimezone = process.env.TZ;
		process.env.TZ = timezone;
		try {
			const canonical = `7-0-${Date.UTC(2026, 11, 19)}-Anna`;
			const legacy = `7-0-${new Date(2026, 11, 19).getTime()}-Anna`;

			expect(getDoseIdLookupForms(legacy)).toHaveLength(formCount);
			expect(getDoseIdLookupForms(canonical)[0]).toBe(canonical);
			expect(getDoseIdLookupForms(legacy)).toEqual(getDoseIdLookupForms(canonical));
		} finally {
			if (originalTimezone === undefined) delete process.env.TZ;
			else process.env.TZ = originalTimezone;
		}
	});

	it("picks the effective row of a dose independent of the row order: taken, then canonical", () => {
		const originalTimezone = process.env.TZ;
		process.env.TZ = "Europe/Berlin";
		try {
			const canonicalId = `7-0-${Date.UTC(2026, 11, 19)}`;
			const legacyId = `7-0-${new Date(2026, 11, 19).getTime()}`;
			const takenLegacy = { doseId: legacyId, dismissed: false };
			const takenCanonical = { doseId: canonicalId, dismissed: false };
			const skippedLegacy = { doseId: legacyId, dismissed: true };
			const skippedCanonical = { doseId: canonicalId, dismissed: true };

			expect(pickEffectiveDoseRow([takenLegacy, takenCanonical])).toBe(takenCanonical);
			expect(pickEffectiveDoseRow([takenCanonical, takenLegacy])).toBe(takenCanonical);
			expect(pickEffectiveDoseRow([skippedCanonical, takenLegacy])).toBe(takenLegacy);
			expect(pickEffectiveDoseRow([skippedLegacy, skippedCanonical])).toBe(skippedCanonical);
			expect(pickEffectiveDoseRow([skippedCanonical, skippedLegacy])).toBe(skippedCanonical);
			expect(pickEffectiveDoseRow([])).toBeUndefined();
		} finally {
			if (originalTimezone === undefined) delete process.env.TZ;
			else process.env.TZ = originalTimezone;
		}
	});

	it("collapses rows to one effective row per logical dose and keeps other doses apart", () => {
		const originalTimezone = process.env.TZ;
		process.env.TZ = "Europe/Berlin";
		try {
			const canonicalId = (suffix: string) => `7-0-${Date.UTC(2026, 11, 19)}${suffix}`;
			const legacyId = (suffix: string) => `7-0-${new Date(2026, 11, 19).getTime()}${suffix}`;
			const anaLegacy = { doseId: legacyId("-Ana"), dismissed: false };
			const anaCanonical = { doseId: canonicalId("-Ana"), dismissed: false };
			const ben = { doseId: canonicalId("-Ben"), dismissed: false };

			expect(collapseToEffectiveDoseRows([anaLegacy, ben, anaCanonical])).toEqual([anaCanonical, ben]);
			expect(collapseToEffectiveDoseRows([])).toEqual([]);
		} finally {
			if (originalTimezone === undefined) delete process.env.TZ;
			else process.env.TZ = originalTimezone;
		}
	});

	it("does not invent a legacy form for IDs created in another time zone", () => {
		const originalTimezone = process.env.TZ;
		process.env.TZ = "Europe/Berlin";
		try {
			const newYorkLegacy = `7-0-${new Date("2026-12-19T05:00:00.000Z").getTime()}`;

			expect(getDoseIdLookupForms(newYorkLegacy)).toEqual([newYorkLegacy]);
			expect(getDoseIdLookupForms("as-needed:anchor")).toEqual(["as-needed:anchor"]);
		} finally {
			if (originalTimezone === undefined) delete process.env.TZ;
			else process.env.TZ = originalTimezone;
		}
	});

	it("reads the calendar day of an instant in the requested time zone as a UTC day key", () => {
		const instant = new Date("2026-12-19T20:00:00.000Z");

		expect(getDoseDayKeyInTimezone("Pacific/Auckland", instant)).toBe(Date.UTC(2026, 11, 20));
		expect(getDoseDayKeyInTimezone("UTC", instant)).toBe(Date.UTC(2026, 11, 19));
		expect(getDoseDayKeyInTimezone("Pacific/Honolulu", instant)).toBe(Date.UTC(2026, 11, 19));
	});

	it("builds one formatter per time zone and keeps day keys correct across repeated reads", () => {
		const formatterConstructor = vi.spyOn(Intl, "DateTimeFormat");
		try {
			const instants = ["2026-12-19T10:00:00.000Z", "2026-12-19T20:00:00.000Z", "2026-12-20T10:00:00.000Z"];

			const dayKeys = instants.map((instant) => getDoseDayKeyInTimezone("Asia/Kathmandu", new Date(instant)));

			expect(dayKeys).toEqual([Date.UTC(2026, 11, 19), Date.UTC(2026, 11, 20), Date.UTC(2026, 11, 20)]);
			expect(formatterConstructor).toHaveBeenCalledTimes(1);
		} finally {
			formatterConstructor.mockRestore();
		}
	});

	it.each([
		["UTC", "Pacific/Auckland", "2026-12-19T20:00:00.000Z", 20, false],
		["UTC", "Pacific/Auckland", "2026-12-19T20:00:00.000Z", 21, true],
		["UTC", "Pacific/Honolulu", "2026-12-20T05:00:00.000Z", 20, true],
		["UTC", "Pacific/Honolulu", "2026-12-20T05:00:00.000Z", 19, false],
		["America/New_York", "Pacific/Auckland", "2026-12-19T20:00:00.000Z", 20, false],
		["Europe/Berlin", "Europe/Berlin", "2026-12-19T23:30:00.000Z", 20, false],
		["Europe/Berlin", "Europe/Berlin", "2026-12-19T23:30:00.000Z", 21, true],
	])(
		"compares canonical day keys with the user's calendar day (server %s, user %s, now %s, day %i)",
		(serverTimezone, userTimezone, now, day, expected) => {
			const originalTimezone = process.env.TZ;
			process.env.TZ = serverTimezone;
			try {
				const dose = parseDoseId(`7-0-${Date.UTC(2026, 11, day)}`);
				if (!dose) throw new Error("expected a valid dose ID");

				expect(isFutureDoseDay(dose, getTodayDoseDayKeys(userTimezone, new Date(now)))).toBe(expected);
			} finally {
				if (originalTimezone === undefined) delete process.env.TZ;
				else process.env.TZ = originalTimezone;
			}
		}
	);

	it("keeps legacy day keys on the server calendar day", () => {
		const originalTimezone = process.env.TZ;
		process.env.TZ = "Europe/Berlin";
		try {
			const now = new Date("2026-12-19T23:30:00.000Z");
			const today = parseDoseId(`7-0-${new Date(2026, 11, 20).getTime()}`);
			const tomorrow = parseDoseId(`7-0-${new Date(2026, 11, 21).getTime()}`);
			if (!today || !tomorrow) throw new Error("expected valid dose IDs");

			expect(isFutureDoseDay(today, getTodayDoseDayKeys("Pacific/Honolulu", now))).toBe(false);
			expect(isFutureDoseDay(tomorrow, getTodayDoseDayKeys("Pacific/Honolulu", now))).toBe(true);
		} finally {
			if (originalTimezone === undefined) delete process.env.TZ;
			else process.env.TZ = originalTimezone;
		}
	});

	it("rejects malformed dose IDs before stock or export logic consumes them", () => {
		expect(parseDoseId("")).toBeNull();
		expect(parseDoseId("42-1")).toBeNull();
		expect(parseDoseId("42--1-1767225600000")).toBeNull();
		expect(parseDoseId("med-1-1767225600000")).toBeNull();
		expect(parseDoseId("42-1-not-a-time")).toBeNull();
	});

	it("keeps escaped plain text safe for HTML notification bodies", () => {
		expect(escapeHtml(`A&B <script>alert("x")</script> 'quote'`)).toBe(
			"A&amp;B &lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &#39;quote&#39;"
		);
		expect(toHtmlText("Line <one>\nLine & two")).toBe("Line &lt;one&gt;<br />Line &amp; two");
	});

	it("keeps SMTP delivery result classification stable", () => {
		expect(getDeliveryError({ accepted: [" ok@example.com "], rejected: ["bad@example.com"] })).toBeNull();
		expect(getDeliveryError({ accepted: [], rejected: [" bad@example.com ", 42, null] })).toBe(
			"SMTP rejected all recipients: bad@example.com, 42"
		);
		expect(getDeliveryError({ accepted: [], rejected: [], response: "550 relay denied" })).toBe(
			"SMTP did not confirm accepted recipients. Response: 550 relay denied"
		);
		expect(getDeliveryError({ accepted: [], rejected: [], response: "" })).toBe(
			"SMTP did not confirm accepted recipients."
		);
	});
});
