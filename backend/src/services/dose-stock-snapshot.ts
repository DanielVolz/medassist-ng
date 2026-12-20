import { eq } from "drizzle-orm";
import { db, readSnapshot } from "../db/client.js";
import { doseTracking, medications, userSettings } from "../db/schema.js";
import {
	excludeAsNeededAnchors,
	selectActiveAsNeededStockEffects,
	selectAsNeededAnchorRows,
	toStockEffectsMilliMap,
} from "./as-needed-intakes-service.js";
import { computeMedicationStocks } from "./current-stock.js";

/**
 * The scheduled dose rows of a user and the authoritative stock of their medications. Everything stock depends on
 * (doses, medications, stock mode, as-needed effects) is read in one snapshot, so a refill or stock correction
 * committing while the request runs can never yield a stock that mixes the state before and after it. The stock
 * is evaluated at the time of the call.
 */
export async function loadDoseStockSnapshot(userId: number) {
	const [allDoses, anchorRows, userMedications, [settings], effectRows] = await readSnapshot([
		db.select().from(doseTracking).where(eq(doseTracking.userId, userId)),
		selectAsNeededAnchorRows(db, userId),
		db.select().from(medications).where(eq(medications.userId, userId)),
		db
			.select({ stockCalculationMode: userSettings.stockCalculationMode })
			.from(userSettings)
			.where(eq(userSettings.userId, userId)),
		selectActiveAsNeededStockEffects(db, userId),
	]);

	// Raw lists intentionally return every row of a dose: clients resolve the effective state, and collapsing here
	// would drop the cross-time-zone ID and the outside-link protection info.
	const doses = excludeAsNeededAnchors(allDoses, anchorRows);
	return {
		doses,
		stock: computeMedicationStocks({
			medications: userMedications,
			doses,
			stockCalculationMode: settings?.stockCalculationMode === "manual" ? "manual" : "automatic",
			asNeededStockEffectsMilli: toStockEffectsMilliMap(effectRows),
		}),
	};
}
