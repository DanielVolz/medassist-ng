const DAY_MS = 86_400_000;

function readDigitsEnd(text: string, start: number): number {
	let end = start;
	while (end < text.length && text.charCodeAt(end) >= 48 && text.charCodeAt(end) <= 57) {
		end += 1;
	}
	return end;
}

/** Splits `<digits>-<digits>-<dayKeyMs><suffix>` without a regular expression to avoid backtracking on library input. */
function splitDoseId(doseId: string): { prefix: string; dayKey: string; suffix: string } | null {
	const firstEnd = readDigitsEnd(doseId, 0);
	if (firstEnd === 0 || doseId[firstEnd] !== "-") return null;
	const secondEnd = readDigitsEnd(doseId, firstEnd + 1);
	if (secondEnd === firstEnd + 1 || doseId[secondEnd] !== "-") return null;
	const keyStart = secondEnd + 1;
	const keyEnd = readDigitsEnd(doseId, keyStart);
	if (keyEnd === keyStart) return null;
	return {
		prefix: doseId.slice(0, keyStart),
		dayKey: doseId.slice(keyStart, keyEnd),
		suffix: doseId.slice(keyEnd),
	};
}

/**
 * Day key embedded in scheduled dose IDs: UTC midnight of the calendar date the occurrence falls on.
 * It depends only on the calendar date, so browsers and servers in different time zones agree on it.
 */
export function getDoseDayKeyMs(date: Date): number {
	return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate());
}

/** True for UTC-midnight day keys; legacy keys are local-midnight timestamps and are not multiples of a day. */
export function isCanonicalDoseDayKey(dayKeyMs: number): boolean {
	return dayKeyMs % DAY_MS === 0;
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
	if (isCanonicalDoseDayKey(dayKeyMs)) {
		return new Date(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()).getTime();
	}
	return getLocalDayStartMs(date);
}

/**
 * Converts a legacy day key created in the current runtime's time zone to the canonical key.
 * Keys that are already canonical, or were created in another time zone, are returned unchanged.
 */
export function canonicalizeDoseDayKey(dayKeyMs: number): number {
	if (isCanonicalDoseDayKey(dayKeyMs)) return dayKeyMs;
	const date = new Date(dayKeyMs);
	if (getLocalDayStartMs(date) !== dayKeyMs) return dayKeyMs;
	return getDoseDayKeyMs(date);
}

function mapDoseIdDayKey(doseId: string, mapDayKey: (dayKeyMs: number) => number): string {
	const parts = splitDoseId(doseId);
	if (!parts) return doseId;
	const dayKeyMs = Number.parseInt(parts.dayKey, 10);
	if (!Number.isSafeInteger(dayKeyMs)) return doseId;
	return `${parts.prefix}${mapDayKey(dayKeyMs)}${parts.suffix}`;
}

/** Rewrites a legacy dose ID created in the current runtime's time zone to its canonical form. */
export function canonicalizeDoseId(doseId: string): string {
	return mapDoseIdDayKey(doseId, canonicalizeDoseDayKey);
}

/**
 * Rewrites a canonical dose ID to the form older versions generated in the current runtime's time zone
 * (local midnight of the same calendar date). Servers use it to find rows stored before the upgrade.
 * IDs without a canonical day key are returned unchanged.
 */
export function toLegacyDoseId(doseId: string): string {
	return mapDoseIdDayKey(doseId, (dayKeyMs) => {
		if (!isCanonicalDoseDayKey(dayKeyMs)) return dayKeyMs;
		return doseDayKeyToLocalDayStartMs(dayKeyMs);
	});
}
