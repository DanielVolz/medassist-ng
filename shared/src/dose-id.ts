const DAY_MS = 86_400_000;
const doseIdKeyPattern = /^(\d+-\d+-)(\d+)(.*)$/;

/**
 * Day key embedded in scheduled dose IDs: UTC midnight of the calendar date the occurrence falls on.
 * It depends only on the calendar date, so browsers and servers in different time zones agree on it.
 */
export function getDoseDayKeyMs(date: Date): number {
	return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate());
}

function getLocalDayStartMs(date: Date): number {
	return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}

/**
 * Local midnight of the calendar date a day key refers to. Canonical keys (UTC midnight) resolve to the
 * same calendar date everywhere; legacy keys resolve to the date they show in the current runtime.
 */
export function doseDayKeyToLocalDayStartMs(dayKeyMs: number): number {
	const date = new Date(dayKeyMs);
	if (dayKeyMs % DAY_MS === 0) {
		return new Date(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()).getTime();
	}
	return getLocalDayStartMs(date);
}

/**
 * Converts a legacy day key created in the current runtime's time zone to the canonical key.
 * Keys that are already canonical, or were created in another time zone, are returned unchanged.
 */
export function canonicalizeDoseDayKey(dayKeyMs: number): number {
	if (dayKeyMs % DAY_MS === 0) return dayKeyMs;
	const date = new Date(dayKeyMs);
	if (getLocalDayStartMs(date) !== dayKeyMs) return dayKeyMs;
	return getDoseDayKeyMs(date);
}

/** Rewrites a legacy dose ID created in the current runtime's time zone to its canonical form. */
export function canonicalizeDoseId(doseId: string): string {
	const match = doseIdKeyPattern.exec(doseId);
	if (!match) return doseId;
	const dayKeyMs = Number.parseInt(match[2], 10);
	if (!Number.isSafeInteger(dayKeyMs)) return doseId;
	return `${match[1]}${canonicalizeDoseDayKey(dayKeyMs)}${match[3]}`;
}
