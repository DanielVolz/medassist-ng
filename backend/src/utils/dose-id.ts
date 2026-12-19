import {
	canonicalizeDoseDayKey,
	canonicalizeDoseId,
	doseDayKeyToLocalDayStartMs,
	getDoseDayKeyMs,
	isCanonicalDoseDayKey,
	toLegacyDoseId,
} from "@medassist/shared";

const doseIdPattern = /^(\d+)-(\d+)-(\d+)(?:-(.+))?$/;

const DAY_MS = 86_400_000;

export type ParsedDoseId = {
	medicationId: number;
	intakeIndex: number;
	/** Local midnight of the dose's calendar date. Resolves both canonical and legacy day keys. */
	timestampMs: number;
	/** Day key exactly as stored in the dose ID. */
	dayKeyMs: number;
	personSuffix: string | null;
};

// This parser validates scheduled-dose syntax only. Persisted anchor classification must use the
// as_needed_intake_events companion relation because an anchor may intentionally match this syntax.
export function parseDoseId(doseId: string): ParsedDoseId | null {
	const match = doseIdPattern.exec(doseId);
	if (!match) {
		return null;
	}

	const medicationId = Number.parseInt(match[1], 10);
	const intakeIndex = Number.parseInt(match[2], 10);
	const dayKeyMs = Number.parseInt(match[3], 10);
	const personSuffix = match[4] ? match[4].trim() : null;

	if (Number.isNaN(medicationId) || Number.isNaN(intakeIndex) || Number.isNaN(dayKeyMs) || intakeIndex < 0) {
		return null;
	}

	return {
		medicationId,
		intakeIndex,
		timestampMs: doseDayKeyToLocalDayStartMs(dayKeyMs),
		dayKeyMs,
		personSuffix,
	};
}

export function buildDoseId(
	medicationId: number,
	intakeIndex: number,
	dayKeyMs: number,
	personSuffix?: string | null
): string {
	const base = `${medicationId}-${intakeIndex}-${dayKeyMs}`;
	return personSuffix ? `${base}-${personSuffix}` : base;
}

/**
 * Every stored form of a scheduled dose: the canonical ID first, then the ID older versions wrote in this
 * server's time zone. Lookups must match both so rows recorded before the upgrade are found; writes use
 * the canonical form only. IDs created in another time zone have no recognizable legacy form.
 */
export function getDoseIdLookupForms(doseId: string): string[] {
	const canonicalDoseId = canonicalizeDoseId(doseId);
	const legacyDoseId = toLegacyDoseId(canonicalDoseId);
	return legacyDoseId === canonicalDoseId ? [canonicalDoseId] : [canonicalDoseId, legacyDoseId];
}

/** Day key (UTC midnight) of the calendar date that `now` shows in the given IANA time zone. */
export function getDoseDayKeyInTimezone(timezone: string, now: Date = new Date()): number {
	const [year, month, day] = now.toLocaleDateString("en-CA", { timeZone: timezone }).split("-").map(Number);
	return Date.UTC(year, month - 1, day);
}

/**
 * The dose's calendar day and "today" as comparable day keys. Canonical IDs carry the user's calendar day, so
 * today is read in the user's time zone. Legacy IDs carry the server's calendar day and keep that reference.
 */
export function getDoseDayPosition(
	dose: ParsedDoseId,
	userTimezone: string,
	now: Date = new Date()
): { doseDayKeyMs: number; todayDayKeyMs: number } {
	const todayDayKeyMs = isCanonicalDoseDayKey(dose.dayKeyMs)
		? getDoseDayKeyInTimezone(userTimezone, now)
		: getDoseDayKeyMs(now);
	return { doseDayKeyMs: getDoseDayKeyMs(new Date(dose.timestampMs)), todayDayKeyMs };
}

export function isFutureDoseDay(dose: ParsedDoseId, userTimezone: string, now: Date = new Date()): boolean {
	const { doseDayKeyMs, todayDayKeyMs } = getDoseDayPosition(dose, userTimezone, now);
	return doseDayKeyMs > todayDayKeyMs;
}

export type DoseDateRange = {
	startMs: number;
	endMs: number;
	/** First canonical day key whose midnight in the user's time zone is not before `startMs`. */
	firstDayKeyMs: number;
	/** Canonical day key after the last day whose midnight in the user's time zone is before `endMs`. */
	endDayKeyMs: number;
};

/**
 * Translates an instant range into canonical day keys. A dose belongs to the range when its calendar day
 * starts inside `[startMs, endMs)` in the user's time zone, which keeps the first and last report day stable
 * for time zones whose midnight differs from UTC midnight.
 */
export function buildDoseDateRange(startMs: number, endMs: number, userTimezone: string): DoseDateRange {
	return {
		startMs,
		endMs,
		firstDayKeyMs: getDoseDayKeyInTimezone(userTimezone, new Date(startMs - 1)) + DAY_MS,
		endDayKeyMs: getDoseDayKeyInTimezone(userTimezone, new Date(endMs - 1)) + DAY_MS,
	};
}

/**
 * Legacy keys written in this server's time zone are first mapped to their calendar day and compared by day key,
 * like canonical IDs. Only keys from an unrecognizable time zone keep the instant range.
 */
export function isDoseWithinDateRange(dose: ParsedDoseId, range: DoseDateRange): boolean {
	const dayKeyMs = canonicalizeDoseDayKey(dose.dayKeyMs);
	if (isCanonicalDoseDayKey(dayKeyMs)) {
		return dayKeyMs >= range.firstDayKeyMs && dayKeyMs < range.endDayKeyMs;
	}
	return dose.dayKeyMs >= range.startMs && dose.dayKeyMs < range.endMs;
}
