import { doseDayKeyToLocalDayStartMs } from "@medassist/shared";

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
