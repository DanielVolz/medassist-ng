import type { MedicationStock } from "@medassist/shared";
import type { doseTracking, medications } from "../db/schema.js";
import { collapseToEffectiveDoseRows, parseDoseId } from "../utils/dose-id.js";
import { isAmountBasedPackageType } from "../utils/package-profiles.js";
import {
	countScheduledOccurrencesInRange,
	getNextScheduledOccurrenceTime,
	normalizeIntakeUsageForStock,
	normalizeMedicationSchedule,
	parseLocalDateTime,
} from "../utils/scheduler-utils.js";

type MedicationRow = Omit<typeof medications.$inferSelect, "scheduleStockRebaseMilli"> & {
	scheduleStockRebaseMilli?: number | null;
};
type DoseRow = typeof doseTracking.$inferSelect;

type CurrentStockOptions = {
	medication: MedicationRow;
	doses: DoseRow[];
	stockCalculationMode: "automatic" | "manual";
	asNeededStockEffectMilli?: number;
	nowMs?: number;
};

/** Groups dose rows by the medication encoded in their dose ID; rows with an unparseable ID are ignored. */
export function groupDosesByMedication(doses: DoseRow[]): Map<number, DoseRow[]> {
	const dosesByMedication = new Map<number, DoseRow[]>();
	for (const dose of doses) {
		const parsedDose = parseDoseId(dose.doseId);
		if (!parsedDose) continue;

		const existing = dosesByMedication.get(parsedDose.medicationId) ?? [];
		existing.push(dose);
		dosesByMedication.set(parsedDose.medicationId, existing);
	}
	return dosesByMedication;
}

function getDoseTakenAtMs(dose: DoseRow): number {
	const rawTakenAt = Number(dose.takenAt);
	if (Number.isFinite(rawTakenAt)) {
		return rawTakenAt < 1_000_000_000_000 ? rawTakenAt * 1000 : rawTakenAt;
	}

	return new Date(dose.takenAt).getTime();
}

/** Stock stored on the medication row before scheduled and recorded consumption is applied. */
function computeMedicationStoredStock(medication: MedicationRow): number {
	const structuralStock = isAmountBasedPackageType(medication.packageType)
		? medication.looseTablets
		: medication.packCount * medication.blistersPerPack * medication.pillsPerBlister + medication.looseTablets;
	return structuralStock + (medication.stockAdjustment ?? 0) + (medication.scheduleStockRebaseMilli ?? 0) / 1000;
}

/** Consumption counted against the stored stock since the medication's last stock correction. */
export function computeMedicationConsumed(options: CurrentStockOptions): number {
	const { medication, doses, stockCalculationMode, nowMs = Date.now() } = options;

	const schedule = normalizeMedicationSchedule(medication);
	const intakes = schedule.intakes;

	// A legacy and a canonical row can both exist for one dose; the effective row alone consumes stock, and a
	// skipped dose consumes nothing.
	const relevantDoses = collapseToEffectiveDoseRows(doses).filter((dose) => !dose.dismissed);
	const stockCorrectionCutoff = medication.lastStockCorrectionAt
		? new Date(medication.lastStockCorrectionAt).getTime()
		: 0;
	let consumed = 0;

	if (stockCalculationMode === "automatic") {
		const medicationTakenBy = schedule.takenBy;

		intakes.forEach((intake, intakeIndex) => {
			const usage = normalizeIntakeUsageForStock(intake, medication.medicationForm, medication.packageType);
			const intakeStartDate = parseLocalDateTime(intake.start);
			const intakeStart = intakeStartDate.getTime();
			if (Number.isNaN(intakeStart)) return;

			const effectiveStart =
				stockCorrectionCutoff > 0 && stockCorrectionCutoff >= intakeStart
					? getNextScheduledOccurrenceTime(intake, stockCorrectionCutoff, false)
					: intakeStart;
			if (effectiveStart === null) return;

			let peopleForThisIntake: Array<string | null>;
			if (intake.takenBy) {
				peopleForThisIntake = [intake.takenBy];
			} else if (medicationTakenBy.length > 0) {
				peopleForThisIntake = medicationTakenBy;
			} else {
				peopleForThisIntake = [null];
			}

			let lastAutoConsumedMs = 0;
			if (effectiveStart <= nowMs) {
				const { count: occurrences, lastOccurrenceMs } = countScheduledOccurrencesInRange(
					intake,
					effectiveStart,
					nowMs
				);
				consumed += occurrences * usage * peopleForThisIntake.length;

				if (lastOccurrenceMs !== null) {
					lastAutoConsumedMs = lastOccurrenceMs;
				}
			}

			// Compare scheduled times, not day keys, so a marked occurrence after a same-day refill
			// remains represented until the automatic counter takes it over.
			const earlyCutoff = Math.max(lastAutoConsumedMs, stockCorrectionCutoff);

			for (const dose of relevantDoses) {
				const parsedDose = parseDoseId(dose.doseId);
				if (!parsedDose || parsedDose.medicationId !== medication.id || parsedDose.intakeIndex !== intakeIndex) {
					continue;
				}

				const occurrence = new Date(parsedDose.timestampMs);
				occurrence.setHours(
					intakeStartDate.getHours(),
					intakeStartDate.getMinutes(),
					intakeStartDate.getSeconds(),
					intakeStartDate.getMilliseconds()
				);
				if (occurrence.getTime() > earlyCutoff) {
					consumed += usage;
				}
			}
		});
	} else {
		intakes.forEach((intake, intakeIndex) => {
			const usage = normalizeIntakeUsageForStock(intake, medication.medicationForm, medication.packageType);
			const intakeStart = parseLocalDateTime(intake.start);
			const intakeStartDateOnly = new Date(
				intakeStart.getFullYear(),
				intakeStart.getMonth(),
				intakeStart.getDate()
			).getTime();
			if (Number.isNaN(intakeStartDateOnly)) return;

			for (const dose of relevantDoses) {
				const parsedDose = parseDoseId(dose.doseId);
				if (!parsedDose || parsedDose.medicationId !== medication.id || parsedDose.intakeIndex !== intakeIndex) {
					continue;
				}

				const takenAtMs = getDoseTakenAtMs(dose);
				const afterCorrectionOrNoCorrection = stockCorrectionCutoff === 0 || takenAtMs > stockCorrectionCutoff;
				if (parsedDose.timestampMs >= intakeStartDateOnly && afterCorrectionOrNoCorrection) {
					consumed += usage;
				}
			}
		});
	}

	return consumed;
}

/**
 * Converts a stock amount to the whole thousandths a stock snapshot persists, never rounding up past the true
 * amount. The micro-unit rounding first absorbs floating-point noise, so an exact amount is not floored a step short.
 */
export function floorToStockMilli(amount: number): number {
	return Math.floor(Math.round(amount * 1_000_000) / 1000);
}

export function computeMedicationCurrentStockRaw(options: CurrentStockOptions): number {
	const { medication, asNeededStockEffectMilli = 0 } = options;
	const stock =
		computeMedicationStoredStock(medication) - computeMedicationConsumed(options) - asNeededStockEffectMilli / 1000;
	// Rounding absorbs floating-point drift from fractional usages, so whole stock is not floored one unit short.
	return Math.max(0, Math.round(stock * 1_000_000) / 1_000_000);
}

export function computeMedicationCurrentStock(options: CurrentStockOptions): number {
	return Math.floor(computeMedicationCurrentStockRaw(options));
}

/** Floored and exact stock from one calculation, so both values always describe the same state. */
export function computeMedicationStockSnapshot(options: CurrentStockOptions): Omit<MedicationStock, "medicationId"> {
	const currentStockExact = computeMedicationCurrentStockRaw(options);
	return { currentStock: Math.floor(currentStockExact), currentStockExact };
}

/** Stock of every given medication; `doses` are grouped once instead of being scanned per medication. */
export function computeMedicationStocks(options: {
	medications: MedicationRow[];
	doses: DoseRow[];
	stockCalculationMode: "automatic" | "manual";
	asNeededStockEffectsMilli: Map<number, number>;
}): MedicationStock[] {
	const dosesByMedication = groupDosesByMedication(options.doses);
	return options.medications.map((medication) => ({
		medicationId: medication.id,
		...computeMedicationStockSnapshot({
			medication,
			doses: dosesByMedication.get(medication.id) ?? [],
			stockCalculationMode: options.stockCalculationMode,
			asNeededStockEffectMilli: options.asNeededStockEffectsMilli.get(medication.id) ?? 0,
		}),
	}));
}
