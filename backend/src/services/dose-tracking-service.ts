import { canonicalizeDoseId } from "@medassist/shared";
import { and, desc, eq, inArray } from "drizzle-orm";
import { db } from "../db/client.js";
import { doseTracking, intakeJournal, medications, userSettings } from "../db/schema.js";
import {
	getDoseIdLookupForms,
	getTodayDoseDayKeys,
	isFutureDoseDay,
	parseDoseId,
	pickEffectiveDoseRow,
	type TodayDoseDayKeys,
} from "../utils/dose-id.js";
import { getEffectiveTimezone, normalizeMedicationIntakes, parseLocalDateTime } from "../utils/scheduler-utils.js";
import {
	filterScheduledDoseRows,
	getActiveAsNeededStockEffectMilli,
	getAsNeededAnchorDoseIds,
} from "./as-needed-intakes-service.js";
import { computeMedicationCurrentStock } from "./current-stock.js";

type Database = typeof db;

export type DoseTrackingSource = "manual" | "automatic" | "notification";

export type MarkDoseTakenResult =
	| {
			success: true;
			status: "marked" | "already_taken";
	  }
	| {
			success: false;
			code: "OUT_OF_STOCK" | "INVALID_DOSE" | "ALREADY_SKIPPED" | "FUTURE_DOSE";
			message: string;
	  };

export type DismissDosesResult =
	| { success: true; dismissedCount: number; alreadyTakenCount: number }
	| { success: false; code: "INVALID_DOSE"; message: string };

export type SkipDosesResult =
	| { success: true; skippedCount: number; alreadySkippedCount: number; switchedFromTakenCount: number }
	| { success: false; code: "INVALID_DOSE"; message: string };

function hasRealTakenTimestamp(takenAt: Date | null): boolean {
	return takenAt instanceof Date && takenAt.getTime() > 0;
}

function isDoseTrackingUniqueConflict(error: unknown): boolean {
	let current: unknown = error;
	const messages: string[] = [];
	while (current instanceof Error) {
		messages.push(current.message);
		current = current.cause;
	}
	const message = messages.join("\n").toLowerCase();
	return message.includes("unique") && message.includes("dose_tracking");
}

/**
 * The time zone that decides which calendar day a dose ID refers to as "today": the user's configured zone,
 * else the caller's already validated client zone, else the server zone.
 */
export async function loadUserTimezone(userId: number, clientTimezone?: string | null): Promise<string> {
	const [settings] = await db
		.select({ timezone: userSettings.timezone })
		.from(userSettings)
		.where(eq(userSettings.userId, userId));
	return getEffectiveTimezone(settings?.timezone, clientTimezone);
}

/** "Today" for the user's calendar; load once per request or batch and pass it to the per-dose checks. */
export async function loadTodayDoseDayKeys(userId: number, clientTimezone?: string | null): Promise<TodayDoseDayKeys> {
	return getTodayDoseDayKeys(await loadUserTimezone(userId, clientTimezone));
}

/**
 * Rows for a dose under both its canonical ID and the legacy ID older versions wrote in the server's time
 * zone, canonical first. Prevents a second row (and a second stock deduction) after an upgrade. Operations that
 * change or authorize a dose must consider every returned row; `pickEffectiveDoseRow` derives its single state.
 */
export async function findDoseTrackingRows(
	userId: number,
	doseId: string,
	database: Database = db
): Promise<(typeof doseTracking.$inferSelect)[]> {
	const lookupForms = getDoseIdLookupForms(doseId);
	const rows = await database
		.select()
		.from(doseTracking)
		.where(and(eq(doseTracking.userId, userId), inArray(doseTracking.doseId, lookupForms)));
	return rows.sort((a, b) => lookupForms.indexOf(a.doseId) - lookupForms.indexOf(b.doseId));
}

/**
 * True when any stored form of one of the doses is the reserved anchor of an as-needed intake. Scheduled
 * mutations on such a dose are invalid under every ID form, because the lookups they run match the anchor too.
 */
export async function hasAsNeededAnchorForDoses(
	userId: number,
	doseIds: string[],
	database: Database = db
): Promise<boolean> {
	const lookupForms = doseIds.flatMap(getDoseIdLookupForms);
	return (await getAsNeededAnchorDoseIds(database, userId, lookupForms)).size > 0;
}

async function findDoseTrackingRow(
	userId: number,
	doseId: string
): Promise<typeof doseTracking.$inferSelect | undefined> {
	return pickEffectiveDoseRow(await findDoseTrackingRows(userId, doseId));
}

/**
 * Deletes duplicate rows of one dose. The retained row keeps its own journal entry; without one it takes over the
 * most recently updated entry of the removed rows, so a note is not lost to the cascade. Further entries of
 * removed rows are dropped with them instead of being merged.
 */
export async function removeDuplicateDoseRows(
	input: {
		userId: number;
		keepRowId: number | null;
		removeRowIds: number[];
	},
	database: Database = db
): Promise<void> {
	if (input.removeRowIds.length === 0) return;
	if (input.keepRowId !== null) {
		const [keptEntry] = await database
			.select({ id: intakeJournal.id })
			.from(intakeJournal)
			.where(and(eq(intakeJournal.userId, input.userId), eq(intakeJournal.doseTrackingId, input.keepRowId)));
		if (!keptEntry) {
			const [movableEntry] = await database
				.select({ id: intakeJournal.id })
				.from(intakeJournal)
				.where(and(eq(intakeJournal.userId, input.userId), inArray(intakeJournal.doseTrackingId, input.removeRowIds)))
				.orderBy(desc(intakeJournal.updatedAt), desc(intakeJournal.id))
				.limit(1);
			if (movableEntry) {
				await database
					.update(intakeJournal)
					.set({ doseTrackingId: input.keepRowId })
					.where(eq(intakeJournal.id, movableEntry.id));
			}
		}
	}
	await database
		.delete(doseTracking)
		.where(and(eq(doseTracking.userId, input.userId), inArray(doseTracking.id, input.removeRowIds)));
}

/** Removes the taken record of a dose; a skipped (dismissed) record is kept. */
export async function unmarkDoseTakenForUser(input: { userId: number; doseId: string }): Promise<void> {
	await db
		.delete(doseTracking)
		.where(
			and(
				eq(doseTracking.userId, input.userId),
				inArray(doseTracking.doseId, getDoseIdLookupForms(input.doseId)),
				eq(doseTracking.dismissed, false)
			)
		);
}

export async function isDoseOutOfStock(options: { userId: number; doseId: string }): Promise<boolean> {
	const parsedDose = parseDoseId(options.doseId);
	if (!parsedDose) {
		return false;
	}

	const [medication] = await db
		.select()
		.from(medications)
		.where(and(eq(medications.id, parsedDose.medicationId), eq(medications.userId, options.userId)));

	if (!medication) {
		return false;
	}

	const [settings] = await db.select().from(userSettings).where(eq(userSettings.userId, options.userId));
	const stockCalculationMode = settings?.stockCalculationMode === "manual" ? "manual" : "automatic";

	const intakes = normalizeMedicationIntakes(medication);
	const intake = intakes[parsedDose.intakeIndex];

	const scheduledOccurrenceMs = intake
		? (() => {
				const doseDate = new Date(parsedDose.timestampMs);
				const intakeStart = parseLocalDateTime(intake.start);
				return new Date(
					doseDate.getFullYear(),
					doseDate.getMonth(),
					doseDate.getDate(),
					intakeStart.getHours(),
					intakeStart.getMinutes(),
					intakeStart.getSeconds(),
					intakeStart.getMilliseconds()
				).getTime();
			})()
		: parsedDose.timestampMs;

	const allDoses = await db.select().from(doseTracking).where(eq(doseTracking.userId, options.userId));
	const doses = await filterScheduledDoseRows(db, options.userId, allDoses);
	const asNeededStockEffectMilli = await getActiveAsNeededStockEffectMilli(db, options.userId, medication.id);
	const stockBeforeDoseMs = Math.max(0, scheduledOccurrenceMs - 1);

	// Floored like the planner and shared views, so a remaining fraction of a unit counts as empty everywhere.
	return (
		computeMedicationCurrentStock({
			medication,
			doses,
			stockCalculationMode,
			asNeededStockEffectMilli,
			nowMs: stockBeforeDoseMs,
		}) <= 0
	);
}

export async function markDoseTakenForUser(input: {
	userId: number;
	doseId: string;
	source: DoseTrackingSource;
	markedBy?: string | null;
	/** Pass when marking several doses so the user's time zone is loaded once. */
	today?: TodayDoseDayKeys;
}): Promise<MarkDoseTakenResult> {
	const doseId = canonicalizeDoseId(input.doseId);
	if (await hasAsNeededAnchorForDoses(input.userId, [doseId])) {
		return { success: false, code: "INVALID_DOSE", message: "Invalid dose ID" };
	}
	const parsedDose = parseDoseId(doseId);
	if (!parsedDose) {
		return {
			success: false,
			code: "INVALID_DOSE",
			message: "Invalid dose ID",
		};
	}

	if (isFutureDoseDay(parsedDose, input.today ?? (await loadTodayDoseDayKeys(input.userId)))) {
		return {
			success: false,
			code: "FUTURE_DOSE",
			message: "Future doses cannot be marked as taken",
		};
	}

	const existing = await findDoseTrackingRow(input.userId, doseId);

	if (existing && !existing.dismissed) {
		return { success: true, status: "already_taken" };
	}

	if (existing?.dismissed && hasRealTakenTimestamp(existing.takenAt)) {
		return { success: true, status: "already_taken" };
	}

	if (existing?.dismissed) {
		return {
			success: false,
			code: "ALREADY_SKIPPED",
			message: "Dose is already skipped",
		};
	}

	const outOfStock = await isDoseOutOfStock({ userId: input.userId, doseId });
	if (outOfStock) {
		return {
			success: false,
			code: "OUT_OF_STOCK",
			message: "Medication is out of stock",
		};
	}

	try {
		await db.insert(doseTracking).values({
			userId: input.userId,
			doseId,
			takenAt: new Date(),
			markedBy: input.markedBy ?? null,
			takenSource: input.source,
			dismissed: false,
		});
	} catch (error) {
		if (!isDoseTrackingUniqueConflict(error)) {
			throw error;
		}

		const concurrentRow = await findDoseTrackingRow(input.userId, doseId);
		if (!concurrentRow) {
			throw error;
		}
		if (!concurrentRow.dismissed || (concurrentRow.dismissed && hasRealTakenTimestamp(concurrentRow.takenAt))) {
			return { success: true, status: "already_taken" };
		}
		return {
			success: false,
			code: "ALREADY_SKIPPED",
			message: "Dose is already skipped",
		};
	}

	return { success: true, status: "marked" };
}

// Route skips preserve taken metadata; bulk service skips intentionally clear it.
export async function markDoseSkippedForUser(input: {
	userId: number;
	doseId: string;
}): Promise<"created" | "updated" | "already_skipped" | "invalid"> {
	const doseId = canonicalizeDoseId(input.doseId);
	if (await hasAsNeededAnchorForDoses(input.userId, [doseId])) return "invalid";
	let existingRows = await findDoseTrackingRows(input.userId, doseId);
	if (existingRows.length === 0) {
		const inserted = await db
			.insert(doseTracking)
			.values({ userId: input.userId, doseId, markedBy: null, takenAt: new Date(0), dismissed: true })
			.onConflictDoNothing({ target: [doseTracking.userId, doseTracking.doseId] })
			.returning({ id: doseTracking.id });
		if (inserted.length > 0) return "created";
		existingRows = await findDoseTrackingRows(input.userId, doseId);
	}
	const updated = await db
		.update(doseTracking)
		.set({ dismissed: true })
		.where(
			and(
				eq(doseTracking.userId, input.userId),
				inArray(
					doseTracking.id,
					existingRows.map((row) => row.id)
				),
				eq(doseTracking.dismissed, false)
			)
		)
		.returning({ id: doseTracking.id });
	return updated.length > 0 ? "updated" : "already_skipped";
}

/**
 * Undoes the skip of one dose over all of its rows (canonical first). A skipped row that kept its taken metadata
 * returns to taken, a skipped-only row is deleted. The dose ends with at most one row: an existing taken row wins,
 * otherwise the first restorable skipped row, so undoing never creates a second stock deduction.
 */
async function undoSkippedDoseRows(userId: number, rows: (typeof doseTracking.$inferSelect)[]): Promise<boolean> {
	const skippedRows = rows.filter((row) => row.dismissed);
	if (skippedRows.length === 0) return false;

	const takenRow = rows.find((row) => !row.dismissed);
	const restoredRow = takenRow
		? undefined
		: skippedRows.find((row) => row.markedBy !== null || hasRealTakenTimestamp(row.takenAt));
	if (restoredRow) {
		await db
			.update(doseTracking)
			.set({ dismissed: false })
			.where(and(eq(doseTracking.userId, userId), eq(doseTracking.id, restoredRow.id)));
	}
	await removeDuplicateDoseRows({
		userId,
		keepRowId: (takenRow ?? restoredRow)?.id ?? null,
		removeRowIds: skippedRows.filter((row) => row.id !== restoredRow?.id).map((row) => row.id),
	});
	return true;
}

export async function undoDoseSkippedForUser(input: { userId: number; doseId: string }): Promise<boolean | "invalid"> {
	if (await hasAsNeededAnchorForDoses(input.userId, [input.doseId])) return "invalid";
	return undoSkippedDoseRows(input.userId, await findDoseTrackingRows(input.userId, input.doseId));
}

/**
 * Undoes every skip of the user's scheduled doses and returns how many doses were affected. A dose whose ID forms
 * an as-needed anchor reserves, in any form, is left untouched together with all of its rows, like every other
 * scheduled mutation on it.
 */
export async function clearSkippedDosesForUser(userId: number): Promise<number> {
	const allRows = await db.select().from(doseTracking).where(eq(doseTracking.userId, userId));
	const anchorDoseIds = await getAsNeededAnchorDoseIds(db, userId);

	// Rows of one dose are those that share a canonical ID; the canonical form comes first.
	const rowsByDoseId = new Map<string, (typeof doseTracking.$inferSelect)[]>();
	for (const row of allRows) {
		const canonicalDoseId = canonicalizeDoseId(row.doseId);
		const doseRows = rowsByDoseId.get(canonicalDoseId) ?? [];
		doseRows.push(row);
		rowsByDoseId.set(canonicalDoseId, doseRows);
	}

	let clearedCount = 0;
	for (const [canonicalDoseId, doseRows] of rowsByDoseId) {
		if (getDoseIdLookupForms(canonicalDoseId).some((form) => anchorDoseIds.has(form))) continue;
		doseRows.sort((a, b) => Number(b.doseId === canonicalDoseId) - Number(a.doseId === canonicalDoseId));
		if (await undoSkippedDoseRows(userId, doseRows)) clearedCount++;
	}
	return clearedCount;
}

export async function skipDosesForUser(input: { userId: number; doseIds: string[] }): Promise<SkipDosesResult> {
	if (await hasAsNeededAnchorForDoses(input.userId, input.doseIds)) {
		return { success: false, code: "INVALID_DOSE", message: "Invalid dose ID" };
	}
	let skippedCount = 0;
	let alreadySkippedCount = 0;
	let switchedFromTakenCount = 0;

	for (const doseId of input.doseIds.map(canonicalizeDoseId)) {
		let existingRows = await findDoseTrackingRows(input.userId, doseId);

		if (existingRows.length === 0) {
			try {
				await db.insert(doseTracking).values({
					userId: input.userId,
					doseId,
					markedBy: null,
					takenAt: new Date(0),
					dismissed: true,
				});
				skippedCount++;
				continue;
			} catch (error) {
				if (!isDoseTrackingUniqueConflict(error)) {
					throw error;
				}
				existingRows = await findDoseTrackingRows(input.userId, doseId);
				if (existingRows.length === 0) {
					throw error;
				}
			}
		}

		// Every taken row of the dose becomes skipped; a taken sibling would keep consuming stock otherwise.
		const takenRows = existingRows.filter((row) => !row.dismissed);
		if (takenRows.length === 0) {
			alreadySkippedCount++;
			continue;
		}

		if (takenRows.some((row) => hasRealTakenTimestamp(row.takenAt))) {
			switchedFromTakenCount++;
		}

		await db
			.update(doseTracking)
			.set({
				dismissed: true,
				takenAt: new Date(0),
				takenSource: "manual",
				markedBy: null,
			})
			.where(
				and(
					eq(doseTracking.userId, input.userId),
					inArray(
						doseTracking.id,
						takenRows.map((row) => row.id)
					)
				)
			);
		skippedCount++;
	}

	return {
		success: true,
		skippedCount,
		alreadySkippedCount,
		switchedFromTakenCount,
	};
}

export async function dismissDosesForUser(input: { userId: number; doseIds: string[] }): Promise<DismissDosesResult> {
	if (await hasAsNeededAnchorForDoses(input.userId, input.doseIds)) {
		return { success: false, code: "INVALID_DOSE", message: "Invalid dose ID" };
	}
	let dismissedCount = 0;
	let alreadyTakenCount = 0;

	for (const doseId of input.doseIds.map(canonicalizeDoseId)) {
		let existing = await findDoseTrackingRow(input.userId, doseId);

		if (!existing) {
			try {
				await db.insert(doseTracking).values({
					userId: input.userId,
					doseId,
					markedBy: null,
					takenAt: new Date(0),
					dismissed: true,
				});
				dismissedCount++;
				continue;
			} catch (error) {
				if (!isDoseTrackingUniqueConflict(error)) {
					throw error;
				}
				existing = await findDoseTrackingRow(input.userId, doseId);
				if (!existing) {
					throw error;
				}
			}
		}

		if (existing.dismissed) {
			continue;
		}

		if (hasRealTakenTimestamp(existing.takenAt)) {
			alreadyTakenCount++;
			continue;
		}

		await db
			.update(doseTracking)
			.set({
				dismissed: true,
				takenAt: new Date(0),
				takenSource: "manual",
				markedBy: null,
			})
			.where(eq(doseTracking.id, existing.id));
		dismissedCount++;
	}

	return {
		success: true,
		dismissedCount,
		alreadyTakenCount,
	};
}
