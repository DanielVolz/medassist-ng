import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createClient } from "@libsql/client";
import { drizzle } from "drizzle-orm/libsql";
import { migrate } from "drizzle-orm/libsql/migrator";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Import utility functions from db-utils (no side effects, unlike client.ts which initializes the DB)
import {
	buildDbUrl,
	ensureDataDirectory,
	ensureDefaultUser,
	getDataDir,
	getDbPaths,
	repairTrailingHyphenDoseIds,
	runAlterMigrations,
	runDrizzleMigrations,
} from "../db/db-utils.js";

// Import the exported utility functions from migrate.ts
import { executeMigration, getStatementPreview, splitSQLStatements } from "../db/migrate.js";
import { doseTracking, medications } from "../db/schema.js";
import { computeMedicationCurrentStock } from "../services/current-stock.js";

// Get migrations folder path
const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const migrationsFolder = resolve(__dirname, "../../drizzle");

it("preserves a manually taken dose and its stock effect when reopening a database in another timezone", async () => {
	const directory = mkdtempSync(resolve(tmpdir(), "medassist-dose-restart-"));
	const url = `file:${resolve(directory, "medassist-ng.db")}`;
	// The browser's midnight is five hours later than the server's.
	const browserMidnight = new Date(2025, 0, 15, 5).getTime();
	const doseId = `1-0-${browserMidnight}`;
	vi.stubEnv("DATA_DIR", directory);
	try {
		const seed = createClient({ url });
		try {
			await migrate(drizzle(seed), { migrationsFolder });
			await seed.execute("INSERT INTO users (id, username, auth_provider) VALUES (1, 'restart-user', 'local')");
			await seed.execute({
				sql: `INSERT INTO medications (id, user_id, name, package_type, medication_form, loose_tablets, intakes_json)
				      VALUES (1, 1, 'Test Medication', 'bottle', 'tablet', 10, ?)`,
				args: [JSON.stringify([{ usage: 1, every: 1, start: "2025-01-14T08:00:00" }])],
			});
			await seed.execute({
				sql: "INSERT INTO dose_tracking (user_id, dose_id, taken_at) VALUES (1, ?, ?)",
				args: [doseId, browserMidnight / 1000 + 8 * 3600],
			});
		} finally {
			seed.close();
		}

		const { db, migrationsReady } = await import("../db/client.js");
		try {
			await migrationsReady;
			const [medication] = await db.select().from(medications);
			const doses = await db.select().from(doseTracking);
			expect(doses).toMatchObject([{ doseId, takenSource: "manual", dismissed: false }]);
			expect(computeMedicationCurrentStock({ medication, doses, stockCalculationMode: "manual" })).toBe(9);
		} finally {
			db.$client.close();
		}
	} finally {
		vi.unstubAllEnvs();
		rmSync(directory, { recursive: true, force: true });
	}
});

it("applies the refill idempotency migration to a database created before it without touching existing rows", async () => {
	const directory = mkdtempSync(resolve(tmpdir(), "medassist-refill-idempotency-upgrade-"));
	const previousMigrations = resolve(directory, "previous");
	const client = createClient({ url: `file:${resolve(directory, "medassist-ng.db")}` });
	try {
		cpSync(migrationsFolder, previousMigrations, { recursive: true });
		const journalPath = resolve(previousMigrations, "meta/_journal.json");
		const journal = JSON.parse(readFileSync(journalPath, "utf8"));
		journal.entries = journal.entries.filter(
			(entry: { tag: string }) => entry.tag !== "0025_add_refill_idempotency_key"
		);
		writeFileSync(journalPath, JSON.stringify(journal));
		const database = drizzle(client);
		await migrate(database, { migrationsFolder: previousMigrations });
		const before = await client.execute("PRAGMA table_info(refill_history)");
		expect(before.rows.map((column) => column.name)).not.toContain("idempotency_key_hash");
		await client.execute("INSERT INTO users (id, username) VALUES (1, 'refill-upgrade-user')");
		await client.execute("INSERT INTO medications (id, user_id, name) VALUES (1, 1, 'Existing medication')");
		await client.execute("INSERT INTO refill_history (medication_id, user_id, packs_added) VALUES (1, 1, 3)");

		await migrate(database, { migrationsFolder });

		const rows = await client.execute(
			"SELECT packs_added, idempotency_key_hash, request_fingerprint, idempotency_response FROM refill_history"
		);
		expect(rows.rows).toEqual([
			{ packs_added: 3, idempotency_key_hash: null, request_fingerprint: null, idempotency_response: null },
		]);
		const index = await client.execute(
			"SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'refill_history_owner_medication_key_unique'"
		);
		expect(String(index.rows[0]?.sql)).toContain("WHERE");
		expect((await runAlterMigrations(client)).errors).toEqual([]);
	} finally {
		client.close();
		rmSync(directory, { recursive: true, force: true });
	}
});

describe("Migration Script Utilities", () => {
	describe("executeMigration", () => {
		let client: ReturnType<typeof createClient>;

		beforeEach(() => {
			client = createClient({ url: ":memory:" });
		});

		it("should execute all migrations successfully", async () => {
			const result = await executeMigration(client);
			expect(result.success).toBe(true);
			expect(result.executed).toBeGreaterThan(0);
			expect(result.errors).toHaveLength(0);
		});

		it("should create all tables", async () => {
			await executeMigration(client);

			const tables = await client.execute(
				"SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '__drizzle%' ORDER BY name"
			);

			const tableNames = tables.rows.map((r) => r.name);
			expect(tableNames).toContain("users");
			expect(tableNames).toContain("medications");
			expect(tableNames).toContain("user_settings");
			expect(tableNames).toContain("refresh_tokens");
			expect(tableNames).toContain("share_tokens");
			expect(tableNames).toContain("dose_tracking");
			expect(tableNames).toContain("refill_history");
		});

		it("should be idempotent", async () => {
			await executeMigration(client);
			const result = await executeMigration(client);
			expect(result.success).toBe(true);
		});

		it("should allow inserting data after migration", async () => {
			await executeMigration(client);

			await client.execute("INSERT INTO users (username) VALUES ('testuser')");
			const result = await client.execute("SELECT * FROM users");
			expect(result.rows).toHaveLength(1);
		});
	});

	describe("splitSQLStatements", () => {
		it("should split SQL by semicolons", () => {
			const sql = "SELECT 1; SELECT 2; SELECT 3;";
			const statements = splitSQLStatements(sql);
			expect(statements).toHaveLength(3);
		});

		it("should filter out empty statements", () => {
			const sql = "SELECT 1;; ; SELECT 2;";
			const statements = splitSQLStatements(sql);
			expect(statements).toHaveLength(2);
		});

		it("should handle statements without trailing semicolon", () => {
			const sql = "SELECT 1; SELECT 2";
			const statements = splitSQLStatements(sql);
			expect(statements).toHaveLength(2);
		});

		it("should preserve whitespace within statements", () => {
			const sql = "CREATE TABLE test (\n  id INTEGER\n);";
			const statements = splitSQLStatements(sql);
			expect(statements[0]).toContain("\n");
		});
	});

	describe("getStatementPreview", () => {
		it("should return full string if shorter than maxLength", () => {
			const preview = getStatementPreview("SELECT 1", 50);
			expect(preview).toBe("SELECT 1");
		});

		it("should truncate and add ellipsis if longer than maxLength", () => {
			const preview = getStatementPreview("SELECT * FROM very_long_table_name WHERE condition = true", 20);
			expect(preview).toBe("SELECT * FROM very_l...");
			expect(preview.length).toBe(23); // 20 + "..."
		});

		it("should use default maxLength of 50", () => {
			const longStmt = "A".repeat(100);
			const preview = getStatementPreview(longStmt);
			expect(preview).toBe(`${"A".repeat(50)}...`);
		});

		it("should trim whitespace", () => {
			const preview = getStatementPreview("  SELECT 1  ", 50);
			expect(preview).toBe("SELECT 1");
		});

		it("should handle CREATE TABLE statements", () => {
			const stmt = "CREATE TABLE IF NOT EXISTS users (id integer PRIMARY KEY)";
			const preview = getStatementPreview(stmt, 30);
			expect(preview).toBe("CREATE TABLE IF NOT EXISTS use...");
		});
	});
});

describe("Database Client Utilities", () => {
	describe("buildDbUrl", () => {
		it("should build a file:// URL from path", () => {
			const url = buildDbUrl("/path/to/db.sqlite");
			expect(url).toBe("file:/path/to/db.sqlite");
		});

		it("should handle relative paths", () => {
			const url = buildDbUrl("./data/test.db");
			expect(url).toBe("file:./data/test.db");
		});
	});

	describe("getDataDir", () => {
		const originalDataDir = process.env.DATA_DIR;

		afterEach(() => {
			if (originalDataDir === undefined) {
				delete process.env.DATA_DIR;
			} else {
				process.env.DATA_DIR = originalDataDir;
			}
		});

		it("should use DATA_DIR env var when set (Docker)", () => {
			process.env.DATA_DIR = "/app/data";
			expect(getDataDir()).toBe("/app/data");
		});

		it("should resolve relative DATA_DIR to absolute", () => {
			process.env.DATA_DIR = "../data";
			const result = getDataDir();
			expect(result).not.toContain("..");
			expect(result).toMatch(/\/data$/);
		});

		it("should detect monorepo and use ../data when in backend/ subdir", () => {
			delete process.env.DATA_DIR;
			// Tests run from backend/ which has ../docker-compose.yml
			const result = getDataDir();
			// Should resolve to the project root's data/ folder, not backend/data/
			expect(result).toMatch(/\/data$/);
			expect(result).not.toMatch(/backend\/data$/);
		});

		it("should fall back to cwd/data when not in monorepo", () => {
			delete process.env.DATA_DIR;
			// Use a directory that has no ../docker-compose.yml
			expect(getDataDir("/tmp")).toBe("/tmp/data");
		});

		it("should prefer DATA_DIR over monorepo detection", () => {
			process.env.DATA_DIR = "/override/data";
			expect(getDataDir("/app")).toBe("/override/data");
		});
	});

	describe("getDbPaths", () => {
		const originalDataDir = process.env.DATA_DIR;

		afterEach(() => {
			if (originalDataDir === undefined) {
				delete process.env.DATA_DIR;
			} else {
				process.env.DATA_DIR = originalDataDir;
			}
		});

		it("should return correct paths with DATA_DIR set", () => {
			process.env.DATA_DIR = "/app/data";
			const paths = getDbPaths("/app");
			expect(paths.dataDir).toBe("/app/data");
			expect(paths.dbPath).toBe("/app/data/medassist-ng.db");
			expect(paths.url).toBe("file:/app/data/medassist-ng.db");
		});

		it("should return correct paths without DATA_DIR in non-monorepo dir", () => {
			delete process.env.DATA_DIR;
			const paths = getDbPaths("/tmp");
			expect(paths.dataDir).toBe("/tmp/data");
			expect(paths.dbPath).toBe("/tmp/data/medassist-ng.db");
		});

		it("should use process.cwd() by default", () => {
			delete process.env.DATA_DIR;
			const paths = getDbPaths();
			expect(paths.dataDir).toContain("data");
			expect(paths.dbPath).toContain("medassist-ng.db");
		});
	});

	describe("ensureDataDirectory", () => {
		const testDir = resolve(tmpdir(), `test-data-dir-${Date.now()}`);

		afterEach(() => {
			try {
				if (existsSync(testDir)) {
					rmSync(testDir, { recursive: true, force: true });
				}
			} catch {
				// ignore cleanup errors
			}
		});

		it("should create directory if it does not exist", () => {
			const result = ensureDataDirectory(testDir);
			expect(result.success).toBe(true);
			expect(existsSync(testDir)).toBe(true);
		});

		it("should succeed if directory already exists", () => {
			mkdirSync(testDir, { recursive: true });
			const result = ensureDataDirectory(testDir);
			expect(result.success).toBe(true);
		});

		it("should not leave .write-test residue", () => {
			const result = ensureDataDirectory(testDir);
			expect(result.success).toBe(true);
			expect(existsSync(resolve(testDir, ".write-test"))).toBe(false);
		});

		it("should return error for invalid path", () => {
			// Try to create in a path that can't exist
			const result = ensureDataDirectory("/nonexistent/root/path/that/cannot/exist");
			expect(result.success).toBe(false);
			expect(result.error).toBeDefined();
		});
	});

	describe("runDrizzleMigrations", () => {
		let client: ReturnType<typeof createClient>;

		beforeEach(() => {
			client = createClient({ url: ":memory:" });
		});

		it("should create all tables successfully", async () => {
			const db = drizzle(client);
			const result = await runDrizzleMigrations(db);
			expect(result.success).toBe(true);
		});

		it("should be idempotent (run twice without errors)", async () => {
			const db = drizzle(client);
			await runDrizzleMigrations(db);
			const result = await runDrizzleMigrations(db);
			expect(result.success).toBe(true);
		});

		it("should create all 7 tables", async () => {
			const db = drizzle(client);
			await runDrizzleMigrations(db);

			const tables = await client.execute(
				"SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '__drizzle%' ORDER BY name"
			);

			const tableNames = tables.rows.map((r) => r.name);
			expect(tableNames).toContain("users");
			expect(tableNames).toContain("medications");
			expect(tableNames).toContain("user_settings");
			expect(tableNames).toContain("refresh_tokens");
			expect(tableNames).toContain("share_tokens");
			expect(tableNames).toContain("dose_tracking");
			expect(tableNames).toContain("refill_history");
		});
	});

	describe("runAlterMigrations", () => {
		let client: ReturnType<typeof createClient>;

		beforeEach(async () => {
			client = createClient({ url: ":memory:" });
			const db = drizzle(client);
			await migrate(db, { migrationsFolder });
		});

		it("should run without errors on a fresh database", async () => {
			const result = await runAlterMigrations(client);
			expect(result.success).toBe(true);
			expect(result.errors).toHaveLength(0);
		});

		it("adds an empty provider picture to legacy SQLite rows without changing local avatars", async () => {
			await client.execute("ALTER TABLE users DROP COLUMN oidc_picture_url");
			await client.execute("INSERT INTO users (username, avatar_url) VALUES ('picture-fixture', 'local.webp')");
			const result = await runAlterMigrations(client);
			expect(result).toEqual({ success: true, errors: [] });
			const columns = await client.execute("PRAGMA table_info(users)");
			expect(columns.rows.find((column) => column.name === "oidc_picture_url")).toMatchObject({
				notnull: 1,
				dflt_value: "''",
			});
			const rows = await client.execute("SELECT avatar_url, oidc_picture_url FROM users");
			expect(rows.rows).toEqual([{ avatar_url: "local.webp", oidc_picture_url: "" }]);
			expect((await runAlterMigrations(client)).success).toBe(true);
		});

		it("adds the refill idempotency columns and index to a legacy database and keeps old rows unkeyed", async () => {
			await client.execute("DROP INDEX refill_history_owner_medication_key_unique");
			for (const column of ["idempotency_key_hash", "request_fingerprint", "idempotency_response"]) {
				await client.execute(`ALTER TABLE refill_history DROP COLUMN ${column}`);
			}
			await client.execute("INSERT INTO users (id, username) VALUES (1, 'refill-legacy-user')");
			await client.execute("INSERT INTO medications (id, user_id, name) VALUES (1, 1, 'Legacy medication')");
			await client.execute(
				"INSERT INTO refill_history (medication_id, user_id, packs_added) VALUES (1, 1, 1), (1, 1, 2)"
			);

			const result = await runAlterMigrations(client);

			expect(result).toEqual({ success: true, errors: [] });
			const columns = await client.execute("PRAGMA table_info(refill_history)");
			for (const name of ["idempotency_key_hash", "request_fingerprint", "idempotency_response"]) {
				expect(columns.rows.find((column) => column.name === name)).toMatchObject({ notnull: 0, dflt_value: null });
			}
			const rows = await client.execute(
				"SELECT packs_added, idempotency_key_hash, request_fingerprint, idempotency_response FROM refill_history ORDER BY id"
			);
			expect(rows.rows.map((row) => [row.packs_added, row.idempotency_key_hash, row.request_fingerprint])).toEqual([
				[1, null, null],
				[2, null, null],
			]);
			await client.execute(
				"INSERT INTO refill_history (medication_id, user_id, packs_added, idempotency_key_hash) VALUES (1, 1, 1, 'hash')"
			);
			await expect(
				client.execute(
					"INSERT INTO refill_history (medication_id, user_id, packs_added, idempotency_key_hash) VALUES (1, 1, 1, 'hash')"
				)
			).rejects.toThrow(/UNIQUE constraint failed/);
			expect((await runAlterMigrations(client)).success).toBe(true);
		});

		it("keeps the schedule stock rebase column backward-compatible", async () => {
			const result = await runAlterMigrations(client);
			expect(result.success).toBe(true);

			const columns = await client.execute("PRAGMA table_info(medications)");
			const rebaseColumn = columns.rows.find((column) => column.name === "schedule_stock_rebase_milli");
			expect(rebaseColumn).toMatchObject({ notnull: 1, dflt_value: "0" });
		});

		it("should be idempotent", async () => {
			await runAlterMigrations(client);
			const result = await runAlterMigrations(client);
			expect(result.success).toBe(true);
		});

		it("normalizes legacy app languages in persisted settings and notification actions", async () => {
			await runAlterMigrations(client);
			await client.execute("INSERT INTO users (id, username) VALUES (1, 'locale-migration-user')");
			await client.execute({
				sql: "INSERT INTO user_settings (user_id, language) VALUES (?, ?)",
				args: [1, "de"],
			});
			await client.execute({
				sql: `INSERT INTO notification_action_groups
					(user_id, group_key, sequence_id, dose_ids_json, title, message, language, expires_at)
					VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
				args: [1, "locale-group", "locale-sequence", "[]", "Title", "Message", "en", 1],
			});

			const result = await runAlterMigrations(client);

			expect(result.success).toBe(true);
			expect(result.errors).toHaveLength(0);
			const settings = await client.execute("SELECT language FROM user_settings WHERE user_id = 1");
			const actions = await client.execute(
				"SELECT language FROM notification_action_groups WHERE group_key = 'locale-group'"
			);
			expect(settings.rows[0].language).toBe("de-DE");
			expect(actions.rows[0].language).toBe("en-US");
		});
	});

	describe("ensureDefaultUser", () => {
		let client: ReturnType<typeof createClient>;

		beforeEach(async () => {
			client = createClient({ url: ":memory:" });
			const db = drizzle(client);
			await migrate(db, { migrationsFolder });
		});

		it("should create default user when auth is disabled", async () => {
			const created = await ensureDefaultUser(client, false);
			expect(created).toBe(true);

			const result = await client.execute("SELECT * FROM users WHERE id = 1");
			expect(result.rows).toHaveLength(1);
			expect(result.rows[0].username).toBe("default");
			expect(result.rows[0].auth_provider).toBe("local");
		});

		it("should not create user when auth is enabled", async () => {
			const created = await ensureDefaultUser(client, true);
			expect(created).toBe(false);

			const result = await client.execute("SELECT * FROM users WHERE id = 1");
			expect(result.rows).toHaveLength(0);
		});

		it("should not duplicate user if already exists", async () => {
			// First call creates the user
			await ensureDefaultUser(client, false);

			// Second call should not create again
			const created = await ensureDefaultUser(client, false);
			expect(created).toBe(false);

			// Should still have only one user
			const result = await client.execute("SELECT * FROM users");
			expect(result.rows).toHaveLength(1);
		});
	});
});

describe("Database Client", () => {
	describe("In-Memory Database Creation", () => {
		it("should create an in-memory SQLite client", () => {
			const client = createClient({ url: ":memory:" });
			expect(client).toBeDefined();
		});

		it("should create a drizzle instance from client", () => {
			const client = createClient({ url: ":memory:" });
			const db = drizzle(client);
			expect(db).toBeDefined();
		});

		it("should execute SQL statements", async () => {
			const client = createClient({ url: ":memory:" });

			// Create a simple test table
			await client.execute(`
        CREATE TABLE IF NOT EXISTS test_table (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          name TEXT NOT NULL
        )
      `);

			// Insert a row
			await client.execute("INSERT INTO test_table (name) VALUES ('test')");

			// Query the row
			const result = await client.execute("SELECT * FROM test_table");
			expect(result.rows).toHaveLength(1);
			expect(result.rows[0].name).toBe("test");
		});
	});

	describe("Table Schema via Drizzle Migrations", () => {
		let client: ReturnType<typeof createClient>;

		beforeEach(async () => {
			client = createClient({ url: ":memory:" });
			const db = drizzle(client);
			await migrate(db, { migrationsFolder });
		});

		it("should have users table with correct columns", async () => {
			const columns = await client.execute("PRAGMA table_info(users)");
			const columnNames = columns.rows.map((r) => r.name);

			expect(columnNames).toContain("id");
			expect(columnNames).toContain("username");
			expect(columnNames).toContain("password_hash");
			expect(columnNames).toContain("auth_provider");
		});

		it("should have medications table with correct columns", async () => {
			const columns = await client.execute("PRAGMA table_info(medications)");
			const columnNames = columns.rows.map((r) => r.name);

			expect(columnNames).toContain("id");
			expect(columnNames).toContain("user_id");
			expect(columnNames).toContain("name");
			expect(columnNames).toContain("taken_by_json");
			expect(columnNames).toContain("pack_count");
			expect(columnNames).toContain("usage_json");
		});

		it("should have user_settings table with correct columns", async () => {
			const columns = await client.execute("PRAGMA table_info(user_settings)");
			const columnNames = columns.rows.map((r) => r.name);

			expect(columnNames).toContain("id");
			expect(columnNames).toContain("user_id");
			expect(columnNames).toContain("email_enabled");
			expect(columnNames).toContain("language");
			expect(columnNames).toContain("stock_calculation_mode");
		});

		it("should have refresh_tokens table", async () => {
			const columns = await client.execute("PRAGMA table_info(refresh_tokens)");
			const columnNames = columns.rows.map((r) => r.name);

			expect(columnNames).toContain("id");
			expect(columnNames).toContain("user_id");
			expect(columnNames).toContain("token_id");
		});

		it("should have share_tokens table", async () => {
			const columns = await client.execute("PRAGMA table_info(share_tokens)");
			const columnNames = columns.rows.map((r) => r.name);

			expect(columnNames).toContain("id");
			expect(columnNames).toContain("token");
			expect(columnNames).toContain("taken_by");
			expect(columnNames).toContain("allow_mark_taken");
			expect(columnNames).toContain("last_used_at");
			expect(columnNames).toContain("revoked_at");
		});

		it("should have dose_tracking table", async () => {
			const columns = await client.execute("PRAGMA table_info(dose_tracking)");
			const columnNames = columns.rows.map((r) => r.name);

			expect(columnNames).toContain("id");
			expect(columnNames).toContain("dose_id");
			expect(columnNames).toContain("marked_by");
		});

		it("should have refill_history table", async () => {
			const columns = await client.execute("PRAGMA table_info(refill_history)");
			const columnNames = columns.rows.map((r) => r.name);

			expect(columnNames).toContain("id");
			expect(columnNames).toContain("medication_id");
			expect(columnNames).toContain("packs_added");
			expect(columnNames).toContain("loose_pills_added");
		});

		it("should have intake_journal mood column with an empty default", async () => {
			const columns = await client.execute("PRAGMA table_info(intake_journal)");
			const moodColumn = columns.rows.find((r) => r.name === "mood");

			expect(moodColumn).toBeDefined();
			expect(moodColumn).toEqual(expect.objectContaining({ notnull: 1, dflt_value: "''" }));
		});
	});

	describe("Default Values", () => {
		let client: ReturnType<typeof createClient>;

		beforeEach(async () => {
			client = createClient({ url: ":memory:" });
			const db = drizzle(client);
			await migrate(db, { migrationsFolder });
		});

		it("should use default values for auth_provider", async () => {
			await client.execute("INSERT INTO users (username) VALUES ('testuser')");

			const result = await client.execute("SELECT auth_provider FROM users WHERE username = 'testuser'");
			expect(result.rows[0].auth_provider).toBe("local");
		});

		it("should use default values for is_active", async () => {
			await client.execute("INSERT INTO users (username) VALUES ('testuser')");

			const result = await client.execute("SELECT is_active FROM users WHERE username = 'testuser'");
			// SQLite stores booleans as integers
			expect(result.rows[0].is_active).toBeTruthy();
		});
	});

	describe("User Settings Defaults", () => {
		let client: ReturnType<typeof createClient>;

		beforeEach(async () => {
			client = createClient({ url: ":memory:" });
			const db = drizzle(client);
			await migrate(db, { migrationsFolder });
			await client.execute("INSERT INTO users (username) VALUES ('testuser')");
		});

		it("should use default notification settings", async () => {
			await client.execute("INSERT INTO user_settings (user_id) VALUES (1)");

			const result = await client.execute("SELECT * FROM user_settings WHERE user_id = 1");
			// SQLite stores booleans as integers (false = 0)
			expect(result.rows[0].email_enabled).toBeFalsy();
			expect(result.rows[0].shoutrrr_enabled).toBeFalsy();
		});

		it("should use default stock threshold settings", async () => {
			await client.execute("INSERT INTO user_settings (user_id) VALUES (1)");

			const result = await client.execute("SELECT * FROM user_settings WHERE user_id = 1");
			expect(result.rows[0].low_stock_days).toBe(30);
			expect(result.rows[0].normal_stock_days).toBe(90);
			expect(result.rows[0].high_stock_days).toBe(180);
		});

		it("should use default language (en)", async () => {
			await client.execute("INSERT INTO user_settings (user_id) VALUES (1)");

			const result = await client.execute("SELECT language FROM user_settings WHERE user_id = 1");
			expect(result.rows[0].language).toBe("en");
		});

		it("should use default stock_calculation_mode (automatic)", async () => {
			await client.execute("INSERT INTO user_settings (user_id) VALUES (1)");

			const result = await client.execute("SELECT stock_calculation_mode FROM user_settings WHERE user_id = 1");
			expect(result.rows[0].stock_calculation_mode).toBe("automatic");
		});

		it("should use default reminder_days_before (7)", async () => {
			await client.execute("INSERT INTO user_settings (user_id) VALUES (1)");

			const result = await client.execute("SELECT reminder_days_before FROM user_settings WHERE user_id = 1");
			expect(result.rows[0].reminder_days_before).toBe(7);
		});
	});

	describe("Medication Defaults", () => {
		let client: ReturnType<typeof createClient>;

		beforeEach(async () => {
			client = createClient({ url: ":memory:" });
			const db = drizzle(client);
			await migrate(db, { migrationsFolder });
			await client.execute("INSERT INTO users (username) VALUES ('testuser')");
		});

		it("should use default inventory values", async () => {
			await client.execute("INSERT INTO medications (user_id, name) VALUES (1, 'Test Med')");

			const result = await client.execute("SELECT * FROM medications WHERE name = 'Test Med'");
			expect(result.rows[0].pack_count).toBe(1);
			expect(result.rows[0].blisters_per_pack).toBe(1);
			expect(result.rows[0].pills_per_blister).toBe(1);
			expect(result.rows[0].loose_tablets).toBe(0);
		});

		it("should use default JSON arrays for schedules", async () => {
			await client.execute("INSERT INTO medications (user_id, name) VALUES (1, 'Test Med')");

			const result = await client.execute("SELECT * FROM medications WHERE name = 'Test Med'");
			expect(result.rows[0].taken_by_json).toBe("[]");
			expect(result.rows[0].usage_json).toBe("[]");
			expect(result.rows[0].every_json).toBe("[]");
			expect(result.rows[0].start_json).toBe("[]");
		});

		it("should default intake_reminders_enabled to false", async () => {
			await client.execute("INSERT INTO medications (user_id, name) VALUES (1, 'Test Med')");

			const result = await client.execute("SELECT intake_reminders_enabled FROM medications WHERE name = 'Test Med'");
			expect(result.rows[0].intake_reminders_enabled).toBeFalsy();
		});
	});

	describe("Foreign Key Constraints", () => {
		let client: ReturnType<typeof createClient>;

		beforeEach(async () => {
			client = createClient({ url: ":memory:" });
			// Enable foreign keys
			await client.execute("PRAGMA foreign_keys = ON");
			const db = drizzle(client);
			await migrate(db, { migrationsFolder });
		});

		it("should cascade delete medications when user is deleted", async () => {
			await client.execute("INSERT INTO users (username) VALUES ('testuser')");
			await client.execute("INSERT INTO medications (user_id, name) VALUES (1, 'Med1')");
			await client.execute("INSERT INTO medications (user_id, name) VALUES (1, 'Med2')");

			// Verify medications exist
			let meds = await client.execute("SELECT * FROM medications");
			expect(meds.rows).toHaveLength(2);

			// Delete user
			await client.execute("DELETE FROM users WHERE id = 1");

			// Medications should be deleted too
			meds = await client.execute("SELECT * FROM medications");
			expect(meds.rows).toHaveLength(0);
		});
	});

	describe("Unique Constraints", () => {
		let client: ReturnType<typeof createClient>;

		beforeEach(async () => {
			client = createClient({ url: ":memory:" });
			const db = drizzle(client);
			await migrate(db, { migrationsFolder });
		});

		it("should enforce unique constraint on username", async () => {
			await client.execute("INSERT INTO users (username) VALUES ('testuser')");

			await expect(client.execute("INSERT INTO users (username) VALUES ('testuser')")).rejects.toThrow();
		});

		it("should enforce unique constraint on refresh token_id", async () => {
			await client.execute("INSERT INTO users (username) VALUES ('testuser')");
			await client.execute(
				"INSERT INTO refresh_tokens (user_id, token_id, expires_at) VALUES (1, 'token123', 1735689600)"
			);

			await expect(
				client.execute("INSERT INTO refresh_tokens (user_id, token_id, expires_at) VALUES (1, 'token123', 1735689600)")
			).rejects.toThrow();
		});
	});

	describe("Default User Creation (Auth Disabled)", () => {
		let client: ReturnType<typeof createClient>;

		beforeEach(async () => {
			client = createClient({ url: ":memory:" });
			const db = drizzle(client);
			await migrate(db, { migrationsFolder });
		});

		it("should be able to create a default user with ID 1", async () => {
			// This mimics the auth-disabled mode behavior
			const result = await client.execute("SELECT id FROM users WHERE id = 1");

			if (result.rows.length === 0) {
				await client.execute("INSERT INTO users (id, username, auth_provider) VALUES (1, 'default', 'local')");
			}

			const user = await client.execute("SELECT * FROM users WHERE id = 1");
			expect(user.rows).toHaveLength(1);
			expect(user.rows[0].username).toBe("default");
			expect(user.rows[0].auth_provider).toBe("local");
		});

		it("should not duplicate default user if already exists", async () => {
			await client.execute("INSERT INTO users (id, username, auth_provider) VALUES (1, 'default', 'local')");

			// Check if exists before insert (mimics runtime behavior)
			const result = await client.execute("SELECT id FROM users WHERE id = 1");

			if (result.rows.length === 0) {
				await client.execute("INSERT INTO users (id, username, auth_provider) VALUES (1, 'default', 'local')");
			}

			// Should still have only one user
			const users = await client.execute("SELECT * FROM users");
			expect(users.rows).toHaveLength(1);
		});
	});

	describe("repairTrailingHyphenDoseIds", () => {
		let client: ReturnType<typeof createClient>;

		beforeEach(async () => {
			client = createClient({ url: ":memory:" });
			const db = drizzle(client);
			await migrate(db, { migrationsFolder });
			await client.execute("INSERT INTO users (id, username, auth_provider) VALUES (1, 'testuser', 'local')");
		});

		it("should return 0 repairs when no dose IDs have trailing hyphens", async () => {
			const ts = new Date(2025, 9, 17).getTime();
			await client.execute({
				sql: "INSERT INTO dose_tracking (user_id, dose_id) VALUES (1, ?)",
				args: [`1-0-${ts}`],
			});

			const result = await repairTrailingHyphenDoseIds(client);
			expect(result.repaired).toBe(0);
			expect(result.errors).toHaveLength(0);
		});

		it("should strip trailing hyphen from dose IDs", async () => {
			const ts = new Date(2025, 9, 17).getTime();
			await client.execute({
				sql: "INSERT INTO dose_tracking (user_id, dose_id) VALUES (1, ?)",
				args: [`1-0-${ts}-`],
			});

			const result = await repairTrailingHyphenDoseIds(client);
			expect(result.repaired).toBe(1);
			expect(result.errors).toHaveLength(0);

			const doses = await client.execute("SELECT dose_id FROM dose_tracking");
			expect(doses.rows[0].dose_id).toBe(`1-0-${ts}`);
		});

		it("should not modify dose IDs with valid person suffixes", async () => {
			const ts = new Date(2025, 9, 17).getTime();
			await client.execute({
				sql: "INSERT INTO dose_tracking (user_id, dose_id) VALUES (1, ?)",
				args: [`1-0-${ts}-Alice`],
			});

			const result = await repairTrailingHyphenDoseIds(client);
			expect(result.repaired).toBe(0);

			const doses = await client.execute("SELECT dose_id FROM dose_tracking");
			expect(doses.rows[0].dose_id).toBe(`1-0-${ts}-Alice`);
		});

		it("should handle multiple trailing hyphens", async () => {
			const ts = new Date(2025, 9, 17).getTime();
			await client.execute({
				sql: "INSERT INTO dose_tracking (user_id, dose_id) VALUES (1, ?)",
				args: [`1-0-${ts}--`],
			});

			const result = await repairTrailingHyphenDoseIds(client);
			expect(result.repaired).toBe(1);

			const doses = await client.execute("SELECT dose_id FROM dose_tracking");
			expect(doses.rows[0].dose_id).toBe(`1-0-${ts}`);
		});

		it("should repair multiple affected rows at once", async () => {
			const ts1 = new Date(2025, 9, 17).getTime();
			const ts2 = new Date(2025, 9, 24).getTime();
			const ts3 = new Date(2025, 9, 31).getTime();
			await client.execute({
				sql: "INSERT INTO dose_tracking (user_id, dose_id) VALUES (1, ?), (1, ?), (1, ?)",
				args: [`1-0-${ts1}-`, `2-0-${ts2}-`, `1-0-${ts3}`],
			});

			const result = await repairTrailingHyphenDoseIds(client);
			expect(result.repaired).toBe(2); // Only 2 had trailing hyphens
			expect(result.errors).toHaveLength(0);

			const doses = await client.execute("SELECT dose_id FROM dose_tracking ORDER BY dose_id");
			const ids = doses.rows.map((r) => r.dose_id);
			expect(ids).toContain(`1-0-${ts1}`);
			expect(ids).toContain(`2-0-${ts2}`);
			expect(ids).toContain(`1-0-${ts3}`);
		});

		it("should be idempotent - running twice has no effect the second time", async () => {
			const ts = new Date(2025, 9, 17).getTime();
			await client.execute({
				sql: "INSERT INTO dose_tracking (user_id, dose_id) VALUES (1, ?)",
				args: [`1-0-${ts}-`],
			});

			const result1 = await repairTrailingHyphenDoseIds(client);
			expect(result1.repaired).toBe(1);

			const result2 = await repairTrailingHyphenDoseIds(client);
			expect(result2.repaired).toBe(0);
		});
	});
});
