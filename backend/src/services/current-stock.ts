import type { doseTracking, medications } from "../db/schema.js";
import { parseDoseId } from "../utils/dose-id.js";
import { isAmountBasedPackageType } from "../utils/package-profiles.js";
import {
	countScheduledOccurrencesInRange,
	createOccurrenceAtDate,
	getDateOnlyTimestamp,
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
function computeMedicationConsumed(options: CurrentStockOptions): number {
	const { medication, doses, stockCalculationMode, nowMs = Date.now() } = options;

	const schedule = normalizeMedicationSchedule(medication);
	const intakes = schedule.intakes;

	const relevantDoses = doses.filter((dose) => !dose.dismissed);
	const stockCorrectionCutoff = medication.lastStockCorrectionAt
		? new Date(medication.lastStockCorrectionAt).getTime()
		: 0;
	let consumed = 0;

	if (stockCalculationMode === "automatic") {
		const medicationTakenBy = schedule.takenBy;

		intakes.forEach((intake, intakeIndex) => {
			const usage = normalizeIntakeUsageForStock(intake, medication.medicationForm, medication.packageType);
			const intakeStart = parseLocalDateTime(intake.start).getTime();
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

			let lastAutoConsumedDateMs = 0;
			if (effectiveStart <= nowMs) {
				const { count: occurrences, lastOccurrenceMs } = countScheduledOccurrencesInRange(
					intake,
					effectiveStart,
					nowMs
				);
				consumed += occurrences * usage * peopleForThisIntake.length;

				if (lastOccurrenceMs !== null) {
					lastAutoConsumedDateMs = getDateOnlyTimestamp(new Date(lastOccurrenceMs));
				}
			}

			for (const dose of relevantDoses) {
				const parsedDose = parseDoseId(dose.doseId);
				if (!parsedDose || parsedDose.medicationId !== medication.id || parsedDose.intakeIndex !== intakeIndex) {
					continue;
				}

				// A stock correction stores the physical stock at its instant, which already reflects every dose taken
				// before it. Such a dose must not be deducted again, neither when it is recorded nor when its
				// scheduled occurrence passes.
				const takenBeforeCorrection = stockCorrectionCutoff > 0 && getDoseTakenAtMs(dose) <= stockCorrectionCutoff;
				const occurrenceMs = createOccurrenceAtDate(new Date(parsedDose.timestampMs), new Date(intakeStart));

				// Occurrences already counted above are not counted again for their recorded dose.
				if (parsedDose.timestampMs <= lastAutoConsumedDateMs) {
					const occurrenceCountedAutomatically =
						occurrenceMs >= effectiveStart &&
						occurrenceMs <= nowMs &&
						getNextScheduledOccurrenceTime(intake, occurrenceMs) === occurrenceMs;
					if (takenBeforeCorrection && occurrenceCountedAutomatically) consumed -= usage;
					continue;
				}

				// An occurrence at or before the correction instant is part of the corrected stock as well.
				if (takenBeforeCorrection || (stockCorrectionCutoff > 0 && occurrenceMs <= stockCorrectionCutoff)) continue;

				consumed += usage;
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
