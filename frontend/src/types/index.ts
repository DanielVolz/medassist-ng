// =============================================================================
// Core Types for MedAssist
// =============================================================================

export type { PackageType } from "./package-profiles";
export {
	allowsPillFormSelection,
	getPackageProfile,
	isAmountBasedPackageType,
	isDiscreteCountPackageType,
	isLiquidContainerPackageType,
	isPackageAmountPackageType,
	isTubePackageType,
	normalizePackageType,
	PACKAGE_PROFILES,
} from "./package-profiles";

import type { PackageType } from "./package-profiles";
import { isDiscreteCountPackageType, isPackageAmountPackageType } from "./package-profiles";

// Common medication dose units
export type DoseUnit = "mg" | "g" | "mcg" | "ml" | "units" | "puffs" | "injections";
export type ScheduleMode = "interval" | "weekdays";
export type WeekdayCode = "mon" | "tue" | "wed" | "thu" | "fri" | "sat" | "sun";

type MedicationForm = "tablet" | "capsule" | "topical" | "liquid";
type PillForm = "tablet" | "capsule";
type LifecycleCategory = "refill_when_empty" | "treatment_period";
type PackageAmountUnit = "ml" | "g";
type MedicationEnrichmentDoseUnit = DoseUnit | "IU" | "drops" | "puffs";
type MedicationEnrichmentMatchType = "brand" | "ingredient";
type MedicationEnrichmentGenericStatus = "generic" | "original" | "unknown";
type MedicationEnrichmentSearchSource = "ema" | "rxnorm" | "openfda";
type MedicationEnrichmentSource =
	MedicationEnrichmentSearchSource | "ema+rxnorm" | "ema+openfda" | "rxnorm+openfda" | "ema+rxnorm+openfda";

export type MedicationEnrichmentSearchResult = {
	code: string;
	name: string;
	genericName: string | null;
	authorisationHolder: string | null;
	therapeuticArea: string | null;
	matchType: MedicationEnrichmentMatchType;
	genericStatus: MedicationEnrichmentGenericStatus;
	authorisationDate: string | null;
	source: MedicationEnrichmentSearchSource;
	packageOptions: MedicationEnrichmentPackageOption[];
};

export type MedicationEnrichmentSearchResponse = {
	query: string;
	normalizedQuery: string;
	hasMore: boolean;
	results: MedicationEnrichmentSearchResult[];
};

export type MedicationEnrichmentStrengthOption = {
	label: string;
	pillWeightMg: number | null;
	doseUnit: MedicationEnrichmentDoseUnit | null;
};

export type MedicationEnrichmentPackageOption = {
	label: string;
	description: string;
	packageType: PackageType;
	packCount: number;
	blistersPerPack: number | null;
	pillsPerBlister: number | null;
	totalPills: number | null;
	looseTablets: number | null;
	packageAmountValue: number | null;
	packageAmountUnit: PackageAmountUnit | null;
};

export type MedicationEnrichmentEnrichResponse = {
	selection: {
		name: string;
		genericName: string | null;
		therapeuticArea: string | null;
		indication: string | null;
		atcCode: string | null;
		source: MedicationEnrichmentSource;
	};
	suggestions: {
		name: string;
		genericName: string | null;
		medicationForm: MedicationForm | null;
		strengthOptions: MedicationEnrichmentStrengthOption[];
		packageOptions: MedicationEnrichmentPackageOption[];
	};
	meta: {
		rxNormMatched: boolean;
		openFdaMatched: boolean;
		partial: boolean;
		note: string | null;
	};
};

export const DOSE_UNITS: { value: DoseUnit; label: string }[] = [
	{ value: "mg", label: "mg" },
	{ value: "g", label: "g" },
	{ value: "mcg", label: "mcg (µg)" },
	{ value: "ml", label: "ml" },
	{ value: "units", label: "units" },
	{ value: "puffs", label: "puffs" },
	{ value: "injections", label: "injections" },
];

export type Blister = {
	usage: number;
	every: number;
	start: string;
};

export type IntakeUnit = "ml" | "tsp" | "tbsp";

/**
 * Intake with per-intake takenBy support.
 * Extends Blister with per-intake user assignment.
 */
export type Intake = {
	scheduleIndex?: number; // Original owner index for a person-scoped shared schedule
	usage: number;
	every: number;
	start: string;
	scheduleMode?: ScheduleMode | null;
	weekdays?: WeekdayCode[] | null;
	intakeUnit?: IntakeUnit | null;
	takenBy: string | null; // Per-intake user assignment (single person or null)
	intakeRemindersEnabled: boolean;
};

export type Medication = {
	id: number;
	name: string;
	genericName?: string | null;
	takenBy: string[]; // Medication-level takenBy (legacy, still used for filtering)
	packageType: PackageType;
	packCount: number;
	blistersPerPack: number;
	pillsPerBlister: number;
	totalPills?: number | null; // For bottle type: total capacity of the container
	looseTablets: number; // For blister: extra loose pills; for bottle: current stock
	stockAdjustment?: number;
	scheduleStockRebaseMilli?: number;
	asNeededStockEffect?: number;
	hasRegularSchedule?: boolean;
	lastStockCorrectionAt?: string | null;
	pillWeightMg?: number | null;
	doseUnit?: DoseUnit | null; // Unit for the dose (mg, g, mcg, ml, IU, etc.)
	medicationForm?: MedicationForm | null;
	pillForm?: PillForm | null;
	lifecycleCategory?: LifecycleCategory | null;
	packageAmountValue?: number | null;
	packageAmountUnit?: PackageAmountUnit | null;
	medicationStartDate?: string | null;
	medicationEndDate?: string | null;
	autoMarkObsoleteAfterEndDate?: boolean;
	blisters: Blister[]; // Legacy array format
	intakes?: Intake[]; // New intake format with per-intake takenBy
	imageUrl?: string | null;
	expiryDate?: string | null;
	notes?: string | null;
	prescriptionEnabled?: boolean;
	prescriptionAuthorizedRefills?: number | null;
	prescriptionRemainingRefills?: number | null;
	prescriptionLowRefillThreshold?: number;
	prescriptionExpiryDate?: string | null;
	intakeRemindersEnabled?: boolean; // Medication-level setting (deprecated, use per-intake)
	isObsolete?: boolean;
	obsoleteAt?: string | null;
	dismissedUntil?: string | null; // ISO date string (YYYY-MM-DD) - all past doses until this date are dismissed
	updatedAt: string | number | null;
};

export type AsNeededQuantityUnit = "pills" | "ml" | "puffs" | "injections" | "application";
type AsNeededLifecycle = "active_no_schedule" | "active_scheduled" | "ended" | "obsolete";
type AsNeededEligibilityReason = "eligible" | "has_regular_schedule" | "ended" | "obsolete";

export type AsNeededIntakeEvent = {
	eventType: "as_needed";
	eventId: string;
	medicationId: number;
	medication: {
		name: string;
		genericName: string | null;
		medicationForm: string;
		packageType: string;
		isObsolete: boolean;
		hasRegularSchedule: boolean;
		lifecycle: AsNeededLifecycle;
		recordEligibility: { eligible: boolean; reason: AsNeededEligibilityReason };
	};
	occurredAt: string;
	recordedAt: string;
	quantity: number;
	quantityUnit: AsNeededQuantityUnit;
	person: string | null;
	source: "owner_as_needed";
	status: "active" | "reversed";
	revision: number;
	stockEffect: number;
	stockEffectReason: "applied" | "non_measurable" | "before_correction" | "superseded_by_correction";
	stockCutoffAt: string | null;
	replacementForEventId: string | null;
	reversedAt: string | null;
	journal: null | { doseId: string; mood: string | null; note: string | null; createdAt: string; updatedAt: string };
};

export type AsNeededIntakeMutationResponse = {
	event: AsNeededIntakeEvent;
	inventory: {
		currentStock: number;
		unit: AsNeededQuantityUnit;
		capacity: number | null;
		reconciliationRequired: boolean;
	};
};

export type AsNeededIntakeListResponse = {
	events: AsNeededIntakeEvent[];
	nextCursor: string | null;
};

export type PlannerRow = {
	medicationId: number;
	medicationName: string;
	totalPills: number;
	currentPills?: number;
	plannerUsage: number;
	blisterSize: number;
	blistersNeeded: number;
	fullBlisters: number;
	loosePills: number;
	enough: boolean;
	packageType?: PackageType;
};

export type RefillEntry = {
	id: number;
	packsAdded: number;
	loosePillsAdded?: number;
	quantityAdded: number;
	usedPrescription?: boolean;
	refillDate: string;
};

export type FormBlister = {
	usage: string;
	every: string;
	startDate: string;
	startTime: string;
};

/**
 * Form state for intake entry with per-intake takenBy support.
 */
export type FormIntake = {
	usage: string;
	every: string;
	startDate: string;
	startTime: string;
	scheduleMode?: ScheduleMode;
	weekdays?: WeekdayCode[];
	intakeUnit?: IntakeUnit;
	takenBy: string; // Single person or empty string (empty = null for everyone)
	intakeRemindersEnabled: boolean;
};

export type FormState = {
	name: string;
	genericName: string;
	takenBy: string[]; // Medication-level takenBy (legacy/compatibility)
	medicationForm: MedicationForm;
	pillForm: PillForm;
	lifecycleCategory: LifecycleCategory;
	packageType: PackageType;
	packCount: string;
	blistersPerPack: string;
	pillsPerBlister: string;
	packageAmountValue: string;
	packageAmountUnit: PackageAmountUnit;
	totalPills: string; // For bottle type: total capacity
	looseTablets: string; // For blister: extra loose pills; for bottle: current stock
	pillWeightMg: string;
	doseUnit: DoseUnit; // Unit for the dose (mg, g, mcg, ml, IU, etc.)
	medicationStartDate: string;
	medicationEndDate: string;
	autoMarkObsoleteAfterEndDate: boolean;
	expiryDate: string;
	notes: string;
	prescriptionEnabled: boolean;
	prescriptionAuthorizedRefills: string;
	prescriptionRemainingRefills: string;
	prescriptionLowRefillThreshold: string;
	prescriptionExpiryDate: string;
	intakeRemindersEnabled: boolean; // Deprecated, kept for backward compat
	blisters: FormBlister[]; // Legacy form format
	intakes: FormIntake[]; // New form format with per-intake takenBy
};

export type FieldErrors = {
	name?: string;
	genericName?: string;
	takenBy?: string;
	notes?: string;
};

export type Coverage = {
	medicationId?: number;
	name: string;
	medsLeft: number;
	/** Whole units the backend counts as in stock (floored raw value, not the 1-decimal display value). Set by calculateCoverage. */
	stockFloor?: number;
	daysLeft: number | null;
	depletionDate: string | null;
	depletionTime: number | null;
	nextDose: string | null;
};

export type StockStatus = {
	level: "out-of-stock" | "critical" | "low" | "normal" | "high";
	className: string;
	label: string;
};

export type StockThresholds = {
	lowStockDays: number;
	normalStockDays: number;
	highStockDays: number;
	criticalStockDays: number; // Threshold for critical/danger status (typically reminderDaysBefore)
	expiryWarningDays: number; // Days before expiry to show warning
};

export type ScheduleEvent = {
	id: string;
	medName: string;
	timeStr: string;
	dateStr: string;
	usage: number;
	intakeUnit?: IntakeUnit | null;
	when: number;
	isPast: boolean;
	takenBy: string | null; // Per-intake takenBy (single person or null)
	intakeRemindersEnabled: boolean; // Per-intake reminder flag
};

export type BlisterStock = {
	fullBlisters: number;
	openBlisterPills: number;
	loosePills: number;
};

// Shared schedule types
type SharedMedication = {
	id: number;
	name: string;
	genericName?: string | null;
	pillWeightMg?: number | null;
	doseUnit?: DoseUnit | null;
	imageUrl?: string | null;
	totalPills: number;
	packageType?: PackageType;
	packCount: number;
	blistersPerPack: number;
	looseTablets: number;
	pillsPerBlister: number;
	takenBy: string[]; // Medication-level takenBy (legacy)
	blisters: Blister[]; // Legacy array format
	intakes?: Intake[]; // New intake format with per-intake takenBy
	dismissedUntil?: string | null;
	updatedAt?: string | number | null; // For filtering out doses from previous schedule configurations
	lastStockCorrectionAt?: number | null; // Timestamp in ms for stock correction cutoff
	stockAdjustment?: number; // Manual stock adjustment
	currentStock?: number | null; // Authoritative backend stock (null if unavailable)
	currentStockExact?: number | null; // Unfloored authoritative stock for exact days-left maths (null if unavailable)
	dailyUsage?: number; // Scheduled usage for the share's recipient scope
};

export type SharedScheduleData = {
	takenBy: string;
	sharedBy: string | null;
	language?: "en-US" | "de-DE" | "pt-PT" | "es-ES";
	scheduleDays: number;
	allowJournalNotes?: boolean;
	allowMarkTaken?: boolean;
	medications: SharedMedication[];
	stockThresholds?: {
		lowStockDays: number;
		normalStockDays?: number;
		highStockDays?: number;
		reminderDaysBefore?: number;
		expiryWarningDays?: number;
	};
	stockCalculationMode?: "automatic" | "manual";
	shareMedicationOverview?: boolean;
	medicationOverview?: SharedMedicationOverviewItem[] | null;
	upcomingTodayOnly?: boolean;
	shareScheduleTodayOnly?: boolean;
};

export type ExpiredLinkData = {
	ownerUsername: string;
	takenBy: string;
	language?: "en-US" | "de-DE" | "pt-PT" | "es-ES";
	expiredAt: string;
};

export type SharedMedicationOverviewItem = {
	medicationId?: number;
	name: string;
	genericName: string | null;
	imageUrl: string | null;
	packageType: PackageType;
	packCount: number;
	packageAmountValue: number | null;
	packageAmountUnit: PackageAmountUnit | null;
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

// =============================================================================
// Field Validation Limits (must match backend)
// =============================================================================
export const FIELD_LIMITS = {
	name: { min: 0, max: 100 },
	genericName: { max: 100 },
	takenBy: { max: 100 },
	notes: { max: 2000 },
} as const;

/** Returns the best display name for a medication: commercial name, or generic name as fallback */
export function getMedDisplayName(med: { name: string; genericName?: string | null }): string {
	return med.name || med.genericName || "";
}

// =============================================================================
// Helper Functions for Medication Calculations
// =============================================================================

type MedLike = Pick<
	Medication,
	"packCount" | "blistersPerPack" | "pillsPerBlister" | "looseTablets" | "packageAmountValue"
> & {
	stockAdjustment?: number;
	scheduleStockRebaseMilli?: number;
	asNeededStockEffect?: number;
	packageType?: PackageType;
	totalPills?: number | null;
};

/** Calculate total stock including persisted projection adjustments. */
export function getMedTotal(med: MedLike): number {
	const projectionAdjustment = (med.scheduleStockRebaseMilli ?? 0) / 1000;
	const asNeededStockEffect = med.asNeededStockEffect ?? 0;
	if (isDiscreteCountPackageType(med.packageType)) {
		return med.looseTablets + (med.stockAdjustment ?? 0) + projectionAdjustment - asNeededStockEffect;
	}

	// Amount-based package types use the same canonical base field as the backend:
	// looseTablets stores the current amount baseline, while totalPills is kept in sync
	// for compatibility and UI helpers.
	if (isPackageAmountPackageType(med.packageType)) {
		const baseStock = med.looseTablets ?? med.totalPills ?? 0;
		return baseStock + (med.stockAdjustment ?? 0) + projectionAdjustment - asNeededStockEffect;
	}
	// For blister type, calculate from packs + loose
	return (
		med.packCount * med.blistersPerPack * med.pillsPerBlister +
		med.looseTablets +
		(med.stockAdjustment ?? 0) +
		projectionAdjustment -
		asNeededStockEffect
	);
}

/** Get the base package size (without stockAdjustment) */
export function getPackageSize(med: MedLike): number {
	if (isDiscreteCountPackageType(med.packageType)) {
		return med.totalPills ?? med.looseTablets;
	}

	// Amount-based package types reuse the backend canonical amount baseline.
	if (isPackageAmountPackageType(med.packageType)) {
		return med.looseTablets ?? med.totalPills ?? 0;
	}
	// For blister type, calculate from packs + loose
	return med.packCount * med.blistersPerPack * med.pillsPerBlister + med.looseTablets;
}

/** Get the configured structural capacity used for stock display/limits. */
export function getStockDisplayCapacity(med: MedLike): number {
	if (isPackageAmountPackageType(med.packageType)) {
		const packageCount = Math.max(1, med.packCount || 1);
		const packageAmountValue = Number(med.packageAmountValue ?? 0);
		if (Number.isFinite(packageAmountValue) && packageAmountValue > 0) {
			return packageCount * packageAmountValue;
		}
	}

	return getPackageSize(med);
}
