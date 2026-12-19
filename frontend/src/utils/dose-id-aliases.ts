import { canonicalizeDoseId } from "@medassist/shared";

let storedDoseIdByCanonicalId = new Map<string, string>();

/**
 * Maps dose IDs as stored by the server to the canonical IDs this browser generates. Doses recorded
 * by older versions used local midnight of the recording browser, so only IDs created in this
 * browser's time zone can be recognized. Remembers the stored form for requests that must address
 * an existing record; call it once per complete server payload so stale aliases are dropped.
 */
export function canonicalizeStoredDoseIds(storedDoseIds: Iterable<string>): string[] {
	const aliases = new Map<string, string>();
	const canonicalDoseIds: string[] = [];
	for (const storedDoseId of storedDoseIds) {
		const canonicalDoseId = canonicalizeDoseId(storedDoseId);
		if (canonicalDoseId !== storedDoseId) aliases.set(canonicalDoseId, storedDoseId);
		canonicalDoseIds.push(canonicalDoseId);
	}
	storedDoseIdByCanonicalId = aliases;
	return canonicalDoseIds;
}

/** The ID under which the server stored the dose, for requests that address an existing record. */
export function toStoredDoseId(canonicalDoseId: string): string {
	return storedDoseIdByCanonicalId.get(canonicalDoseId) ?? canonicalDoseId;
}
