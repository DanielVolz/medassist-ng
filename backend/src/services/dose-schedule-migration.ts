import { canonicalizeDoseDayKey, doseDayKeyToLocalDayStartMs, getDoseDayKeyMs } from "@medassist/shared";
import { and, eq, like } from "drizzle-orm";
import type { FastifyBaseLogger } from "fastify";
import type { db } from "../db/client.js";
import { doseTracking } from "../db/schema.js";
import { getDoseIdLookupForms, pickEffectiveDoseRow } from "../utils/dose-id.js";
import {
	forEachScheduledOccurrenceInRange,
	getScheduleMatchWindowMs,
	type Intake,
	parseLocalDateTime,
} from "../utils/scheduler-utils.js";
import { filterScheduledDoseRows } from "./as-needed-intakes-service.js";
import { findDoseTrackingRows, hasAsNeededAnchorForDoses, removeDuplicateDoseRows } from "./dose-tracking-service.js";

type Database = typeof db;

type DoseMigration = {
	dose: typeof doseTracking.$inferSelect;
	newDoseId: string;
	/** Other rows of the same dose that move to the same target; removed only once the move is confirmed safe. */
	duplicateRows: Array<typeof doseTracking.$inferSelect>;
};

/**
 * Several rows of one dose (for example a legacy and a canonical row of the same day) can move to the same
 * target ID. Keeps one migration per target, chosen by the effective-row rule used everywhere else: a taken row
 * beats a skipped one, then the canonical-ID row beats a legacy sibling, then the oldest row. The other rows of
 * the target are listed on the winner so the caller can decide the whole group at once.
 */
function groupDoseMigrations(migrations: Array<Omit<DoseMigration, "duplicateRows">>): DoseMigration[] {
	const migrationsByTarget = new Map<string, Array<Omit<DoseMigration, "duplicateRows">>>();
	for (const migration of migrations) {
		const targetMigrations = migrationsByTarget.get(migration.newDoseId) ?? [];
		targetMigrations.push(migration);
		migrationsByTarget.set(migration.newDoseId, targetMigrations);
	}
	return [...migrationsByTarget.values()].flatMap((targetMigrations) => {
		const candidates = [...targetMigrations]
			.sort((a, b) => a.dose.id - b.dose.id)
			.map((migration) => ({ doseId: migration.dose.doseId, dismissed: migration.dose.dismissed, migration }));
		const winner = pickEffectiveDoseRow(candidates)?.migration;
		if (!winner) return [];
		return [
			{
				...winner,
				duplicateRows: targetMigrations
					.filter((migration) => migration.dose.id !== winner.dose.id)
					.map((migration) => migration.dose),
			},
		];
	});
}

/**
 * Moves the dose tracking rows of a medication to their new dose IDs after an intake schedule change, and removes
 * rows dated before the earliest new start date.
 */
export async function migrateDoseIdsForScheduleChange(input: {
	database: Database;
	userId: number;
	medicationId: number;
	oldIntakes: Intake[];
	newIntakes: Intake[];
	log: Pick<FastifyBaseLogger, "warn">;
}): Promise<void> {
	const { database, userId, medicationId, oldIntakes, newIntakes, log } = input;

	// A zero schedule is a snapshot boundary: keep historical dose IDs untouched instead of
	// reinterpreting or deleting them against a schedule that did not exist when they were recorded.
	if (oldIntakes.length === 0 || newIntakes.length === 0) return;

	// Get all dose tracking entries for this medication
	const doseRows = await database
		.select()
		.from(doseTracking)
		.where(and(eq(doseTracking.userId, userId), like(doseTracking.doseId, `${medicationId}-%`)));
	const allDoses = await filterScheduledDoseRows(database, userId, doseRows);
	if (allDoses.length === 0) return;

	// Rows whose move was skipped because the target is reserved; they must survive the cleanup below
	const unmovedRowIds = new Set<number>();
	// Build migration map: for each intake index, map old dateOnlyMs → new dateOnlyMs
	const now = new Date();
	const migrationEnd = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59, 59, 999);

	for (let idx = 0; idx < Math.max(oldIntakes.length, newIntakes.length); idx++) {
		const oldIntake = oldIntakes[idx];
		const newIntake = newIntakes[idx];

		// Skip if this intake index doesn't exist in both old and new
		if (!oldIntake || !newIntake) continue;

		const oldStart = parseLocalDateTime(oldIntake.start);
		const newStart = parseLocalDateTime(newIntake.start);
		// Check if start date or schedule changed (time-of-day changes don't matter for dateOnlyMs)
		const oldStartDateOnly = new Date(oldStart.getFullYear(), oldStart.getMonth(), oldStart.getDate()).getTime();
		const newStartDateOnly = new Date(newStart.getFullYear(), newStart.getMonth(), newStart.getDate()).getTime();

		const scheduleUnchanged =
			oldStartDateOnly === newStartDateOnly &&
			oldIntake.every === newIntake.every &&
			oldIntake.scheduleMode === newIntake.scheduleMode &&
			(oldIntake.weekdays ?? []).join(",") === (newIntake.weekdays ?? []).join(",");

		if (scheduleUnchanged) {
			continue; // No schedule change that affects dose IDs
		}

		// Build set of new valid day keys for this intake
		const newDates = new Set<number>();
		forEachScheduledOccurrenceInRange(newIntake, newStart.getTime(), migrationEnd.getTime(), (occurrenceMs) => {
			newDates.add(getDoseDayKeyMs(new Date(occurrenceMs)));
		});

		// Build map of old day keys to the nearest new day key
		const oldToNewMap = new Map<number, number>();
		const scheduleMatchWindowMs = getScheduleMatchWindowMs(newIntake);
		forEachScheduledOccurrenceInRange(oldIntake, oldStart.getTime(), migrationEnd.getTime(), (occurrenceMs) => {
			const oldDateMs = getDoseDayKeyMs(new Date(occurrenceMs));
			let bestMatch: number | null = null;
			let bestDistance = Infinity;
			for (const newDateMs of newDates) {
				const distance = Math.abs(newDateMs - oldDateMs);
				if (distance < bestDistance && distance <= scheduleMatchWindowMs) {
					bestDistance = distance;
					bestMatch = newDateMs;
				}
			}
			if (bestMatch !== null && bestMatch !== oldDateMs) {
				oldToNewMap.set(oldDateMs, bestMatch);
				newDates.delete(bestMatch);
			}
		});

		// Apply migrations to dose tracking entries
		if (oldToNewMap.size > 0) {
			const prefix = `${medicationId}-${idx}-`;
			const dosesToMigrate = allDoses.filter((d) => d.doseId.startsWith(prefix));

			const migrations = dosesToMigrate.flatMap((dose) => {
				const parts = dose.doseId.split("-");
				if (parts.length < 3) return [];
				const newTimestamp = oldToNewMap.get(canonicalizeDoseDayKey(parseInt(parts[2], 10)));
				if (newTimestamp === undefined) return [];
				// Replace the timestamp in the dose ID, keeping any person suffix
				const newDoseId = `${medicationId}-${idx}-${newTimestamp}${parts.length > 3 ? `-${parts.slice(3).join("-")}` : ""}`;
				return [{ dose, newDoseId }];
			});
			const toApply = groupDoseMigrations(migrations);

			// A row may only move once the row sitting at its target has moved on (shifted schedules
			// produce chains), otherwise the unique (user, dose ID) index rejects the rename.
			const pendingByDoseId = new Map(toApply.map((migration) => [migration.dose.doseId, migration]));
			const applyMigration = async ({ dose, newDoseId, duplicateRows }: DoseMigration): Promise<void> => {
				pendingByDoseId.delete(dose.doseId);
				for (const targetForm of getDoseIdLookupForms(newDoseId)) {
					const blockingMigration = pendingByDoseId.get(targetForm);
					if (blockingMigration) await applyMigration(blockingMigration);
				}

				// An as-needed anchor reserves its ID forms for an unrelated event, and a row that could not move
				// still sits at its old ID. Merging with either would delete one dose or attach its journal to
				// the wrong event, so leave the whole group (the row and its duplicates) where it is and keep
				// every row. Nothing is deleted before this decision.
				const collidingRows = await findDoseTrackingRows(userId, newDoseId, database);
				const blockedByUnmovedRow = collidingRows.some((row) => unmovedRowIds.has(row.id));
				if (blockedByUnmovedRow || (await hasAsNeededAnchorForDoses(userId, [newDoseId], database))) {
					unmovedRowIds.add(dose.id);
					for (const duplicateRow of duplicateRows) unmovedRowIds.add(duplicateRow.id);
					log.warn(
						{ userId, medicationId, intakeIndex: idx, doseTrackingId: dose.id },
						"[Medications] Skipped dose ID migration: target day is reserved by an as-needed intake or an unmoved dose; both rows kept"
					);
					return;
				}

				// Rows may already exist for the target dose (for example a legacy and a canonical row for the same
				// day); the unique (user, dose ID) index allows one per ID and stock counts a dose once. Decide the
				// winner among all participants first and remove every other row in one call, so the winner keeps its
				// journal note or takes over the newest one of the removed rows. The migrating row beats only a
				// target that is merely skipped; otherwise the effective target row stays.
				const effectiveTargetRow = pickEffectiveDoseRow(collidingRows);
				const winnerRow =
					effectiveTargetRow && (dose.dismissed || !effectiveTargetRow.dismissed) ? effectiveTargetRow : dose;
				await removeDuplicateDoseRows(
					{
						userId,
						keepRowId: winnerRow.id,
						removeRowIds: [dose, ...duplicateRows, ...collidingRows]
							.filter((row) => row.id !== winnerRow.id)
							.map((row) => row.id),
					},
					database
				);
				if (winnerRow !== dose) return;
				await database.update(doseTracking).set({ doseId: newDoseId }).where(eq(doseTracking.id, dose.id));
			};
			for (const migration of toApply) {
				if (pendingByDoseId.has(migration.dose.doseId)) await applyMigration(migration);
			}
		}
	}

	// Also clean up dose tracking entries before the earliest new start date. Unparseable starts are ignored; when
	// none is valid the boundary is unknown and the cleanup is skipped instead of deleting history.
	const validStartDates = newIntakes
		.map((intake) => {
			const d = parseLocalDateTime(intake.start);
			// Use local midnight to compare with the day each dose ID refers to
			return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
		})
		.filter((startDate) => !Number.isNaN(startDate));
	const earliestStartDate = Math.min(...validStartDates);
	if (validStartDates.length > 0) {
		// Re-fetch after possible migrations
		const updatedDoseRows = await database
			.select()
			.from(doseTracking)
			.where(and(eq(doseTracking.userId, userId), like(doseTracking.doseId, `${medicationId}-%`)));
		const updatedDoses = await filterScheduledDoseRows(database, userId, updatedDoseRows);

		const dosesToDelete = updatedDoses.filter((dose) => {
			if (unmovedRowIds.has(dose.id)) return false;
			const parts = dose.doseId.split("-");
			if (parts.length >= 3) {
				const timestamp = doseDayKeyToLocalDayStartMs(parseInt(parts[2], 10));
				return !Number.isNaN(timestamp) && timestamp < earliestStartDate;
			}
			return false;
		});

		for (const dose of dosesToDelete) {
			await database.delete(doseTracking).where(eq(doseTracking.id, dose.id));
		}
	}
}
