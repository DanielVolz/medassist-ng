import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { canonicalizeDoseId, getDoseDayKeyMs } from "@medassist/shared";
import { and, eq, inArray } from "drizzle-orm";
import { db } from "../db/client.js";
import { getDataDir } from "../db/path-utils.js";
import { doseTracking, medications, users } from "../db/schema.js";
import {
	getDateLocale,
	getFooterHtml,
	getFooterPlain,
	getTranslations,
	type Language,
	t,
} from "../i18n/translations.js";

import { env } from "../plugins/env.js";
import { getAllUserSettings, type UserSettings } from "../routes/settings.js";
import { buildDoseId, getDoseIdLookupForms } from "../utils/dose-id.js";
import { parseIntEnv } from "../utils/env-parsing.js";
import { escapeHtml } from "../utils/html.js";
import type { ServiceLogger } from "../utils/logger.js";
// Import shared utilities
import {
	cleanOldIntakeReminders,
	createDefaultIntakeReminderState,
	getEffectiveTimezone,
	getTodaysIntakes,
	getUpcomingIntakes,
	type IntakeReminderState,
	normalizeIntakeUsageForStock,
	normalizeMedicationSchedule,
	parseIntakeReminderState,
	type UpcomingIntake,
} from "../utils/scheduler-utils.js";
import {
	filterScheduledDoseRows,
	getActiveAsNeededStockEffectsMilli,
	getAsNeededAnchorDoseIds,
} from "./as-needed-intakes-service.js";
import { computeMedicationCurrentStock } from "./current-stock.js";
import {
	createNotificationActionContext,
	storeNotificationActionGroupNtfyMessageId,
} from "./notification-actions-service.js";
import { getNotificationActionLabels, supportsDoseActionLinks } from "./notifications/action-renderer.js";
import { getSmtpConfig, sendEmailNotification, sendPushNotification } from "./notifications/delivery.js";
import { updateReminderSentTime, updateUserReminderSentTime } from "./notifications/state.js";

const REMINDER_MINUTES_BEFORE = parseIntEnv(process.env.REMINDER_MINUTES_BEFORE, {
	defaultValue: 15,
	min: 0,
	max: 1440,
});
const CHECK_INTERVAL_MS = 60 * 1000; // Check every 1 minute

const intakeReminderStateFile = resolve(getDataDir(), "intake-reminder-state.json");

function loadIntakeReminderState(logger: ServiceLogger): IntakeReminderState {
	try {
		if (existsSync(intakeReminderStateFile)) {
			return parseIntakeReminderState(readFileSync(intakeReminderStateFile, "utf-8"));
		}
	} catch (error: unknown) {
		const errorMessage = error instanceof Error ? error.message : String(error);
		logger.error(`[IntakeReminder] Failed to load reminder state file=${intakeReminderStateFile}: ${errorMessage}`);
	}
	return createDefaultIntakeReminderState();
}

function saveIntakeReminderState(state: IntakeReminderState): void {
	writeFileSync(intakeReminderStateFile, JSON.stringify(state, null, 2));
}

function buildDoseIdForIntake(intake: UpcomingIntake & { medicationId: number; blisterIndex: number }): string {
	return buildDoseId(intake.medicationId, intake.blisterIndex, getDoseDayKeyMs(intake.intakeTime), intake.takenBy);
}

function getIntakeReminderStateKey(
	userId: number,
	intake: UpcomingIntake & { medicationId: number; blisterIndex: number }
): string {
	return `user_${userId}:dose:${buildDoseIdForIntake(intake)}:${intake.intakeTime.getTime()}`;
}

/**
 * Finds a persisted reminder entry under its current key or under the keys earlier versions wrote, so an
 * upgrade does not repeat reminders that were already sent: the local-midnight dose ID of the server's time
 * zone, and the medication-name format before dose IDs were part of the key.
 */
function findIntakeReminderEntry(
	state: IntakeReminderState,
	userId: number,
	intake: UpcomingIntake & { medicationId: number; blisterIndex: number }
): IntakeReminderState["reminders"][string] | undefined {
	const intakeTimeMs = intake.intakeTime.getTime();
	const intakeDate = intake.intakeTime;
	const localMidnightMs = new Date(intakeDate.getFullYear(), intakeDate.getMonth(), intakeDate.getDate()).getTime();
	const localMidnightDoseId = buildDoseId(intake.medicationId, intake.blisterIndex, localMidnightMs, intake.takenBy);
	const candidateKeys = [
		getIntakeReminderStateKey(userId, intake),
		`user_${userId}:dose:${localMidnightDoseId}:${intakeTimeMs}`,
		`user_${userId}:${intake.medName}:${intakeTimeMs}`,
	];
	for (const key of candidateKeys) {
		const entry = state.reminders[key];
		if (entry) return entry;
	}
	return undefined;
}

async function getUsernameForLog(userId: number): Promise<string> {
	const user = await db.select({ username: users.username }).from(users).where(eq(users.id, userId));
	const username = user[0]?.username?.trim();
	return username && username.length > 0 ? username : `unknown-user-${userId}`;
}

function formatIntakeLog(intake: {
	medName: string;
	medicationId: number;
	blisterIndex: number;
	intakeTime: Date;
	intakeTimeStr: string;
	usage: number;
	doseUnit?: string;
	takenBy?: string | null;
}): string {
	const takenBy = intake.takenBy ? intake.takenBy : "none";
	const doseUnit = intake.doseUnit ?? "mg";
	return `${intake.medName} (medId=${intake.medicationId}, intakeIndex=${intake.blisterIndex}, time=${intake.intakeTime.toISOString()}, localTime=${intake.intakeTimeStr}, usage=${intake.usage} ${doseUnit}, takenBy=${takenBy})`;
}

function getMedicationDisplayName(med: { id: number; name: string | null; genericName: string | null }): string {
	const commercialName = med.name?.trim() ?? "";
	if (commercialName) return commercialName;

	const genericName = med.genericName?.trim() ?? "";
	if (genericName) return genericName;

	return `Medication #${med.id}`;
}

function getPushProviderLabel(url: string): string {
	const normalizedUrl = url.trim().toLowerCase();
	if (normalizedUrl.startsWith("ntfy://")) return "ntfy";
	if (normalizedUrl.startsWith("discord://")) return "discord";
	if (normalizedUrl.startsWith("pushover://")) return "pushover";
	if (normalizedUrl.startsWith("gotify://")) return "gotify";
	if (normalizedUrl.startsWith("telegram://")) return "telegram";

	try {
		const parsedUrl = new URL(url);
		return parsedUrl.hostname || parsedUrl.protocol.replace(":", "") || "unknown";
	} catch {
		return "unknown";
	}
}

function formatActionContextLog(options: {
	actionMode: "full" | "view-only";
	doseCount: number;
	actionContext: Awaited<ReturnType<typeof createNotificationActionContext>> | null;
}): string {
	const { actionMode, doseCount, actionContext } = options;
	return `actionMode=${actionMode}, doses=${doseCount}, actions=${actionContext?.actions.length ?? 0}, hasRespondUrl=${actionContext?.respondUrl ? "yes" : "no"}, hasViewUrl=${actionContext?.viewUrl ? "yes" : "no"}, sequenceId=${actionContext?.sequenceId ?? "none"}, groupId=${actionContext?.groupId ?? "n/a"}`;
}

const DOSE_LOOKUP_CHUNK_SIZE = 500;

/**
 * Which of `doseIds` are handled, and which are occupied by an as-needed anchor. A dose is handled when any row
 * exists for it, taken or skipped, under either stored ID form; its identity decides this, not when it was marked.
 * Only the rows stored under the candidates' ID forms are read, so the work follows the candidates and not the
 * user's whole dose history. Anchors are not scheduled doses and never count as handled. All IDs are canonical.
 */
async function loadCandidateDoseState(
	userId: number,
	doseIds: string[]
): Promise<{ handledDoseIds: Set<string>; anchorDoseIds: Set<string> }> {
	const lookupForms = [...new Set(doseIds.flatMap(getDoseIdLookupForms))];
	const storedDoseIds: string[] = [];
	for (let index = 0; index < lookupForms.length; index += DOSE_LOOKUP_CHUNK_SIZE) {
		const rows = await db
			.select({ doseId: doseTracking.doseId })
			.from(doseTracking)
			.where(
				and(
					eq(doseTracking.userId, userId),
					inArray(doseTracking.doseId, lookupForms.slice(index, index + DOSE_LOOKUP_CHUNK_SIZE))
				)
			);
		storedDoseIds.push(...rows.map((row) => row.doseId));
	}
	const storedAnchorDoseIds = await getAsNeededAnchorDoseIds(db, userId, lookupForms);
	return {
		handledDoseIds: new Set(storedDoseIds.filter((doseId) => !storedAnchorDoseIds.has(doseId)).map(canonicalizeDoseId)),
		anchorDoseIds: new Set([...storedAnchorDoseIds].map(canonicalizeDoseId)),
	};
}

async function autoMarkDueIntakesAsTaken(
	settings: UserSettings & { userId: number },
	rows: (typeof medications.$inferSelect)[],
	locale: string,
	tz: string,
	logger: ServiceLogger
): Promise<number> {
	if (settings.stockCalculationMode !== "automatic") {
		logger.debug(
			`[IntakeReminder] Auto-mark disabled for userId=${settings.userId} because stockCalculationMode=${settings.stockCalculationMode}`
		);
		return 0;
	}

	const now = new Date();

	const dueMedications = rows.flatMap((med) => {
		if (med.isObsolete) {
			return [];
		}
		const schedule = normalizeMedicationSchedule(med);
		const intakes = schedule.intakes;
		if (intakes.length === 0) {
			return [];
		}
		const medDisplayName = getMedicationDisplayName({ id: med.id, name: med.name, genericName: med.genericName });
		const dueIntakes = getTodaysIntakes(
			medDisplayName,
			intakes,
			schedule.takenBy,
			med.pillWeightMg,
			locale,
			tz,
			med.id,
			med.doseUnit ?? "mg"
		).flatMap((intake) => {
			if (intake.intakeTime.getTime() > now.getTime()) {
				return [];
			}
			if (intake.medicationId === undefined || intake.blisterIndex === undefined) {
				return [];
			}
			const dueIntake = { ...intake, medicationId: intake.medicationId, blisterIndex: intake.blisterIndex };
			return [{ intake: dueIntake, doseId: buildDoseIdForIntake(dueIntake) }];
		});
		return dueIntakes.length > 0 ? [{ med, intakes, dueIntakes }] : [];
	});
	const candidateDoseIds = dueMedications.flatMap(({ dueIntakes }) => dueIntakes.map(({ doseId }) => doseId));
	if (candidateDoseIds.length === 0) {
		logger.debug(`[IntakeReminder] Auto-mark completed for userId=${settings.userId}: no due intakes`);
		return 0;
	}

	// Anchors are compared with the canonical dose ID, also when one occupies the legacy form of a scheduled ID.
	const { handledDoseIds, anchorDoseIds: reservedAnchorDoseIds } = await loadCandidateDoseState(
		settings.userId,
		candidateDoseIds
	);
	// Stock counts taken doses only. Skipped doses are covered by the candidate read above.
	const trackedDoseRows = await db
		.select()
		.from(doseTracking)
		.where(and(eq(doseTracking.userId, settings.userId), eq(doseTracking.dismissed, false)));
	const trackedDoses = await filterScheduledDoseRows(db, settings.userId, trackedDoseRows);
	const asNeededEffects = await getActiveAsNeededStockEffectsMilli(
		db,
		settings.userId,
		rows.map((medication) => medication.id)
	);

	let inserted = 0;

	for (const { med, intakes, dueIntakes } of dueMedications) {
		let remainingStock = computeMedicationCurrentStock({
			medication: med,
			doses: trackedDoses,
			stockCalculationMode: settings.stockCalculationMode,
			asNeededStockEffectMilli: asNeededEffects.get(med.id) ?? 0,
			nowMs: now.getTime(),
		});
		if (remainingStock <= 0) {
			continue;
		}

		for (const { intake, doseId } of dueIntakes) {
			if (handledDoseIds.has(doseId)) {
				continue;
			}
			if (reservedAnchorDoseIds.has(doseId)) {
				logger.warn(
					`[IntakeReminder] Skipped auto-mark because a reserved anchor occupies the scheduled identity: userId=${settings.userId}, medicationId=${intake.medicationId}, intakeIndex=${intake.blisterIndex}`
				);
				continue;
			}

			const intakeDefinition = intakes[intake.blisterIndex];
			const usage = intakeDefinition
				? normalizeIntakeUsageForStock(intakeDefinition, med.medicationForm, med.packageType)
				: 0;
			if (remainingStock <= 0) {
				break;
			}

			// A row for this dose may have appeared since the rows were read; the unique index decides.
			const insertedRows = await db
				.insert(doseTracking)
				.values({
					userId: settings.userId,
					doseId,
					takenAt: intake.intakeTime,
					markedBy: null,
					takenSource: "automatic",
					dismissed: false,
				})
				.onConflictDoNothing({ target: [doseTracking.userId, doseTracking.doseId] })
				.returning({ id: doseTracking.id });
			handledDoseIds.add(doseId);
			if (insertedRows.length === 0) {
				logger.info(
					`[IntakeReminder] Auto-mark skipped because the dose was recorded concurrently: userId=${settings.userId}, medicationId=${intake.medicationId}, intakeIndex=${intake.blisterIndex}, doseId=${doseId}`
				);
				continue;
			}

			logger.info(
				`[IntakeReminder] Auto-marked intake for userId=${settings.userId}: ${formatIntakeLog({
					medName: intake.medName,
					medicationId: intake.medicationId,
					blisterIndex: intake.blisterIndex,
					intakeTime: intake.intakeTime,
					intakeTimeStr: intake.intakeTimeStr,
					usage: intake.usage,
					doseUnit: intake.doseUnit,
					takenBy: intake.takenBy,
				})}`
			);

			trackedDoses.push({
				id: 0,
				userId: settings.userId,
				doseId,
				takenAt: intake.intakeTime,
				markedBy: null,
				takenSource: "automatic",
				dismissed: false,
			});
			remainingStock = Math.max(0, remainingStock - usage);
			inserted++;
		}
	}

	if (inserted === 0) {
		logger.debug(`[IntakeReminder] Auto-mark completed for userId=${settings.userId}: no due intakes`);
	} else {
		logger.info(`[IntakeReminder] Auto-mark completed for userId=${settings.userId}: inserted=${inserted}`);
	}

	return inserted;
}

async function sendIntakeReminderEmail(
	email: string,
	intakes: UpcomingIntake[],
	language: Language,
	isRepeat: boolean = false,
	repeatIntervalMinutes?: number,
	currentCount?: number,
	maxCount?: number,
	respondUrls: Array<string | undefined> = []
): Promise<{ success: boolean; error?: string; messageId?: string; smtpResponse?: string }> {
	const smtp = getSmtpConfig();

	if (!smtp.host || !smtp.user) {
		return { success: false, error: "SMTP not configured" };
	}

	const tr = getTranslations(language);
	const respondLabel = getNotificationActionLabels(language).respond;

	// Helper to format dosage with weight
	const formatDosage = (intake: UpcomingIntake): string => {
		const pillText = `<strong>${intake.usage}</strong> ${intake.usage === 1 ? tr.common.pill : tr.intakeReminder.pills}`;
		if (intake.pillWeightMg) {
			const totalMg = intake.usage * intake.pillWeightMg;
			const weightStr = totalMg >= 1000 ? `${(totalMg / 1000).toFixed(1)} g` : `${totalMg} mg`;
			return `${pillText} (${weightStr})`;
		}
		return pillText;
	};

	// Helper to format medication name with takenBy (single person or null)
	const formatMedName = (intake: UpcomingIntake): string => {
		if (intake.takenBy) {
			return `${intake.medName} <span style="color: #6b7280; font-size: 12px;">${t(tr.intakeReminder.takenBy, { name: intake.takenBy })}</span>`;
		}
		return intake.medName;
	};

	const tableRows = intakes
		.map((intake, index) => {
			const respondUrl = respondUrls[index];
			const respondHtml = respondUrl ? `<br /><a href="${escapeHtml(respondUrl)}">${escapeHtml(respondLabel)}</a>` : "";
			return `
      <tr>
        <td style="padding: 10px 12px; border-bottom: 1px solid #e5e7eb;">${formatMedName(intake)}${respondHtml}</td>
        <td style="padding: 10px 12px; border-bottom: 1px solid #e5e7eb; text-align: center;">${formatDosage(intake)}</td>
        <td style="padding: 10px 12px; border-bottom: 1px solid #e5e7eb; text-align: center;">${intake.intakeTimeStr}</td>
      </tr>
				`;
		})
		.join("");

	const alertText =
		intakes.length === 1
			? tr.intakeReminder.alertSingle
			: t(tr.intakeReminder.alertMultiple, { count: intakes.length });

	// Different description for repeat reminders
	let description: string;
	if (isRepeat && repeatIntervalMinutes && currentCount !== undefined && maxCount !== undefined) {
		const remainingReminders = maxCount - currentCount;
		if (remainingReminders <= 0) {
			description = tr.intakeReminder.repeatLast;
		} else if (remainingReminders === 1) {
			description = t(tr.intakeReminder.repeatOne, { minutes: repeatIntervalMinutes });
		} else {
			description = t(tr.intakeReminder.repeatMultiple, { count: remainingReminders, minutes: repeatIntervalMinutes });
		}
	} else {
		description = t(tr.intakeReminder.description, { minutes: REMINDER_MINUTES_BEFORE });
	}

	const html = `
    <div style="font-family: system-ui, -apple-system, sans-serif; max-width: 100%; margin: 0 auto; padding: 12px; background: #f9fafb;">
      <div style="background: white; border-radius: 12px; padding: 16px; box-shadow: 0 1px 3px rgba(0,0,0,0.1);">
        <h2 style="color: #1f2937; margin: 0 0 8px; font-size: 18px;">${tr.intakeReminder.title}</h2>
        <p style="color: #6b7280; margin: 0 0 16px; font-size: 13px;">${description}</p>
        
        <div style="padding: 10px 14px; border-radius: 8px; margin-bottom: 16px; background: #eff6ff; border: 1px solid #bfdbfe;">
          <p style="margin: 0; color: #1e40af; font-weight: 500; font-size: 13px;">
            ${alertText}
          </p>
        </div>

        <table style="width: 100%; border-collapse: collapse; background: white;">
          <thead>
            <tr style="background: #f3f4f6;">
              <th style="padding: 10px 12px; text-align: left; font-size: 11px; text-transform: uppercase; color: #6b7280;">${tr.intakeReminder.tableHeaders.medication}</th>
              <th style="padding: 10px 12px; text-align: center; font-size: 11px; text-transform: uppercase; color: #6b7280;">${tr.intakeReminder.tableHeaders.dosage}</th>
              <th style="padding: 10px 12px; text-align: center; font-size: 11px; text-transform: uppercase; color: #6b7280;">${tr.intakeReminder.tableHeaders.time}</th>
            </tr>
          </thead>
          <tbody>
            ${tableRows}
          </tbody>
        </table>

        <hr style="border: none; border-top: 1px solid #e5e7eb; margin: 16px 0;" />
        <p style="color: #9ca3af; font-size: 11px; margin: 0;">
          ${getFooterHtml(language)}
        </p>
      </div>
    </div>
  `;

	// Helper for plain text dosage
	const formatDosagePlain = (intake: UpcomingIntake): string => {
		const pillText = `${intake.usage} ${intake.usage === 1 ? tr.common.pill : tr.intakeReminder.pills}`;
		if (intake.pillWeightMg) {
			const totalMg = intake.usage * intake.pillWeightMg;
			const weightStr = totalMg >= 1000 ? `${(totalMg / 1000).toFixed(1)} g` : `${totalMg} mg`;
			return `${pillText} (${weightStr})`;
		}
		return pillText;
	};

	const plainText = `${tr.intakeReminder.title}

${description}


${intakes
	.map((i, index) => {
		const takenByStr = i.takenBy ? ` ${t(tr.intakeReminder.takenBy, { name: i.takenBy })}` : "";
		const respondUrl = respondUrls[index];
		const intakeLine = `${i.medName}${takenByStr}: ${formatDosagePlain(i)} - ${i.intakeTimeStr}`;
		return respondUrl ? `${intakeLine}\n${respondLabel}: ${respondUrl}` : intakeLine;
	})
	.join("\n")}

---
${getFooterPlain(language)}`;

	const subject = isRepeat
		? `[Reminder] ${t(tr.intakeReminder.subject, { medications: intakes.map((i) => i.medName).join(", ") })}`
		: t(tr.intakeReminder.subject, { medications: intakes.map((i) => i.medName).join(", ") });

	const mailResult = await sendEmailNotification({
		to: email,
		subject: `💊 ${subject}`,
		text: plainText,
		html,
		from: smtp.from,
	});

	if (!mailResult.success) {
		return { success: false, error: mailResult.error ?? "Unknown error" };
	}

	return {
		success: true,
		messageId: mailResult.messageId,
		smtpResponse: mailResult.smtpResponse,
	};
}

async function checkAndSendIntakeReminders(logger: ServiceLogger): Promise<void> {
	logger.debug(`[IntakeReminder] Checking for intake reminders...`);

	// Get all user settings to iterate over each user
	const allUserSettings = await getAllUserSettings();
	logger.debug(`[IntakeReminder] Scheduler cycle loaded user settings count=${allUserSettings.length}`);

	if (allUserSettings.length === 0) {
		logger.debug(`[IntakeReminder] No users with settings found`);
		return; // No users with settings
	}

	for (const userSettings of allUserSettings) {
		await checkAndSendIntakeRemindersForUser(userSettings, logger);
	}

	logger.debug(`[IntakeReminder] Scheduler cycle finished`);
}

export async function checkAndSendIntakeRemindersForUser(
	settings: UserSettings & { userId: number },
	logger: ServiceLogger
): Promise<void> {
	const username = await getUsernameForLog(settings.userId);
	logger.info(
		`[IntakeReminder] Evaluating intake reminders for user=${username} (userId=${settings.userId}, emailEnabled=${settings.emailEnabled}, pushEnabled=${settings.shoutrrrEnabled}, skipTaken=${settings.skipRemindersForTakenDoses}, repeat=${settings.repeatRemindersEnabled}, mode=${settings.stockCalculationMode})`
	);

	const language = settings.language;
	const tr = getTranslations(language);

	const rows = await db
		.select()
		.from(medications)
		.where(and(eq(medications.userId, settings.userId), eq(medications.isObsolete, false)));

	const activeRows = rows.filter((med) => med.isObsolete !== true).sort((left, right) => left.id - right.id);

	const locale = getDateLocale(language);
	const tz = getEffectiveTimezone(settings.timezone ?? null);

	const autoMarkedCount = await autoMarkDueIntakesAsTaken(settings, activeRows, locale, tz, logger);
	if (autoMarkedCount > 0) {
		logger.info(
			`[IntakeReminder] Auto-mark summary for user=${username} (userId=${settings.userId}): autoMarkedCount=${autoMarkedCount}`
		);
	}

	if (settings.stockCalculationMode === "automatic" && settings.skipRemindersForTakenDoses) {
		logger.info(
			`[IntakeReminder] Reminder sending skipped for user=${username} (userId=${settings.userId}) because stockCalculationMode=automatic and skipRemindersForTakenDoses=true`
		);
		return;
	}

	// Check if any intake reminder notifications are enabled (granular check)
	const emailEnabled = settings.emailEnabled && settings.notificationEmail && settings.emailIntakeReminders;
	const shoutrrrEnabled = settings.shoutrrrEnabled && settings.shoutrrrUrl && settings.shoutrrrIntakeReminders;

	if (!emailEnabled && !shoutrrrEnabled) {
		logger.debug(
			`[IntakeReminder] Notification sending disabled for user=${username} (userId=${settings.userId}): both email and push intake reminders are off`
		);
		return; // No intake reminder notifications enabled for this user
	}

	// Build medication entries that have at least one reminder-enabled intake.
	// Intake-level reminders are the single source of truth.
	const reminderEntries = activeRows
		.map((med) => {
			const schedule = normalizeMedicationSchedule({ ...med, intakeRemindersEnabled: false });
			const intakes = schedule.intakes;
			const intakesWithReminders = intakes.filter((intake) => intake.intakeRemindersEnabled === true);
			return { med, intakes, intakesWithReminders, medicationTakenBy: schedule.takenBy };
		})
		.filter((entry) => entry.intakesWithReminders.length > 0);

	if (reminderEntries.length === 0) {
		logger.debug(
			`[IntakeReminder] No reminder-enabled intake definitions for user=${username} (userId=${settings.userId})`
		);
		return; // No medications have reminders enabled for this user
	}

	const now = new Date();
	const state = loadIntakeReminderState(logger);
	// Stock counts taken doses only. The suppression check below reads the candidate doses of both states itself.
	const trackedDoseRows = await db
		.select()
		.from(doseTracking)
		.where(and(eq(doseTracking.userId, settings.userId), eq(doseTracking.dismissed, false)));
	const trackedDoses = await filterScheduledDoseRows(db, settings.userId, trackedDoseRows);
	const asNeededEffects = await getActiveAsNeededStockEffectsMilli(
		db,
		settings.userId,
		reminderEntries.map((entry) => entry.med.id)
	);

	const reminderEntriesWithStock = reminderEntries.map((entry) => ({
		...entry,
		currentStock: computeMedicationCurrentStock({
			medication: entry.med,
			doses: trackedDoses,
			stockCalculationMode: settings.stockCalculationMode,
			asNeededStockEffectMilli: asNeededEffects.get(entry.med.id) ?? 0,
			nowMs: now.getTime(),
		}),
	}));
	const suppressedEmptyStockEntries = reminderEntriesWithStock.filter((entry) => entry.currentStock <= 0);
	if (suppressedEmptyStockEntries.length > 0) {
		logger.info(
			`[IntakeReminder] Skipping reminder-enabled medications with empty stock for user=${username} (userId=${settings.userId}): count=${suppressedEmptyStockEntries.length}, meds=${suppressedEmptyStockEntries
				.map((entry) =>
					getMedicationDisplayName({ id: entry.med.id, name: entry.med.name, genericName: entry.med.genericName })
				)
				.join(", ")}`
		);
	}
	const reminderEntriesEligible = reminderEntriesWithStock.filter((entry) => entry.currentStock > 0);
	if (reminderEntriesEligible.length === 0) {
		logger.info(
			`[IntakeReminder] No reminder-eligible medications with stock remaining for user=${username} (userId=${settings.userId})`
		);
		return;
	}
	const allUpcoming: (UpcomingIntake & { medicationId: number; blisterIndex: number })[] = [];
	let scheduledIntakesTodayCount = 0;

	// Find intakes: upcoming ones in reminder window + past ones for repeat reminders
	for (const { med, intakes, intakesWithReminders, medicationTakenBy } of reminderEntriesEligible) {
		const medDisplayName = getMedicationDisplayName({ id: med.id, name: med.name, genericName: med.genericName });

		// Process each intake separately to track blisterIndex
		intakesWithReminders.forEach((intake, _blisterIndex) => {
			const actualIndex = intakes.indexOf(intake); // Get the actual index in original array

			const todaysIntakesForThisDefinition = getTodaysIntakes(
				medDisplayName,
				[intake],
				medicationTakenBy,
				med.pillWeightMg,
				locale,
				tz,
				med.id,
				med.doseUnit ?? "mg"
			);
			scheduledIntakesTodayCount += todaysIntakesForThisDefinition.length;

			// Always get upcoming intakes (15 min before) for first reminders
			const upcomingIntakes = getUpcomingIntakes(
				medDisplayName,
				[intake],
				REMINDER_MINUTES_BEFORE,
				medicationTakenBy,
				med.pillWeightMg,
				locale,
				tz,
				undefined, // nowOverride
				med.id,
				med.doseUnit ?? "mg"
			);

			// Add upcoming intakes for first reminders
			allUpcoming.push(
				...upcomingIntakes.map((upcomingIntake) => ({
					...upcomingIntake,
					medicationId: med.id,
					blisterIndex: actualIndex,
				}))
			);

			// If repeat reminders enabled, also check for missed intakes (past the intake time)
			if (settings.repeatRemindersEnabled) {
				const missedIntakes = todaysIntakesForThisDefinition.filter(
					(todayIntake) => todayIntake.intakeTime.getTime() < now.getTime()
				);

				// Add missed intakes for repeat reminders (only if not already in upcoming list)
				const upcomingTimes = new Set(upcomingIntakes.map((i) => i.intakeTime.getTime()));
				allUpcoming.push(
					...missedIntakes
						.filter((missed) => !upcomingTimes.has(missed.intakeTime.getTime()))
						.map((missed) => ({
							...missed,
							medicationId: med.id,
							blisterIndex: actualIndex,
						}))
				);
			}
		});
	}

	if (allUpcoming.length === 0) {
		logger.debug(
			`[IntakeReminder] No upcoming intakes in reminder window for user=${username} (userId=${settings.userId}, scheduledToday=${scheduledIntakesTodayCount})`
		);
		return; // No upcoming intakes for today
	}

	logger.info(
		`[IntakeReminder] Candidate intakes for user=${username} (userId=${settings.userId}): scheduledToday=${scheduledIntakesTodayCount}, candidates=${allUpcoming.length}`
	);

	// Determine which doses need reminders (new or repeated)
	const nowMs = Date.now();
	const maxReminders = settings.maxNaggingReminders ?? 5;
	type ReminderWithCount = (typeof allUpcoming)[number] & {
		currentSendCount: number; // 0 = advance reminder (no counter), 1+ = nagging count
		maxReminders: number;
		isAdvanceReminder: boolean; // true if this is the 15-min-before reminder
	};
	let remindersToSend: ReminderWithCount[] = [];

	for (const intake of allUpcoming) {
		const key = getIntakeReminderStateKey(settings.userId, intake);
		const existingEntry = findIntakeReminderEntry(state, settings.userId, intake);
		const intakeTimeMs = intake.intakeTime.getTime();
		const isIntakePast = intakeTimeMs < nowMs;

		if (!existingEntry) {
			// New dose - send first reminder
			if (isIntakePast) {
				// Intake time already passed and we have no state entry. Check how recently it was missed.
				const minutesSinceIntake = (nowMs - intakeTimeMs) / 60000;
				const gracePeriodMinutes = (settings.reminderRepeatIntervalMinutes ?? 30) + REMINDER_MINUTES_BEFORE;

				if (minutesSinceIntake <= gracePeriodMinutes) {
					// Recently missed — scheduler likely recovered from sleep/restart.
					// Send a catch-up reminder (counts as first nagging reminder).
					remindersToSend.push({ ...intake, currentSendCount: 1, maxReminders, isAdvanceReminder: false });
				} else {
					// Long ago — seed state without notification (user likely already noticed)
					state.reminders[key] = {
						firstSentAt: nowMs,
						lastSentAt: nowMs,
						sendCount: 0,
						advanceSent: false,
					};
				}
			} else {
				// Upcoming - this is advance reminder (no counter)
				remindersToSend.push({ ...intake, currentSendCount: 0, maxReminders, isAdvanceReminder: true });
			}
		} else if (settings.repeatRemindersEnabled && isIntakePast) {
			// Intake time passed - check if we need to send nagging reminder
			const intervalMs = settings.reminderRepeatIntervalMinutes * 60 * 1000;
			const timeSinceLastReminder = nowMs - existingEntry.lastSentAt;

			// If only advance reminder was sent (sendCount=0), first nagging has count=1
			// Otherwise increment from current sendCount
			const currentNaggingCount = existingEntry.sendCount;

			if (currentNaggingCount >= maxReminders) {
			} else if (timeSinceLastReminder >= intervalMs) {
				const nextSendCount = currentNaggingCount + 1;
				remindersToSend.push({ ...intake, currentSendCount: nextSendCount, maxReminders, isAdvanceReminder: false });
			}
		}
		// Else: Already sent and either repeats disabled or intake not yet past - skip
	}

	if (remindersToSend.length === 0) {
		logger.debug(
			`[IntakeReminder] No reminders to send for user=${username} (userId=${settings.userId}) after state/repeat evaluation`
		);
		return; // All reminders already sent and no repeats needed
	}

	logger.info(
		`[IntakeReminder] Reminders selected for user=${username} (userId=${settings.userId}): count=${remindersToSend.length} :: ${remindersToSend
			.map((intake) =>
				formatIntakeLog({
					medName: intake.medName,
					medicationId: intake.medicationId,
					blisterIndex: intake.blisterIndex,
					intakeTime: intake.intakeTime,
					intakeTimeStr: intake.intakeTimeStr,
					usage: intake.usage,
					doseUnit: intake.doseUnit,
					takenBy: intake.takenBy,
				})
			)
			.join(" | ")}`
	);

	// If skipRemindersForTakenDoses is enabled, filter out doses that were already taken or skipped. The dose ID
	// decides, not when the dose was marked.
	if (settings.skipRemindersForTakenDoses) {
		const beforeFilterCount = remindersToSend.length;
		const candidateDoseIds = remindersToSend.map((intake) => buildDoseIdForIntake(intake));
		// Read now, not with the stock rows above: the awaits since then give the user time to take or skip a dose,
		// and a stale set would send a reminder for it. One bounded read per user and run.
		const { handledDoseIds } = await loadCandidateDoseState(settings.userId, candidateDoseIds);

		// Filter out reminders for doses that were already handled
		remindersToSend = remindersToSend.filter((intake) => !handledDoseIds.has(buildDoseIdForIntake(intake)));

		const filteredOutCount = beforeFilterCount - remindersToSend.length;
		if (filteredOutCount > 0) {
			logger.info(
				`[IntakeReminder] Removed reminders for already taken or skipped doses for user=${username} (userId=${settings.userId}): removed=${filteredOutCount}, remaining=${remindersToSend.length}`
			);
		}

		if (remindersToSend.length === 0) {
			logger.info(
				`[IntakeReminder] All candidate reminders already taken or skipped for user=${username} (userId=${settings.userId}); nothing to send`
			);
			return;
		}
	}

	let emailSuccess = false;
	let shoutrrrSuccess = false;
	const deliveredDoseIds = new Set<string>();
	const actionContextPromises = new Map<
		string,
		Promise<Awaited<ReturnType<typeof createNotificationActionContext>> | null>
	>();
	const buildPushPayload = (reminders: ReminderWithCount[]) => {
		const hasNaggingReminder = reminders.some((reminder) => !reminder.isAdvanceReminder);
		const highestSendCount = Math.max(...reminders.map((reminder) => reminder.currentSendCount));
		const maxReminderCount = reminders[0]?.maxReminders ?? 5;

		let title: string;
		if (hasNaggingReminder && highestSendCount > 0) {
			const counterStr = `(${highestSendCount}/${maxReminderCount})`;
			if (language === "pt-PT") {
				title = `⚠️ Aviso: Toma da medicação ${counterStr}`;
			} else if (language === "de-DE") {
				title = `⚠️ Erinnerung: Medikamenteneinnahme ${counterStr}`;
			} else if (language === "es-ES") {
				title = `⚠️ Recordatorio: Toma de medicamento ${counterStr}`;
			} else {
				title = `⚠️ Reminder: Medication intake ${counterStr}`;
			}
		} else {
			title = t(tr.push.intakeTitle, { minutes: REMINDER_MINUTES_BEFORE });
		}

		let repeatNote = "";
		if (hasNaggingReminder && settings.reminderRepeatIntervalMinutes) {
			const remainingReminders = maxReminderCount - highestSendCount;
			if (remainingReminders <= 0) {
				repeatNote = `\n\n${tr.intakeReminder.repeatLast}`;
			} else if (remainingReminders === 1) {
				repeatNote = `\n\n${t(tr.intakeReminder.repeatOne, { minutes: settings.reminderRepeatIntervalMinutes })}`;
			} else {
				repeatNote = `\n\n${t(tr.intakeReminder.repeatMultiple, { count: remainingReminders, minutes: settings.reminderRepeatIntervalMinutes })}`;
			}
		}

		const message =
			reminders
				.map((intake) => {
					const takenByStr = intake.takenBy ? ` ${t(tr.intakeReminder.takenBy, { name: intake.takenBy })}` : "";
					let dosage = `${intake.usage} ${intake.usage === 1 ? tr.common.pill : tr.common.pills}`;
					if (intake.pillWeightMg) {
						const totalMg = intake.usage * intake.pillWeightMg;
						dosage += totalMg >= 1000 ? ` (${(totalMg / 1000).toFixed(1)} g)` : ` (${totalMg} mg)`;
					}
					return `• ${intake.medName}${takenByStr}: ${dosage} @ ${intake.intakeTimeStr}`;
				})
				.join("\n") +
			repeatNote +
			`\n\n---\n${getFooterPlain(language)}`;

		return { title, message, hasNaggingReminder, highestSendCount, maxReminderCount };
	};
	const getDoseActionContext = (intake: ReminderWithCount) => {
		const key = getIntakeReminderStateKey(settings.userId, intake);
		let contextPromise = actionContextPromises.get(key);
		if (!contextPromise) {
			const { title, message } = buildPushPayload([intake]);
			contextPromise = createNotificationActionContext({
				userId: settings.userId,
				title,
				message,
				doseIds: [buildDoseIdForIntake(intake)],
				scheduledFor: intake.intakeTime,
				publicAppUrl: env.PUBLIC_APP_URL,
				language,
				actionMode: "full",
			}).catch((error) => {
				actionContextPromises.delete(key);
				throw error;
			});
			actionContextPromises.set(key, contextPromise);
		}
		return contextPromise;
	};

	// Send email if enabled for intake reminders
	if (emailEnabled) {
		const respondUrls = await Promise.all(
			remindersToSend.map(async (intake) => {
				try {
					const context = await getDoseActionContext(intake);
					return context?.respondUrl;
				} catch (error) {
					const errorMessage = error instanceof Error ? error.message : String(error);
					logger.error(
						`[IntakeReminder] Email action context failed (userId=${settings.userId}, doseId=${buildDoseIdForIntake(intake)}): ${errorMessage}; sending aggregate email without this link`
					);
					return undefined;
				}
			})
		);
		const linkedReminderCount = respondUrls.filter(Boolean).length;
		if (linkedReminderCount < remindersToSend.length) {
			logger.warn(
				`[IntakeReminder] Sending aggregate email with missing action links (userId=${settings.userId}, reminders=${remindersToSend.length}, linked=${linkedReminderCount})`
			);
		}

		const repeatReminders = remindersToSend.filter((reminder) => !reminder.isAdvanceReminder);
		const hasNaggingReminder = repeatReminders.length > 0;
		const highestSendCount = hasNaggingReminder
			? Math.max(...repeatReminders.map((reminder) => reminder.currentSendCount))
			: undefined;
		const maxReminderCount = repeatReminders[0]?.maxReminders ?? remindersToSend[0]?.maxReminders ?? 5;
		const result = await sendIntakeReminderEmail(
			settings.notificationEmail!,
			remindersToSend,
			language,
			remindersToSend.some((reminder) => reminder.intakeTime.getTime() < nowMs),
			settings.reminderRepeatIntervalMinutes,
			highestSendCount,
			hasNaggingReminder ? maxReminderCount : undefined,
			respondUrls
		);
		emailSuccess ||= result.success;
		if (!result.success) {
			logger.error(
				`[IntakeReminder] Email delivery failed for user=${username} (userId=${settings.userId}, reminders=${remindersToSend.length}, doseIds=${remindersToSend.map(buildDoseIdForIntake).join(",")}): ${result.error}`
			);
		} else {
			for (const intake of remindersToSend) deliveredDoseIds.add(buildDoseIdForIntake(intake));
			logger.info(
				`[IntakeReminder] Email delivered for user=${username} (userId=${settings.userId}, recipient=${settings.notificationEmail}, reminders=${remindersToSend.length}, linked=${linkedReminderCount}, messageId=${result.messageId ?? "n/a"})`
			);
		}
	}

	// Send Shoutrrr notification if enabled for intake reminders
	if (shoutrrrEnabled) {
		const pushUrl = settings.shoutrrrUrl!;
		const splitPush = supportsDoseActionLinks(pushUrl);
		const pushBatches = splitPush ? remindersToSend.map((intake) => [intake]) : [remindersToSend];
		for (const reminders of pushBatches) {
			const { title, message, hasNaggingReminder } = buildPushPayload(reminders);
			const actionMode = reminders.length === 1 ? "full" : "view-only";
			const actionDoseIds = reminders.map((intake) =>
				buildDoseIdForIntake({
					...intake,
					medicationId: intake.medicationId,
					blisterIndex: intake.blisterIndex,
				})
			);
			let actionContext: Awaited<ReturnType<typeof createNotificationActionContext>> | null = null;
			let actionContextFailed = false;
			try {
				if (actionMode === "full" && reminders[0]) {
					actionContext = await getDoseActionContext(reminders[0]);
				} else {
					actionContext = await createNotificationActionContext({
						userId: settings.userId,
						title,
						message,
						doseIds: actionDoseIds,
						scheduledFor: reminders[0]?.intakeTime ?? new Date(),
						publicAppUrl: env.PUBLIC_APP_URL,
						language,
						actionMode,
					});
				}
			} catch (error) {
				actionContextFailed = true;
				const errorMessage = error instanceof Error ? error.message : String(error);
				logger.error(
					`[IntakeReminder] Notification action context failed for user=${username} (userId=${settings.userId}, provider=${getPushProviderLabel(
						settings.shoutrrrUrl!
					)}, ${formatActionContextLog({ actionMode, doseCount: actionDoseIds.length, actionContext: null })}): ${errorMessage}`
				);
			}
			if (!actionContext) {
				if (actionContextFailed) {
					logger.warn(
						`[IntakeReminder] Sending intake reminders without actions after action context failure for user=${username} (userId=${settings.userId}, provider=${getPushProviderLabel(
							settings.shoutrrrUrl!
						)})`
					);
				} else {
					logger.warn(
						`[IntakeReminder] No reachable public app URL configured; sending intake reminders without actions for user=${username} (userId=${settings.userId})`
					);
				}
			} else {
				logger.info(
					`[IntakeReminder] Notification action context ready for user=${username} (userId=${settings.userId}, provider=${getPushProviderLabel(
						settings.shoutrrrUrl!
					)}, ${formatActionContextLog({ actionMode, doseCount: actionDoseIds.length, actionContext })})`
				);
			}

			const pushProvider = getPushProviderLabel(settings.shoutrrrUrl!);
			logger.info(
				`[IntakeReminder] Sending push reminder for user=${username} (userId=${settings.userId}, provider=${pushProvider}, reminders=${reminders.length}, priority=${hasNaggingReminder ? 4 : 3}, ${formatActionContextLog({ actionMode, doseCount: actionDoseIds.length, actionContext })})`
			);

			const result = await sendPushNotification(settings.shoutrrrUrl!, title, message, {
				language,
				actions: actionContext?.actions,
				respondUrl: actionContext?.respondUrl,
				viewUrl: actionContext?.viewUrl,
				clickUrl: actionContext?.respondUrl ?? actionContext?.viewUrl,
				sequenceId: actionContext?.sequenceId,
				tags: ["pill"],
				priority: hasNaggingReminder ? 4 : 3,
			});
			shoutrrrSuccess ||= result.success;
			if (!result.success) {
				logger.error(
					`[IntakeReminder] Push delivery failed for user=${username} (userId=${settings.userId}, provider=${pushProvider}, reminders=${reminders.length}, ${formatActionContextLog({ actionMode, doseCount: actionDoseIds.length, actionContext })}): ${result.error}`
				);
			} else {
				for (const doseId of actionDoseIds) deliveredDoseIds.add(doseId);
				if (actionContext?.groupId && result.providerMessageId) {
					try {
						await storeNotificationActionGroupNtfyMessageId(actionContext.groupId, result.providerMessageId);
						logger.info(
							`[IntakeReminder] Stored ntfy message id for action group for user=${username} (userId=${settings.userId}, groupId=${actionContext.groupId}, providerMessageId=${result.providerMessageId})`
						);
					} catch (error) {
						const errorMessage = error instanceof Error ? error.message : String(error);
						logger.warn(
							`[IntakeReminder] Failed to store ntfy message id for action group for user=${username} (userId=${settings.userId}, groupId=${actionContext.groupId}, providerMessageId=${result.providerMessageId}): ${errorMessage}`
						);
					}
				} else if (actionContext?.groupId && pushProvider === "ntfy") {
					logger.warn(
						`[IntakeReminder] Push delivered without ntfy message id for action group for user=${username} (userId=${settings.userId}, groupId=${actionContext.groupId})`
					);
				}

				logger.info(
					`[IntakeReminder] Push delivered for user=${username} (userId=${settings.userId}, provider=${pushProvider}, reminders=${reminders.length}, providerMessageId=${result.providerMessageId ?? "n/a"}, ${formatActionContextLog({ actionMode, doseCount: actionDoseIds.length, actionContext })})`
				);
			}
		}
	}

	// Update state if any notification was sent successfully
	if (emailSuccess || shoutrrrSuccess) {
		const deliveredReminders = remindersToSend.filter((intake) => deliveredDoseIds.has(buildDoseIdForIntake(intake)));
		// Update or create entries for sent reminders
		for (const intake of deliveredReminders) {
			const key = getIntakeReminderStateKey(settings.userId, intake);
			const existing = findIntakeReminderEntry(state, settings.userId, intake);

			if (existing) {
				// Update existing entry
				if (intake.isAdvanceReminder) {
					// Advance reminder - don't increment nagging count
					state.reminders[key] = {
						...existing,
						lastSentAt: nowMs,
						advanceSent: true,
					};
				} else {
					// Nagging reminder - increment count
					state.reminders[key] = {
						firstSentAt: existing.firstSentAt,
						lastSentAt: nowMs,
						sendCount: existing.sendCount + 1,
						advanceSent: existing.advanceSent,
					};
				}
			} else {
				// Create new entry
				if (intake.isAdvanceReminder) {
					// Advance reminder - sendCount stays 0
					state.reminders[key] = {
						firstSentAt: nowMs,
						lastSentAt: nowMs,
						sendCount: 0,
						advanceSent: true,
					};
				} else {
					// First nagging reminder - sendCount starts at 1
					state.reminders[key] = {
						firstSentAt: nowMs,
						lastSentAt: nowMs,
						sendCount: 1,
						advanceSent: false,
					};
				}
			}
		}

		// Clean up old entries (remove doses from past days)
		state.reminders = cleanOldIntakeReminders(state.reminders, tz);

		saveIntakeReminderState(state);

		// Update global reminder state for UI display
		const singleChannel = emailSuccess ? "email" : "push";
		const channel = emailSuccess && shoutrrrSuccess ? "both" : singleChannel;
		updateReminderSentTime("intake", channel);

		// Also update user settings in database so frontend can display the info
		// Get the first reminder's medication name and taken by for display
		const firstReminder = deliveredReminders[0];
		const medName = firstReminder?.medName;
		const takenBy = firstReminder?.takenBy || undefined;
		await updateUserReminderSentTime(settings.userId, "intake", channel, medName, takenBy);
		logger.info(
			`[IntakeReminder] Reminder state persisted for user=${username} (userId=${settings.userId}, channel=${channel}, reminders=${deliveredReminders.length}, firstMed=${medName ?? "n/a"}, firstTakenBy=${takenBy ?? "none"})`
		);
	} else {
		logger.info(
			`[IntakeReminder] No reminder channel succeeded for user=${username} (userId=${settings.userId}, remindersAttempted=${remindersToSend.length})`
		);
	}
}

let schedulerInterval: ReturnType<typeof setInterval> | null = null;
let checkInFlight = false;

async function runScheduledCheck(logger: ServiceLogger, phase: "Startup" | "Scheduled"): Promise<void> {
	if (checkInFlight) {
		logger.info("[IntakeReminder] Skipping overlapping scheduler check; previous check still in flight");
		return;
	}
	checkInFlight = true;
	try {
		await checkAndSendIntakeReminders(logger);
	} catch (error) {
		logger.error(`[IntakeReminder] ${phase} check failed`, error);
	} finally {
		checkInFlight = false;
	}
}

export function startIntakeReminderScheduler(logger: ServiceLogger): void {
	if (schedulerInterval !== null) {
		logger.info("[IntakeReminder] Scheduler already started, skipping duplicate start call");
		return;
	}
	logger.info(`[IntakeReminder] Starting intake reminder scheduler (checks every minute)...`);

	schedulerInterval = setInterval(() => {
		void runScheduledCheck(logger, "Scheduled");
	}, CHECK_INTERVAL_MS);
	void runScheduledCheck(logger, "Startup");

	logger.info(`[IntakeReminder] Scheduler started - checking every minute for upcoming intakes`);
}

export function stopIntakeReminderScheduler(): void {
	if (schedulerInterval !== null) {
		clearInterval(schedulerInterval);
		schedulerInterval = null;
	}
	// Let an active check finish and persist its result; restarting must not overlap it.
}
