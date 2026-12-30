import type { doseTracking, medications } from "../db/schema.js";
import { isAmountBasedPackageType } from "../utils/package-profiles.js";
import {
	getAverageOccurrencesPerDay,
	getNextScheduledOccurrenceTime,
	getTodayInTimezone,
	type Intake,
	normalizeIntakeUsageForStock,
	normalizeMedicationSchedule,
	scopeIntakesToTakenBy,
} from "../utils/scheduler-utils.js";
import { computeMedicationStockSnapshot, groupDosesByMedication } from "./current-stock.js";

type MedicationRow = typeof medications.$inferSelect;
type DoseRow = typeof doseTracking.$inferSelect;

export type SharedMedicationOverviewItem = {
	medicationId: number;
	name: string;
	genericName: string | null;
	imageUrl: string | null;
	packageType: string;
	packCount: number;
	packageAmountValue: number | null;
	packageAmountUnit: "ml" | "g" | null;
	blistersPerPack: number;
	pillsPerBlister: number;
	totalPills: number | null;
	looseTablets: number;
	currentStock: number | null;
	capacity: number | null;
	daysLeft: number | null;
	nextIntakeDate: string | null;
	depletionDate: string | null;
	priority: "normal" | "high" | "out-of-stock" | null;
	expiryDate: string | null;
	medicationStartDate: string | null;
	prescriptionEnabled: boolean;
	prescriptionRemainingRefills: number | null;
};

function toDateOnlyString(date: Date): string {
	const year = date.getFullYear();
	const month = String(date.getMonth() + 1).padStart(2, "0");
	const day = String(date.getDate()).padStart(2, "0");
	return `${year}-${month}-${day}`;
}

function parseDateOnly(dateOnly: string): Date {
	const [year, month, day] = dateOnly.split("-").map((value) => Number.parseInt(value, 10));
	return new Date(year, month - 1, day, 0, 0, 0, 0);
}

function computeCapacity(medication: MedicationRow): number {
	if (isAmountBasedPackageType(medication.packageType)) {
		return medication.totalPills ?? medication.looseTablets;
	}

	// Loose units are part of the current stock, so they belong to the capacity it is shown against.
	return medication.packCount * medication.blistersPerPack * medication.pillsPerBlister + medication.looseTablets;
}

export function computeDailyDoseRate(intakes: Intake[], medication: MedicationRow, personCount: number): number {
	return intakes.reduce((sum, intake) => {
		const normalizedUsage = normalizeIntakeUsageForStock(intake, medication.medicationForm, medication.packageType);
		const peoplePerOccurrence = intake.takenBy ? 1 : Math.max(1, personCount);
		return sum + normalizedUsage * getAverageOccurrencesPerDay(intake) * peoplePerOccurrence;
	}, 0);
}

function computeNextIntakeDate(intakes: Intake[], todayDateOnly: string): string | null {
	const today = parseDateOnly(todayDateOnly);
	let nextOccurrenceMs: number | null = null;

	for (const intake of intakes) {
		const occurrenceMs = getNextScheduledOccurrenceTime(intake, today.getTime(), true);
		if (occurrenceMs === null) {
			continue;
		}

		if (nextOccurrenceMs === null || occurrenceMs < nextOccurrenceMs) {
			nextOccurrenceMs = occurrenceMs;
		}
	}

	return nextOccurrenceMs === null ? null : toDateOnlyString(new Date(nextOccurrenceMs));
}

function toNullableDate(value: string | null): string | null {
	if (!value) return null;
	return value.trim() ? value : null;
}

function computeOverviewPriority(
	currentStock: number,
	daysLeft: number | null,
	thresholdDays: number
): "normal" | "high" | "out-of-stock" {
	if (currentStock <= 0 || daysLeft === 0) return "out-of-stock";
	if (daysLeft !== null && daysLeft <= thresholdDays) return "high";
	return "normal";
}

export function buildSharedMedicationOverview(options: {
	medications: MedicationRow[];
	doses: DoseRow[];
	thresholdDays: number;
	stockCalculationMode: "automatic" | "manual";
	shareTakenBy?: string;
	asNeededStockEffectsMilli?: Map<number, number>;
	nowMs?: number;
}): SharedMedicationOverviewItem[] {
	const {
		medications: medicationRows,
		doses,
		thresholdDays,
		stockCalculationMode,
		shareTakenBy,
		asNeededStockEffectsMilli,
		nowMs,
	} = options;

	const dosesByMedication = groupDosesByMedication(doses);

	const todayDateOnly = getTodayInTimezone();
	const todayDate = parseDateOnly(todayDateOnly);

	return medicationRows.map((medication) => {
		const schedule = normalizeMedicationSchedule(medication);
		const personScopedIntakes =
			shareTakenBy == null ? schedule.intakes : scopeIntakesToTakenBy(schedule.intakes, schedule.takenBy, shareTakenBy);

		const capacity = computeCapacity(medication);
		const personCount = shareTakenBy != null && shareTakenBy !== "all" ? 1 : schedule.takenBy.length;
		const dailyDoseRate = computeDailyDoseRate(personScopedIntakes, medication, personCount);
		// Stock belongs to the medication, so the recipient sees the owner's number; only the schedule-derived
		// details below are scoped to the shared person.
		const stock = computeMedicationStockSnapshot({
			medication,
			doses: dosesByMedication.get(medication.id) ?? [],
			stockCalculationMode,
			asNeededStockEffectMilli: asNeededStockEffectsMilli?.get(medication.id) ?? 0,
			nowMs,
		});
		const currentStock = stock.currentStock;
		const daysLeft = dailyDoseRate > 0 ? Math.floor(stock.currentStockExact / dailyDoseRate) : null;
		const depletionDate =
			daysLeft === null ? null : toDateOnlyString(new Date(todayDate.getTime() + daysLeft * 86_400_000));
		const priority = computeOverviewPriority(currentStock, daysLeft, thresholdDays);
		return {
			medicationId: medication.id,
			name: medication.name,
			genericName: medication.genericName,
			imageUrl: medication.imageUrl,
			packageType: medication.packageType,
			packCount: medication.packCount,
			packageAmountValue: medication.packageAmountValue,
			packageAmountUnit:
				medication.packageAmountUnit === "g" || medication.packageAmountUnit === "ml"
					? medication.packageAmountUnit
					: null,
			blistersPerPack: medication.blistersPerPack,
			pillsPerBlister: medication.pillsPerBlister,
			totalPills: medication.totalPills,
			looseTablets: medication.looseTablets,
			currentStock,
			capacity,
			daysLeft,
			nextIntakeDate: computeNextIntakeDate(personScopedIntakes, todayDateOnly),
			depletionDate,
			priority,
			expiryDate: toNullableDate(medication.expiryDate),
			medicationStartDate: toNullableDate(medication.medicationStartDate),
			prescriptionEnabled: medication.prescriptionEnabled ?? false,
			prescriptionRemainingRefills: medication.prescriptionRemainingRefills,
		};
	});
}
