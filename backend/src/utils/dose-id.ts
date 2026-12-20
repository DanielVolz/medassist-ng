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

type DoseRowCandidate = { doseId: string; dismissed: boolean | null };

/**
 * The single state a dose has when several rows exist for it (for example a legacy and a canonical row): a taken
 * row wins over a skipped one, and within the same state the canonical-ID row wins over a legacy sibling. The
 * result does not depend on the order of `rows`. Rows of different doses must not be mixed.
 */
export function pickEffectiveDoseRow<T extends DoseRowCandidate>(rows: T[]): T | undefined {
	const isCanonicalRow = (row: T) => row.doseId === canonicalizeDoseId(row.doseId);
	return (
		rows.find((row) => !row.dismissed && isCanonicalRow(row)) ??
		rows.find((row) => !row.dismissed) ??
		rows.find(isCanonicalRow) ??
		rows[0]
	);
}

/** Reduces rows to one effective row per logical dose, so a dose stored under both ID forms is counted once. */
export function collapseToEffectiveDoseRows<T extends DoseRowCandidate>(rows: T[]): T[] {
	const rowsByCanonicalDoseId = new Map<string, T[]>();
	for (const row of rows) {
		const canonicalDoseId = canonicalizeDoseId(row.doseId);
		const doseRows = rowsByCanonicalDoseId.get(canonicalDoseId) ?? [];
		doseRows.push(row);
		rowsByCanonicalDoseId.set(canonicalDoseId, doseRows);
	}
	return [...rowsByCanonicalDoseId.values()].flatMap((doseRows) => pickEffectiveDoseRow(doseRows) ?? []);
}

const dayKeyFormatters = new Map<string, Intl.DateTimeFormat>();

function getDayKeyFormatter(timezone: string): Intl.DateTimeFormat {
	const cached = dayKeyFormatters.get(timezone);
	if (cached) return cached;
	const formatter = new Intl.DateTimeFormat("en-CA", {
		timeZone: timezone,
		year: "numeric",
		month: "numeric",
		day: "numeric",
	});
	dayKeyFormatters.set(timezone, formatter);
	return formatter;
}

/** Day key (UTC midnight) of the calendar date that `now` shows in the given IANA time zone. */
export function getDoseDayKeyInTimezone(timezone: string, now: Date = new Date()): number {
	const parts = getDayKeyFormatter(timezone).formatToParts(now);
	const readPart = (type: "year" | "month" | "day") => Number(parts.find((part) => part.type === type)?.value);
	return Date.UTC(readPart("year"), readPart("month") - 1, readPart("day"));
}

/** "Today" as day keys: in the user's time zone for canonical IDs and in the server's for legacy IDs. */
export type TodayDoseDayKeys = { userDayKeyMs: number; serverDayKeyMs: number };

/** Compute once per request or batch and pass it to the per-dose checks. */
export function getTodayDoseDayKeys(userTimezone: string, now: Date = new Date()): TodayDoseDayKeys {
	return { userDayKeyMs: getDoseDayKeyInTimezone(userTimezone, now), serverDayKeyMs: getDoseDayKeyMs(now) };
}

/**
 * The dose's calendar day and "today" as comparable day keys. Canonical IDs carry the user's calendar day, so
 * today is read in the user's time zone. Legacy IDs carry the server's calendar day and keep that reference.
 */
export function getDoseDayPosition(
	dose: ParsedDoseId,
	today: TodayDoseDayKeys
): { doseDayKeyMs: number; todayDayKeyMs: number } {
	const todayDayKeyMs = isCanonicalDoseDayKey(dose.dayKeyMs) ? today.userDayKeyMs : today.serverDayKeyMs;
	return { doseDayKeyMs: getDoseDayKeyMs(new Date(dose.timestampMs)), todayDayKeyMs };
}

export function isFutureDoseDay(dose: ParsedDoseId, today: TodayDoseDayKeys): boolean {
	const { doseDayKeyMs, todayDayKeyMs } = getDoseDayPosition(dose, today);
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

const calendarDayPattern = /^\d{4}-\d{2}-\d{2}$/;

/** Canonical day key (UTC midnight) of a `YYYY-MM-DD` calendar day, or null for a malformed or impossible date. */
export function parseCalendarDayKeyMs(day: string): number | null {
	if (!calendarDayPattern.test(day)) return null;
	const [year, month, date] = day.split("-").map(Number);
	const dayKeyMs = Date.UTC(year, month - 1, date);
	return new Date(dayKeyMs).toISOString().startsWith(day) ? dayKeyMs : null;
}

/**
 * Like `buildDoseDateRange`, but the first and last report day are calendar days the user picked, so no time
 * zone is involved for canonical keys. `untilDayKeyMs` is exclusive. The instants still bound legacy keys that
 * cannot be mapped to a calendar day.
 */
export function buildDoseDateRangeFromDays(
	startMs: number,
	endMs: number,
	fromDayKeyMs: number,
	untilDayKeyMs: number
): DoseDateRange {
	return { startMs, endMs, firstDayKeyMs: fromDayKeyMs, endDayKeyMs: untilDayKeyMs };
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
