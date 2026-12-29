import { sql } from "drizzle-orm";
import { type AnySQLiteColumn, check, index, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";

// =============================================================================
// Users - Simple auth, no roles (every user is equal)
// =============================================================================
export const users = sqliteTable(
	"users",
	{
		id: integer("id").primaryKey({ autoIncrement: true }),
		username: text("username", { length: 100 }).notNull().unique(),
		email: text("email", { length: 255 }),
		verifiedOidcEmail: text("verified_oidc_email", { length: 255 }).notNull().default(""),
		passwordHash: text("password_hash", { length: 255 }),
		credentialVersion: integer("credential_version").notNull().default(0),
		avatarUrl: text("avatar_url", { length: 255 }),
		oidcPictureUrl: text("oidc_picture_url").notNull().default(""),
		authProvider: text("auth_provider", { length: 50 }).notNull().default("local"),
		oidcSubject: text("oidc_subject", { length: 255 }), // OIDC provider's unique user ID (sub claim)
		isActive: integer("is_active", { mode: "boolean" }).notNull().default(true),
		lastLoginAt: integer("last_login_at", { mode: "timestamp" }),
		createdAt: integer("created_at", { mode: "timestamp" }).notNull().default(sql`CURRENT_TIMESTAMP`),
		updatedAt: integer("updated_at", { mode: "timestamp" }).notNull().default(sql`CURRENT_TIMESTAMP`),
	},
	(table) => [
		uniqueIndex("users_email_lower_unique").on(sql`lower(${table.email})`).where(sql`${table.email} IS NOT NULL`),
	]
);

// =============================================================================
// Medications - Per user
// =============================================================================
export const medications = sqliteTable("medications", {
	id: integer("id").primaryKey({ autoIncrement: true }),
	userId: integer("user_id")
		.notNull()
		.references(() => users.id, { onDelete: "cascade" }),
	name: text("name", { length: 100 }).notNull(),
	genericName: text("generic_name", { length: 100 }),
	takenByJson: text("taken_by_json").notNull().default("[]"), // JSON array of person names
	packageType: text("package_type", { length: 20 }).notNull().default("blister"), // 'blister' or 'bottle'
	medicationForm: text("medication_form", { length: 20 }).notNull().default("tablet"), // 'capsule' | 'tablet' | 'liquid' | 'topical'
	pillForm: text("pill_form", { length: 20 }), // Only for blister/bottle with pill-based medications: 'tablet' | 'capsule'
	lifecycleCategory: text("lifecycle_category", { length: 30 }).notNull().default("refill_when_empty"), // 'refill_when_empty' | 'treatment_period'
	packageAmountValue: integer("package_amount_value").notNull().default(0), // Informational package quantity (ml/g)
	packageAmountUnit: text("package_amount_unit", { length: 10 }).notNull().default("ml"), // 'ml' | 'g'
	packCount: integer("pack_count").notNull().default(1),
	blistersPerPack: integer("blisters_per_pack").notNull().default(1),
	pillsPerBlister: integer("pills_per_blister").notNull().default(1),
	totalPills: integer("total_pills"), // For bottle type: total capacity of the container
	looseTablets: integer("loose_tablets").notNull().default(0), // For blister: extra loose pills; for bottle: current stock
	stockAdjustment: integer("stock_adjustment").notNull().default(0), // Hidden offset from stock corrections
	scheduleStockRebaseMilli: integer("schedule_stock_rebase_milli").notNull().default(0), // Exact thousandth-unit offset across zero-schedule transitions
	lastStockCorrectionAt: integer("last_stock_correction_at", { mode: "timestamp" }), // When stock was last corrected - consumed doses before this don't count
	pillWeightMg: integer("pill_weight_mg"),
	doseUnit: text("dose_unit", { length: 20 }).default("mg"), // Unit for the dose (mg, g, mcg, ml, IU, etc.)
	usageJson: text("usage_json").notNull().default("[]"), // DEPRECATED: Use intakesJson instead
	everyJson: text("every_json").notNull().default("[]"), // DEPRECATED: Use intakesJson instead
	startJson: text("start_json").notNull().default("[]"), // DEPRECATED: Use intakesJson instead
	// New unified intakes structure: [{usage, every, start, takenBy, intakeRemindersEnabled}]
	intakesJson: text("intakes_json").notNull().default("[]"),
	imageUrl: text("image_url"),
	expiryDate: text("expiry_date"),
	notes: text("notes"),
	intakeRemindersEnabled: integer("intake_reminders_enabled", { mode: "boolean" }).notNull().default(false),
	medicationStartDate: text("medication_start_date").notNull().default(""),
	medicationEndDate: text("medication_end_date"),
	autoMarkObsoleteAfterEndDate: integer("auto_mark_obsolete_after_end_date", { mode: "boolean" })
		.notNull()
		.default(true),
	isObsolete: integer("is_obsolete", { mode: "boolean" }).notNull().default(false),
	obsoleteAt: integer("obsolete_at", { mode: "timestamp" }),
	prescriptionEnabled: integer("prescription_enabled", { mode: "boolean" }).notNull().default(false),
	prescriptionAuthorizedRefills: integer("prescription_authorized_refills"),
	prescriptionRemainingRefills: integer("prescription_remaining_refills"),
	prescriptionLowRefillThreshold: integer("prescription_low_refill_threshold").notNull().default(1),
	prescriptionExpiryDate: text("prescription_expiry_date"),
	dismissedUntil: text("dismissed_until"), // ISO date string (e.g. "2026-01-23") - all past doses until this date are dismissed
	updatedAt: integer("updated_at", { mode: "timestamp" }).notNull().default(sql`CURRENT_TIMESTAMP`),
});

// =============================================================================
// User Settings - Per user (email, push, thresholds, language)
// =============================================================================
export const userSettings = sqliteTable("user_settings", {
	id: integer("id").primaryKey({ autoIncrement: true }),
	userId: integer("user_id")
		.notNull()
		.unique()
		.references(() => users.id, { onDelete: "cascade" }),
	// Email notifications
	emailEnabled: integer("email_enabled", { mode: "boolean" }).notNull().default(false),
	notificationEmail: text("notification_email"),
	emailStockReminders: integer("email_stock_reminders", { mode: "boolean" }).notNull().default(true),
	emailIntakeReminders: integer("email_intake_reminders", { mode: "boolean" }).notNull().default(true),
	emailPrescriptionReminders: integer("email_prescription_reminders", { mode: "boolean" }).notNull().default(true),
	// Push notifications (shoutrrr/ntfy)
	shoutrrrEnabled: integer("shoutrrr_enabled", { mode: "boolean" }).notNull().default(false),
	shoutrrrUrl: text("shoutrrr_url"),
	shoutrrrStockReminders: integer("shoutrrr_stock_reminders", { mode: "boolean" }).notNull().default(true),
	shoutrrrIntakeReminders: integer("shoutrrr_intake_reminders", { mode: "boolean" }).notNull().default(true),
	shoutrrrPrescriptionReminders: integer("shoutrrr_prescription_reminders", { mode: "boolean" })
		.notNull()
		.default(true),
	// Reminder settings
	reminderDaysBefore: integer("reminder_days_before").notNull().default(7),
	repeatDailyReminders: integer("repeat_daily_reminders", { mode: "boolean" }).notNull().default(false),
	skipRemindersForTakenDoses: integer("skip_reminders_for_taken_doses", { mode: "boolean" }).notNull().default(false),
	repeatRemindersEnabled: integer("repeat_reminders_enabled", { mode: "boolean" }).notNull().default(false),
	reminderRepeatIntervalMinutes: integer("reminder_repeat_interval_minutes").notNull().default(30),
	maxNaggingReminders: integer("max_nagging_reminders").notNull().default(5),
	// Stock thresholds (days)
	lowStockDays: integer("low_stock_days").notNull().default(30),
	normalStockDays: integer("normal_stock_days").notNull().default(90),
	highStockDays: integer("high_stock_days").notNull().default(180),
	expiryWarningDays: integer("expiry_warning_days").notNull().default(90),
	// UI preferences
	language: text("language", { length: 10 }).notNull().default("en-US"),
	timezone: text("timezone", { length: 64 }).notNull().default(""),
	// Stock calculation mode: "automatic" (schedule-based) or "manual" (only marked doses)
	stockCalculationMode: text("stock_calculation_mode", { length: 20 }).notNull().default("automatic"),
	// Legacy column kept only so existing SQLite files continue to open cleanly after upgrades.
	// Current MedAssist versions no longer read or expose this setting in product flows.
	legacyShareStockStatusCompat: integer("share_stock_status", { mode: "boolean" }).notNull().default(true),
	// Whether shared schedule links also embed the medication overview section
	shareMedicationOverview: integer("share_medication_overview", { mode: "boolean" }).notNull().default(false),
	// UI timeline visibility preferences
	upcomingTodayOnly: integer("upcoming_today_only", { mode: "boolean" }).notNull().default(false),
	shareScheduleTodayOnly: integer("share_schedule_today_only", { mode: "boolean" }).notNull().default(false),
	swapDashboardMainSections: integer("swap_dashboard_main_sections", { mode: "boolean" }).notNull().default(false),
	// Last notification tracking (intake reminders)
	lastAutoEmailSent: text("last_auto_email_sent"),
	lastNotificationType: text("last_notification_type"),
	lastNotificationChannel: text("last_notification_channel"),
	lastReminderMedName: text("last_reminder_med_name"),
	lastReminderTakenBy: text("last_reminder_taken_by"),
	// Last stock reminder tracking (separate from intake)
	lastStockReminderSent: text("last_stock_reminder_sent"),
	lastStockReminderChannel: text("last_stock_reminder_channel"),
	lastStockReminderMedNames: text("last_stock_reminder_med_names"),
	// Last prescription reminder tracking (separate from stock/intake)
	lastPrescriptionReminderSent: text("last_prescription_reminder_sent"),
	lastPrescriptionReminderChannel: text("last_prescription_reminder_channel"),
	lastPrescriptionReminderMedNames: text("last_prescription_reminder_med_names"),
	// Timestamps
	updatedAt: integer("updated_at", { mode: "timestamp" }).notNull().default(sql`CURRENT_TIMESTAMP`),
});

// =============================================================================
// Refresh Tokens - For JWT rotation
// =============================================================================
export const refreshTokens = sqliteTable("refresh_tokens", {
	id: integer("id").primaryKey({ autoIncrement: true }),
	userId: integer("user_id")
		.notNull()
		.references(() => users.id, { onDelete: "cascade" }),
	tokenId: text("token_id", { length: 255 }).notNull().unique(),
	expiresAt: integer("expires_at", { mode: "timestamp" }).notNull(),
	rotatedAt: integer("rotated_at", { mode: "timestamp" }),
	revoked: integer("revoked", { mode: "boolean" }).notNull().default(false),
	createdAt: integer("created_at", { mode: "timestamp" }).notNull().default(sql`CURRENT_TIMESTAMP`),
});

// =============================================================================
// Password Reset Tokens - Hashed, one-time local-password recovery credentials
// =============================================================================
export const passwordResetTokens = sqliteTable(
	"password_reset_tokens",
	{
		id: integer("id").primaryKey({ autoIncrement: true }),
		userId: integer("user_id")
			.notNull()
			.references(() => users.id, { onDelete: "cascade" }),
		tokenHash: text("token_hash", { length: 64 }).notNull().unique(),
		expiresAt: integer("expires_at", { mode: "timestamp" }).notNull(),
		usedAt: integer("used_at", { mode: "timestamp" }),
		createdAt: integer("created_at", { mode: "timestamp" }).notNull().default(sql`CURRENT_TIMESTAMP`),
	},
	(table) => [
		index("password_reset_tokens_user_id_idx").on(table.userId),
		index("password_reset_tokens_expires_at_idx").on(table.expiresAt),
	]
);

// =============================================================================
// API Keys - Personal access tokens for programmatic API access
// =============================================================================
export const apiKeys = sqliteTable("api_keys", {
	id: integer("id").primaryKey({ autoIncrement: true }),
	userId: integer("user_id")
		.notNull()
		.references(() => users.id, { onDelete: "cascade" }),
	name: text("name", { length: 100 }).notNull(),
	keyHash: text("key_hash", { length: 128 }).notNull().unique(),
	tokenPrefix: text("token_prefix", { length: 24 }).notNull().default(""),
	scope: text("scope", { length: 10 }).notNull().default("write"), // 'read' | 'write'
	isActive: integer("is_active", { mode: "boolean" }).notNull().default(true),
	lastUsedAt: integer("last_used_at", { mode: "timestamp" }),
	expiresAt: integer("expires_at", { mode: "timestamp" }),
	createdAt: integer("created_at", { mode: "timestamp" }).notNull().default(sql`CURRENT_TIMESTAMP`),
	updatedAt: integer("updated_at", { mode: "timestamp" }).notNull().default(sql`CURRENT_TIMESTAMP`),
});

// =============================================================================
// Share Tokens - For public schedule sharing by takenBy person
// =============================================================================
export const shareTokens = sqliteTable("share_tokens", {
	id: integer("id").primaryKey({ autoIncrement: true }),
	userId: integer("user_id")
		.notNull()
		.references(() => users.id, { onDelete: "cascade" }),
	token: text("token", { length: 64 }).notNull().unique(),
	takenBy: text("taken_by", { length: 100 }).notNull(),
	scheduleDays: integer("schedule_days").notNull().default(30),
	allowJournalNotes: integer("allow_journal_notes", { mode: "boolean" }).notNull().default(false),
	allowMarkTaken: integer("allow_mark_taken", { mode: "boolean" }).notNull().default(true),
	createdAt: integer("created_at", { mode: "timestamp" }).notNull().default(sql`CURRENT_TIMESTAMP`),
	expiresAt: integer("expires_at", { mode: "timestamp" }), // NULL = never expires
	lastUsedAt: integer("last_used_at", { mode: "timestamp" }),
	revokedAt: integer("revoked_at", { mode: "timestamp" }),
});

// =============================================================================
// Notification Action Groups - Shared action state for reminder notifications
// =============================================================================
export const notificationActionGroups = sqliteTable("notification_action_groups", {
	id: integer("id").primaryKey({ autoIncrement: true }),
	userId: integer("user_id")
		.notNull()
		.references(() => users.id, { onDelete: "cascade" }),
	groupKey: text("group_key", { length: 255 }).notNull().unique(),
	sequenceId: text("sequence_id", { length: 255 }).notNull(),
	ntfyOriginalMessageId: text("ntfy_original_message_id", { length: 255 }).notNull().default(""),
	doseIdsJson: text("dose_ids_json").notNull(),
	title: text("title", { length: 255 }).notNull(),
	message: text("message").notNull(),
	language: text("language", { length: 10 }).notNull().default("en-US"),
	scheduledFor: integer("scheduled_for", { mode: "timestamp" }),
	expiresAt: integer("expires_at", { mode: "timestamp" }).notNull(),
	resolvedAction: text("resolved_action", { length: 20 }),
	resolvedAt: integer("resolved_at", { mode: "timestamp" }),
	createdAt: integer("created_at", { mode: "timestamp" }).notNull().default(sql`CURRENT_TIMESTAMP`),
	updatedAt: integer("updated_at", { mode: "timestamp" }).notNull().default(sql`CURRENT_TIMESTAMP`),
});

// =============================================================================
// Notification Action Tokens - Hashed tokens for public reminder responses
// =============================================================================
export const notificationActionTokens = sqliteTable("notification_action_tokens", {
	id: integer("id").primaryKey({ autoIncrement: true }),
	groupId: integer("group_id")
		.notNull()
		.references(() => notificationActionGroups.id, { onDelete: "cascade" }),
	tokenHash: text("token_hash", { length: 128 }).notNull().unique(),
	kind: text("kind", { length: 20 }).notNull(),
	usedAt: integer("used_at", { mode: "timestamp" }),
	createdAt: integer("created_at", { mode: "timestamp" }).notNull().default(sql`CURRENT_TIMESTAMP`),
});

// =============================================================================
// Dose Tracking - Tracks when doses are marked as taken
// =============================================================================
export const doseTracking = sqliteTable(
	"dose_tracking",
	{
		id: integer("id").primaryKey({ autoIncrement: true }),
		userId: integer("user_id")
			.notNull()
			.references(() => users.id, { onDelete: "cascade" }),
		doseId: text("dose_id", { length: 255 }).notNull(), // e.g. "med-5-1-86400000-1735200000000"
		takenAt: integer("taken_at", { mode: "timestamp" }).notNull().default(sql`(strftime('%s','now'))`),
		markedBy: text("marked_by", { length: 100 }), // null = user, "Daniel" = via share link
		takenSource: text("taken_source", { length: 20 }).notNull().default("manual"), // manual, automatic, or notification
		dismissed: integer("dismissed", { mode: "boolean" }).notNull().default(false), // legacy column: true = intake skipped without stock deduction
	},
	(table) => [uniqueIndex("dose_tracking_user_id_dose_id_unique").on(table.userId, table.doseId)]
);

// =============================================================================
// As-needed Intake Events - Authoritative companion rows for reserved anchors
// =============================================================================
export const asNeededIntakeEvents = sqliteTable(
	"as_needed_intake_events",
	{
		id: integer("id").primaryKey({ autoIncrement: true }),
		eventId: text("event_id", { length: 36 }).notNull(),
		userId: integer("user_id")
			.notNull()
			.references(() => users.id, { onDelete: "cascade" }),
		medicationId: integer("medication_id")
			.notNull()
			.references(() => medications.id, { onDelete: "cascade" }),
		doseTrackingId: integer("dose_tracking_id")
			.notNull()
			.references(() => doseTracking.id, { onDelete: "cascade" }),
		idempotencyKeyHash: text("idempotency_key_hash", { length: 64 }).notNull(),
		requestFingerprint: text("request_fingerprint", { length: 64 }).notNull(),
		occurredAt: integer("occurred_at", { mode: "timestamp" }).notNull(),
		recordedAt: integer("recorded_at", { mode: "timestamp" }).notNull(),
		quantityMilli: integer("quantity_milli").notNull(),
		quantityUnit: text("quantity_unit", { length: 20 }).notNull(),
		personName: text("person_name", { length: 100 }).notNull().default(""),
		source: text("source", { length: 30 }).notNull().default("owner_as_needed"),
		status: text("status", { length: 20 }).notNull().default("active"),
		stockEffectMilli: integer("stock_effect_milli").notNull().default(0),
		stockEffectReason: text("stock_effect_reason", { length: 40 }).notNull().default("applied"),
		stockCutoffAt: integer("stock_cutoff_at").notNull().default(0),
		replacesEventId: integer("replaces_event_id").references((): AnySQLiteColumn => asNeededIntakeEvents.id),
		reversedAt: integer("reversed_at", { mode: "timestamp" }),
		reversalIdempotencyKeyHash: text("reversal_idempotency_key_hash", { length: 64 }),
		revision: integer("revision").notNull().default(1),
		createdAt: integer("created_at", { mode: "timestamp" }).notNull().default(sql`CURRENT_TIMESTAMP`),
		updatedAt: integer("updated_at", { mode: "timestamp" }).notNull().default(sql`CURRENT_TIMESTAMP`),
	},
	(table) => [
		uniqueIndex("as_needed_intake_events_event_id_unique").on(table.eventId),
		uniqueIndex("as_needed_intake_events_anchor_unique").on(table.doseTrackingId),
		uniqueIndex("as_needed_intake_events_owner_key_unique").on(table.userId, table.idempotencyKeyHash),
		uniqueIndex("as_needed_intake_events_owner_reversal_key_unique")
			.on(table.userId, table.reversalIdempotencyKeyHash)
			.where(sql`${table.reversalIdempotencyKeyHash} IS NOT NULL`),
		uniqueIndex("as_needed_intake_events_replacement_unique")
			.on(table.replacesEventId)
			.where(sql`${table.replacesEventId} IS NOT NULL`),
		index("as_needed_intake_events_medication_occurred_idx").on(table.userId, table.medicationId, table.occurredAt),
		index("as_needed_intake_events_owner_status_occurred_idx").on(table.userId, table.status, table.occurredAt),
		check("as_needed_intake_events_quantity_positive", sql`${table.quantityMilli} > 0`),
		check("as_needed_intake_events_effect_nonnegative", sql`${table.stockEffectMilli} >= 0`),
		check("as_needed_intake_events_status_valid", sql`${table.status} IN ('active', 'reversed')`),
		check(
			"as_needed_intake_events_unit_valid",
			sql`${table.quantityUnit} IN ('pills', 'ml', 'puffs', 'injections', 'application')`
		),
		check(
			"as_needed_intake_events_reason_valid",
			sql`${table.stockEffectReason} IN ('applied', 'non_measurable', 'before_correction', 'superseded_by_correction')`
		),
		check(
			"as_needed_intake_events_reversal_state_valid",
			sql`(${table.status} = 'active' AND ${table.reversedAt} IS NULL) OR (${table.status} = 'reversed' AND ${table.reversedAt} IS NOT NULL)`
		),
	]
);

// =============================================================================
// Intake Journal - Optional owner-scoped note for a tracked dose event
// =============================================================================
export const intakeJournal = sqliteTable("intake_journal", {
	id: integer("id").primaryKey({ autoIncrement: true }),
	userId: integer("user_id")
		.notNull()
		.references(() => users.id, { onDelete: "cascade" }),
	doseTrackingId: integer("dose_tracking_id")
		.notNull()
		.unique()
		.references(() => doseTracking.id, { onDelete: "cascade" }),
	medicationId: integer("medication_id")
		.notNull()
		.references(() => medications.id, { onDelete: "cascade" }),
	scheduledFor: integer("scheduled_for", { mode: "timestamp" }).notNull(),
	mood: text("mood", { length: 20 }).notNull().default(""),
	note: text("note").notNull(),
	createdAt: integer("created_at", { mode: "timestamp" }).notNull().default(sql`CURRENT_TIMESTAMP`),
	updatedAt: integer("updated_at", { mode: "timestamp" }).notNull().default(sql`CURRENT_TIMESTAMP`),
});

// =============================================================================
// Refill History - Tracks when medication stock was refilled
// =============================================================================
export const refillHistory = sqliteTable(
	"refill_history",
	{
		id: integer("id").primaryKey({ autoIncrement: true }),
		medicationId: integer("medication_id")
			.notNull()
			.references(() => medications.id, { onDelete: "cascade" }),
		userId: integer("user_id")
			.notNull()
			.references(() => users.id, { onDelete: "cascade" }),
		packsAdded: integer("packs_added").notNull().default(0),
		loosePillsAdded: integer("loose_pills_added").notNull().default(0),
		usedPrescription: integer("used_prescription", { mode: "boolean" }).notNull().default(false),
		refillDate: integer("refill_date", { mode: "timestamp" }).notNull().default(sql`(strftime('%s','now'))`),
		// Optional replay protection. All three stay NULL for refills recorded without an Idempotency-Key and for
		// rows that predate the column, so those rows are never matched by a retry. Only the key's hash is stored.
		idempotencyKeyHash: text("idempotency_key_hash", { length: 64 }),
		requestFingerprint: text("request_fingerprint", { length: 64 }),
		// JSON of the response the first request returned, so a retry gets the same stock figures instead of
		// numbers recomputed from a medication that may have changed since.
		idempotencyResponse: text("idempotency_response"),
	},
	(table) => [
		uniqueIndex("refill_history_owner_medication_key_unique")
			.on(table.userId, table.medicationId, table.idempotencyKeyHash)
			.where(sql`${table.idempotencyKeyHash} IS NOT NULL`),
	]
);
