/** Authoritative stock of one medication as computed by the backend. */
export type MedicationStock = {
	medicationId: number;
	/** Whole units, floored; the value every backend display and reminder path uses. */
	currentStock: number;
	/** Unfloored stock rounded to 1e-6, for exact days-left maths with fractional doses. */
	currentStockExact: number;
};
