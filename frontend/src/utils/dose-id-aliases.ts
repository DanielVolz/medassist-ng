import { canonicalizeDoseId } from "@medassist/shared";

let storedDoseIdByCanonicalId = new Map<string, string>();

/**
 * Maps dose IDs as stored by the server to the canonical IDs this browser generates. Doses recorded
 * by older versions used local midnight of the recording browser, so only IDs created in this
 * browser's time zone can be recognized. Remembers the stored form for requests that must address
 * an existing record, unless the canonical row exists as well. Call it once per complete server
 * payload so stale aliases are dropped.
 */
export function canonicalizeStoredDoseIds(storedDoseIds: Iterable<string>): string[] {
	const stored = [...storedDoseIds];
	const storedSet = new Set(stored);
	const aliases = new Map<string, string>();
	const canonicalDoseIds = stored.map((storedDoseId) => {
		const canonicalDoseId = canonicalizeDoseId(storedDoseId);
		// When a canonical row exists as well, requests must address that visible row, not the legacy duplicate.
		if (canonicalDoseId !== storedDoseId && !storedSet.has(canonicalDoseId)) {
			aliases.set(canonicalDoseId, storedDoseId);
		}
		return canonicalDoseId;
	});
	storedDoseIdByCanonicalId = aliases;
	return canonicalDoseIds;
}

/** The ID under which the server stored the dose, for requests that address an existing record. */
export function toStoredDoseId(canonicalDoseId: string): string {
	return storedDoseIdByCanonicalId.get(canonicalDoseId) ?? canonicalDoseId;
}

interface StoredDoseRow {
	doseId: string;
	skipped?: boolean;
	dismissed?: boolean;
}

export function isSkippedDoseRow(row: StoredDoseRow): boolean {
	return row.skipped === true || row.dismissed === true;
}

export interface EffectiveDoseRow<T extends StoredDoseRow> {
	/** Canonical dose ID the rows share. */
	doseId: string;
	/** The row that decides the state of the dose: taken beats skipped, and the canonical row beats a legacy one. */
	row: T;
	skipped: boolean;
	/** Every stored row of the dose, for flags that hold when any of them is set. */
	rows: T[];
}

/**
 * Resolves the rows of a complete server payload to one entry per canonical dose ID. A legacy and a canonical row
 * of one dose collapse to the same ID; without a single winner both a taken and a skipped state would render.
 * The winner follows the backend `pickEffectiveDoseRow` independent of the payload order: a taken row beats a
 * skipped one and, within the same state, the canonical row beats the legacy one, so source and timestamp match
 * the report and journal. Refreshes the stored-ID aliases like `canonicalizeStoredDoseIds`.
 */
export function resolveEffectiveDoseRows<T extends StoredDoseRow>(storedRows: T[]): EffectiveDoseRow<T>[] {
	const canonicalDoseIds = canonicalizeStoredDoseIds(storedRows.map((row) => row.doseId));
	const rowsByDoseId = new Map<string, T[]>();
	storedRows.forEach((row, index) => {
		const doseId = canonicalDoseIds[index];
		rowsByDoseId.set(doseId, [...(rowsByDoseId.get(doseId) ?? []), row]);
	});
	return [...rowsByDoseId].map(([doseId, rows]) => {
		const takenRows = rows.filter((candidate) => !isSkippedDoseRow(candidate));
		const candidates = takenRows.length > 0 ? takenRows : rows;
		const row = candidates.find((candidate) => candidate.doseId === doseId) ?? candidates[0];
		return { doseId, row, skipped: isSkippedDoseRow(row), rows };
	});
}
