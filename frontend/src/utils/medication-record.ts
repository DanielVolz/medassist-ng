import type { Medication } from "../types";

function isSameValue(a: unknown, b: unknown): boolean {
	if (Object.is(a, b)) return true;
	if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
	if (Array.isArray(a) !== Array.isArray(b)) return false;
	const aKeys = Object.keys(a);
	const bKeys = Object.keys(b);
	if (aKeys.length !== bKeys.length) return false;
	return aKeys.every(
		(key) =>
			Object.hasOwn(b, key) && isSameValue((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key])
	);
}

/**
 * Whether two copies of a medication hold the same content. A copy kept next to the list (an open detail dialog)
 * must follow every changed field of the list entry, not just the stock fields: the package size can change
 * while the stock fields and the update time stay the same.
 */
export function isSameMedicationRecord(a: Medication, b: Medication): boolean {
	return isSameValue(a, b);
}
