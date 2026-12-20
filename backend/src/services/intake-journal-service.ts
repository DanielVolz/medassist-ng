import { canonicalizeDoseId, type IntakeMood, normalizeIntakeMood } from "@medassist/shared";
import { and, desc, eq, gte, inArray, isNotNull, isNull, lte, or, type SQL, sql } from "drizzle-orm";
import { db, withImmediateWriteTransaction } from "../db/client.js";
import { asNeededIntakeEvents, doseTracking, intakeJournal, medications } from "../db/schema.js";
import {
	collapseToEffectiveDoseRows,
	getDoseIdLookupForms,
	type ParsedDoseId,
	parseDoseId,
	pickEffectiveDoseRow,
} from "../utils/dose-id.js";
import { normalizeMedicationIntakes, parseLocalDateTime } from "../utils/scheduler-utils.js";
import type { DoseTrackingSource } from "./dose-tracking-service.js";

type MedicationTimingRow = {
	id: number;
	name: string | null;
	genericName: string | null;
	intakesJson: string;
	usageJson: string;
	everyJson: string;
	startJson: string;
	intakeRemindersEnabled: boolean;
};

export type ResolvedTrackedDoseEvent = {
	/** The row that decides the dose's state; a taken row wins over a skipped legacy or canonical sibling. */
	doseTrackingId: number;
	/** Every row of the dose with the effective row first; journal reads and deletes span all of them. */
	matchingDoseTrackingIds: number[];
	userId: number;
	doseId: string;
	medicationId: number;
	medicationName: string;
	eventType: "scheduled" | "as_needed";
	eventId: string | null;
	scheduledFor: Date | null;
	occurredAt: Date | null;
	status: "taken" | "skipped" | "active" | "reversed";
	takenAt: Date;
	markedBy: string | null;
	takenSource: DoseTrackingSource | "owner_as_needed";
	dismissed: boolean;
	personSuffix: string | null;
};

export class IntakeJournalMutationError extends Error {
	readonly code = "EVENT_REVERSED";

	constructor() {
		super("Reversed as-needed intake journals are read-only");
		this.name = "IntakeJournalMutationError";
	}
}

export type IntakeJournalEntry = typeof intakeJournal.$inferSelect;

export type IntakeJournalHistoryEntry = {
	id: number;
	doseTrackingId: number;
	doseId: string;
	medicationId: number;
	medicationName: string;
	eventType: "scheduled" | "as_needed";
	eventId: string | null;
	scheduledFor: Date | null;
	occurredAt: Date | null;
	status: "taken" | "skipped" | "active" | "reversed";
	takenAt: Date;
	markedBy: string | null;
	takenSource: DoseTrackingSource | "owner_as_needed";
	dismissed: boolean;
	mood: IntakeMood | null;
	note: string;
	createdAt: Date;
	updatedAt: Date;
};

export function isTrackedDoseIdFormat(doseId: string): boolean {
	return (
		parseDoseId(doseId) !== null ||
		/^as-needed:[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(doseId)
	);
}

function getMedicationDisplayName(medication: Pick<MedicationTimingRow, "id" | "name" | "genericName">): string {
	const commercialName = medication.name?.trim() ?? "";
	if (commercialName.length > 0) {
		return commercialName;
	}

	const genericName = medication.genericName?.trim() ?? "";
	if (genericName.length > 0) {
		return genericName;
	}

	return `Medication #${medication.id}`;
}

function resolveScheduledFor(parsedDose: ParsedDoseId, medication: MedicationTimingRow): Date {
	const intakes = normalizeMedicationIntakes(medication);
	const intake = intakes[parsedDose.intakeIndex];
	if (!intake) {
		return new Date(parsedDose.timestampMs);
	}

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
	);
}

export async function resolveTrackedDoseEventForUser(
	input: {
		userId: number;
		doseId: string;
	},
	database = db
): Promise<ResolvedTrackedDoseEvent | null> {
	const [asNeededEvent] = await database
		.select({
			doseTrackingId: doseTracking.id,
			userId: doseTracking.userId,
			doseId: doseTracking.doseId,
			eventId: asNeededIntakeEvents.eventId,
			occurredAt: asNeededIntakeEvents.occurredAt,
			status: asNeededIntakeEvents.status,
			medicationId: medications.id,
			medicationName: medications.name,
			medicationGenericName: medications.genericName,
		})
		.from(asNeededIntakeEvents)
		.innerJoin(
			doseTracking,
			and(
				eq(doseTracking.id, asNeededIntakeEvents.doseTrackingId),
				eq(doseTracking.userId, asNeededIntakeEvents.userId)
			)
		)
		.innerJoin(
			medications,
			and(eq(medications.id, asNeededIntakeEvents.medicationId), eq(medications.userId, asNeededIntakeEvents.userId))
		)
		.where(
			and(
				eq(asNeededIntakeEvents.userId, input.userId),
				eq(doseTracking.userId, input.userId),
				eq(doseTracking.doseId, input.doseId)
			)
		)
		.limit(1);

	if (asNeededEvent) {
		return {
			doseTrackingId: asNeededEvent.doseTrackingId,
			matchingDoseTrackingIds: [asNeededEvent.doseTrackingId],
			userId: asNeededEvent.userId,
			doseId: asNeededEvent.doseId,
			medicationId: asNeededEvent.medicationId,
			medicationName: getMedicationDisplayName({
				id: asNeededEvent.medicationId,
				name: asNeededEvent.medicationName,
				genericName: asNeededEvent.medicationGenericName,
			}),
			eventType: "as_needed",
			eventId: asNeededEvent.eventId,
			scheduledFor: null,
			occurredAt: asNeededEvent.occurredAt,
			status: asNeededEvent.status === "reversed" ? "reversed" : "active",
			takenAt: asNeededEvent.occurredAt,
			markedBy: null,
			takenSource: "owner_as_needed",
			dismissed: false,
			personSuffix: null,
		};
	}

	const parsedDose = parseDoseId(input.doseId);
	if (!parsedDose) {
		return null;
	}

	// A legacy and a canonical row can exist for one dose; the effective one decides its state.
	const lookupForms = getDoseIdLookupForms(input.doseId);
	const matchingEvents = await database
		.select({
			doseTrackingId: doseTracking.id,
			userId: doseTracking.userId,
			doseId: doseTracking.doseId,
			takenAt: doseTracking.takenAt,
			markedBy: doseTracking.markedBy,
			takenSource: doseTracking.takenSource,
			dismissed: doseTracking.dismissed,
			medicationId: medications.id,
			medicationName: medications.name,
			medicationGenericName: medications.genericName,
			intakesJson: medications.intakesJson,
			usageJson: medications.usageJson,
			everyJson: medications.everyJson,
			startJson: medications.startJson,
			intakeRemindersEnabled: medications.intakeRemindersEnabled,
		})
		.from(doseTracking)
		.leftJoin(
			asNeededIntakeEvents,
			and(eq(asNeededIntakeEvents.doseTrackingId, doseTracking.id), eq(asNeededIntakeEvents.userId, input.userId))
		)
		.innerJoin(medications, and(eq(medications.id, parsedDose.medicationId), eq(medications.userId, input.userId)))
		.where(
			and(
				eq(doseTracking.userId, input.userId),
				inArray(doseTracking.doseId, lookupForms),
				isNull(asNeededIntakeEvents.id)
			)
		);
	const event = pickEffectiveDoseRow(matchingEvents);
	if (!event) {
		return null;
	}

	const scheduledFor = resolveScheduledFor(parsedDose, {
		id: event.medicationId,
		name: event.medicationName,
		genericName: event.medicationGenericName,
		intakesJson: event.intakesJson,
		usageJson: event.usageJson,
		everyJson: event.everyJson,
		startJson: event.startJson,
		intakeRemindersEnabled: event.intakeRemindersEnabled ?? false,
	});

	return {
		doseTrackingId: event.doseTrackingId,
		matchingDoseTrackingIds: [
			event.doseTrackingId,
			...matchingEvents.map((row) => row.doseTrackingId).filter((id) => id !== event.doseTrackingId),
		],
		userId: event.userId,
		doseId: event.doseId,
		medicationId: event.medicationId,
		medicationName: getMedicationDisplayName({
			id: event.medicationId,
			name: event.medicationName,
			genericName: event.medicationGenericName,
		}),
		eventType: "scheduled",
		eventId: null,
		scheduledFor,
		occurredAt: null,
		status: event.dismissed ? "skipped" : "taken",
		takenAt: event.takenAt,
		markedBy: event.markedBy,
		takenSource: event.takenSource as DoseTrackingSource,
		dismissed: event.dismissed ?? false,
		personSuffix: parsedDose.personSuffix,
	};
}

export async function getIntakeJournalForDoseEvent(input: {
	userId: number;
	doseId: string;
}): Promise<IntakeJournalEntry | null> {
	const event = await resolveTrackedDoseEventForUser(input);
	if (!event) {
		return null;
	}

	return findIntakeJournalEntry(db, event);
}

/** The effective row's entry, or the entry of the sibling row that holds the note when the effective row has none. */
async function findIntakeJournalEntry(
	database: typeof db,
	event: Pick<ResolvedTrackedDoseEvent, "userId" | "matchingDoseTrackingIds">
): Promise<IntakeJournalEntry | null> {
	const entries = await database
		.select()
		.from(intakeJournal)
		.where(
			and(eq(intakeJournal.userId, event.userId), inArray(intakeJournal.doseTrackingId, event.matchingDoseTrackingIds))
		);
	for (const doseTrackingId of event.matchingDoseTrackingIds) {
		const entry = entries.find((candidate) => candidate.doseTrackingId === doseTrackingId);
		if (entry) return entry;
	}
	return null;
}

export async function upsertIntakeJournalForDoseEvent(input: {
	userId: number;
	doseId: string;
	note: string;
	mood?: IntakeMood | null;
}): Promise<IntakeJournalEntry | null> {
	const normalizedNote = input.note.trim();
	const normalizedMood = input.mood ?? null;
	return withImmediateWriteTransaction(async (transactionDb) => {
		const event = await resolveTrackedDoseEventForUser({ userId: input.userId, doseId: input.doseId }, transactionDb);
		if (!event) return null;
		if (event.eventType === "as_needed" && event.status === "reversed") {
			throw new IntakeJournalMutationError();
		}

		if (normalizedNote.length === 0 && normalizedMood === null) {
			await deleteIntakeJournalEntries(transactionDb, event);
			return null;
		}

		// The entry may sit on a sibling row of the dose; move it so the dose keeps one entry instead of two.
		const existingEntry = await findIntakeJournalEntry(transactionDb, event);
		if (existingEntry && existingEntry.doseTrackingId !== event.doseTrackingId) {
			await transactionDb
				.update(intakeJournal)
				.set({ doseTrackingId: event.doseTrackingId })
				.where(and(eq(intakeJournal.id, existingEntry.id), eq(intakeJournal.userId, input.userId)));
		}

		const journalTimestamp = event.occurredAt ?? event.scheduledFor;
		if (!journalTimestamp) throw new Error("Resolved journal event has no authoritative timestamp");
		const now = new Date();
		await transactionDb
			.insert(intakeJournal)
			.values({
				userId: input.userId,
				doseTrackingId: event.doseTrackingId,
				medicationId: event.medicationId,
				scheduledFor: journalTimestamp,
				mood: normalizedMood ?? "",
				note: normalizedNote,
				createdAt: now,
				updatedAt: now,
			})
			.onConflictDoUpdate({
				target: intakeJournal.doseTrackingId,
				set: {
					userId: input.userId,
					medicationId: event.medicationId,
					mood: normalizedMood ?? "",
					note: normalizedNote,
					updatedAt: now,
				},
			});

		return findIntakeJournalEntry(transactionDb, event);
	});
}

/** Removes the entries of every row of the dose; the read falls back to a sibling's entry, so none may survive. */
async function deleteIntakeJournalEntries(
	database: typeof db,
	event: Pick<ResolvedTrackedDoseEvent, "userId" | "matchingDoseTrackingIds">
): Promise<void> {
	await database
		.delete(intakeJournal)
		.where(
			and(eq(intakeJournal.userId, event.userId), inArray(intakeJournal.doseTrackingId, event.matchingDoseTrackingIds))
		);
}

export async function deleteIntakeJournalForDoseEvent(input: { userId: number; doseId: string }): Promise<boolean> {
	return withImmediateWriteTransaction(async (transactionDb) => {
		const event = await resolveTrackedDoseEventForUser(input, transactionDb);
		if (!event) return false;
		if (event.eventType === "as_needed" && event.status === "reversed") {
			throw new IntakeJournalMutationError();
		}

		await deleteIntakeJournalEntries(transactionDb, event);
		return true;
	});
}

type HistoryRowOrderKeys = {
	id: number;
	scheduledFor: Date;
	eventOccurredAt: Date | null;
	updatedAt: Date;
};

function isAsNeededHistoryRow(row: { eventId: string | null; eventOccurredAt: Date | null }): boolean {
	return row.eventId !== null && row.eventOccurredAt !== null;
}

/** The history order of the SQL query (occurrence, then update time, newest first) with the entry ID as tiebreak. */
function compareHistoryRows(a: HistoryRowOrderKeys, b: HistoryRowOrderKeys): number {
	const occurredAtDifference =
		(b.eventOccurredAt ?? b.scheduledFor).getTime() - (a.eventOccurredAt ?? a.scheduledFor).getTime();
	if (occurredAtDifference !== 0) return occurredAtDifference;
	const updatedAtDifference = b.updatedAt.getTime() - a.updatedAt.getTime();
	if (updatedAtDifference !== 0) return updatedAtDifference;
	return b.id - a.id;
}

const DOSE_LOOKUP_CHUNK_SIZE = 500;

/**
 * The effective row of each scheduled dose in `doseIds`, keyed by canonical dose ID. Only the rows stored under a
 * listed dose's canonical or legacy ID are read, so the work follows the requested history and not the account's
 * whole dose log. As-needed anchors are excluded: a companion event marks the row as no scheduled dose, even
 * when its ID looks like one.
 */
async function loadEffectiveDoseRows(
	userId: number,
	doseIds: string[]
): Promise<Map<string, typeof doseTracking.$inferSelect>> {
	const lookupForms = [...new Set(doseIds.flatMap(getDoseIdLookupForms))];
	const doseRows: Array<typeof doseTracking.$inferSelect> = [];
	for (let index = 0; index < lookupForms.length; index += DOSE_LOOKUP_CHUNK_SIZE) {
		const chunkRows = await db
			.select({ doseRow: doseTracking })
			.from(doseTracking)
			.leftJoin(
				asNeededIntakeEvents,
				and(eq(asNeededIntakeEvents.doseTrackingId, doseTracking.id), eq(asNeededIntakeEvents.userId, userId))
			)
			.where(
				and(
					eq(doseTracking.userId, userId),
					inArray(doseTracking.doseId, lookupForms.slice(index, index + DOSE_LOOKUP_CHUNK_SIZE)),
					isNull(asNeededIntakeEvents.id)
				)
			);
		doseRows.push(...chunkRows.map((row) => row.doseRow));
	}
	return new Map(collapseToEffectiveDoseRows(doseRows).map((row) => [canonicalizeDoseId(row.doseId), row]));
}

type HistoryRow = Awaited<ReturnType<typeof selectHistoryRows>>[number];

/** The scheduled-dose history query in history order; `extraFilters` and `rowLimit` narrow the read. */
async function selectHistoryRows(
	userId: number,
	filters: SQL[],
	options: { rowLimit?: number; extraFilters?: SQL[] } = {}
) {
	const query = db
		.select({
			id: intakeJournal.id,
			doseTrackingId: intakeJournal.doseTrackingId,
			doseId: doseTracking.doseId,
			medicationId: intakeJournal.medicationId,
			medicationName: medications.name,
			medicationGenericName: medications.genericName,
			scheduledFor: intakeJournal.scheduledFor,
			takenAt: doseTracking.takenAt,
			markedBy: doseTracking.markedBy,
			takenSource: doseTracking.takenSource,
			dismissed: doseTracking.dismissed,
			mood: intakeJournal.mood,
			note: intakeJournal.note,
			createdAt: intakeJournal.createdAt,
			updatedAt: intakeJournal.updatedAt,
			eventId: asNeededIntakeEvents.eventId,
			eventOccurredAt: asNeededIntakeEvents.occurredAt,
			eventStatus: asNeededIntakeEvents.status,
		})
		.from(intakeJournal)
		.innerJoin(doseTracking, eq(doseTracking.id, intakeJournal.doseTrackingId))
		.leftJoin(
			asNeededIntakeEvents,
			and(
				eq(asNeededIntakeEvents.doseTrackingId, doseTracking.id),
				eq(asNeededIntakeEvents.userId, userId),
				eq(asNeededIntakeEvents.medicationId, intakeJournal.medicationId)
			)
		)
		.innerJoin(medications, eq(medications.id, intakeJournal.medicationId))
		.where(
			and(...filters, ...(options.extraFilters ?? []), eq(doseTracking.userId, userId), eq(medications.userId, userId))
		)
		.orderBy(
			desc(sql`coalesce(${asNeededIntakeEvents.occurredAt}, ${intakeJournal.scheduledFor})`),
			desc(intakeJournal.updatedAt),
			desc(intakeJournal.id)
		);
	return options.rowLimit === undefined ? query : query.limit(options.rowLimit);
}

/**
 * The other entries of the scheduled doses in `windowRows`: a dose stored under a legacy and a canonical ID can
 * have one entry inside the window and its sibling outside, and the dose must be read whole to be listed once.
 */
async function selectSiblingHistoryRows(
	userId: number,
	filters: SQL[],
	windowRows: HistoryRow[]
): Promise<HistoryRow[]> {
	const knownIds = new Set(windowRows.map((row) => row.id));
	const lookupForms = [
		...new Set(
			windowRows.filter((row) => !isAsNeededHistoryRow(row)).flatMap((row) => getDoseIdLookupForms(row.doseId))
		),
	];
	const siblingRows: HistoryRow[] = [];
	for (let index = 0; index < lookupForms.length; index += DOSE_LOOKUP_CHUNK_SIZE) {
		const chunkRows = await selectHistoryRows(userId, filters, {
			extraFilters: [
				inArray(doseTracking.doseId, lookupForms.slice(index, index + DOSE_LOOKUP_CHUNK_SIZE)),
				isNull(asNeededIntakeEvents.id),
			],
		});
		siblingRows.push(...chunkRows.filter((row) => !knownIds.has(row.id)));
	}
	return siblingRows;
}

/** One entry per logical dose, in history order. As-needed entries and doses without siblings pass through. */
async function collapseHistoryRows(userId: number, rows: HistoryRow[]): Promise<HistoryRow[]> {
	const effectiveDoseRowByCanonicalDoseId = await loadEffectiveDoseRows(
		userId,
		rows.filter((row) => !isAsNeededHistoryRow(row)).map((row) => row.doseId)
	);
	const rowsByDose = new Map<string, HistoryRow[]>();
	for (const row of rows) {
		const doseKey = isAsNeededHistoryRow(row) ? `as-needed-journal:${row.id}` : canonicalizeDoseId(row.doseId);
		rowsByDose.set(doseKey, [...(rowsByDose.get(doseKey) ?? []), row]);
	}
	const doseRows: HistoryRow[] = [];
	for (const [doseKey, siblings] of rowsByDose) {
		const effectiveDoseRow = effectiveDoseRowByCanonicalDoseId.get(doseKey);
		if (!effectiveDoseRow) {
			doseRows.push(siblings[0]);
			continue;
		}
		// Same policy as the schedule migration: the effective row's entry, else the most recently updated one.
		const entryRow =
			siblings.find((row) => row.doseTrackingId === effectiveDoseRow.id) ??
			siblings.reduce((newest, row) =>
				row.updatedAt.getTime() > newest.updatedAt.getTime() ||
				(row.updatedAt.getTime() === newest.updatedAt.getTime() && row.id > newest.id)
					? row
					: newest
			);
		doseRows.push({
			...entryRow,
			doseTrackingId: effectiveDoseRow.id,
			doseId: effectiveDoseRow.doseId,
			takenAt: effectiveDoseRow.takenAt,
			markedBy: effectiveDoseRow.markedBy,
			takenSource: effectiveDoseRow.takenSource,
			dismissed: effectiveDoseRow.dismissed,
		});
	}

	doseRows.sort(compareHistoryRows);
	return doseRows;
}

export async function listIntakeJournalEntriesForUser(input: {
	userId: number;
	medicationId?: number;
	from?: Date;
	to?: Date;
	limit?: number;
}): Promise<IntakeJournalHistoryEntry[]> {
	const filters: SQL[] = [eq(intakeJournal.userId, input.userId)];

	if (typeof input.medicationId === "number") {
		filters.push(eq(intakeJournal.medicationId, input.medicationId));
	}

	if (input.from) {
		filters.push(
			or(
				and(isNotNull(asNeededIntakeEvents.id), gte(asNeededIntakeEvents.occurredAt, input.from)),
				and(isNull(asNeededIntakeEvents.id), gte(intakeJournal.scheduledFor, input.from))
			)!
		);
	}

	if (input.to) {
		filters.push(
			or(
				and(isNotNull(asNeededIntakeEvents.id), lte(asNeededIntakeEvents.occurredAt, input.to)),
				and(isNull(asNeededIntakeEvents.id), lte(intakeJournal.scheduledFor, input.to))
			)!
		);
	}

	const limit = input.limit ?? 100;

	// The read stays bounded: a window of rows is read in history order and completed with the siblings of its
	// doses. Entries outside the window sort after its last row, so they only matter when a completed dose is
	// represented by an entry that sorts below that row. Then the window grows until the limit is safe.
	let windowSize = limit * 2;
	let doseRows: HistoryRow[];
	for (;;) {
		const windowRows = await selectHistoryRows(input.userId, filters, { rowLimit: windowSize });
		const isWholeHistory = windowRows.length < windowSize;
		const siblingRows = isWholeHistory ? [] : await selectSiblingHistoryRows(input.userId, filters, windowRows);
		doseRows = await collapseHistoryRows(input.userId, [...windowRows, ...siblingRows]);
		const lastWindowRow = windowRows.at(-1);
		const limitRow = doseRows[limit - 1];
		if (isWholeHistory || !lastWindowRow || (limitRow && compareHistoryRows(limitRow, lastWindowRow) <= 0)) break;
		windowSize *= 2;
	}

	return doseRows.slice(0, limit).map((row) => {
		const isAsNeeded = isAsNeededHistoryRow(row);
		let status: IntakeJournalHistoryEntry["status"];
		let takenAt: Date;
		let takenSource: IntakeJournalHistoryEntry["takenSource"];
		if (isAsNeeded) {
			status = row.eventStatus === "reversed" ? "reversed" : "active";
			takenAt = row.eventOccurredAt ?? row.takenAt;
			takenSource = "owner_as_needed";
		} else {
			status = row.dismissed ? "skipped" : "taken";
			takenAt = row.takenAt;
			takenSource = row.takenSource as DoseTrackingSource;
		}
		return {
			id: row.id,
			doseTrackingId: row.doseTrackingId,
			doseId: row.doseId,
			medicationId: row.medicationId,
			medicationName: getMedicationDisplayName({
				id: row.medicationId,
				name: row.medicationName,
				genericName: row.medicationGenericName,
			}),
			eventType: isAsNeeded ? "as_needed" : "scheduled",
			eventId: isAsNeeded ? row.eventId : null,
			scheduledFor: isAsNeeded ? null : row.scheduledFor,
			occurredAt: isAsNeeded ? row.eventOccurredAt : null,
			status,
			takenAt,
			markedBy: isAsNeeded ? null : row.markedBy,
			takenSource,
			dismissed: isAsNeeded ? false : (row.dismissed ?? false),
			mood: normalizeIntakeMood(row.mood),
			note: row.note,
			createdAt: row.createdAt,
			updatedAt: row.updatedAt,
		};
	});
}
