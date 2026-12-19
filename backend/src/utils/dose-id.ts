import { doseDayKeyToLocalDayStartMs, getDoseDayKeyMs, isCanonicalDoseDayKey } from "@medassist/shared";

const doseIdPattern = /^(\d+)-(\d+)-(\d+)(?:-(.+))?$/;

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
