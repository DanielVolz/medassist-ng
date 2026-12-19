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
