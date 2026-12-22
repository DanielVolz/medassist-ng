import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// Uses the production database client on a dedicated on-disk database so the real writer queue and the
// partial unique index take part. Route suites that mock db/client cannot show that concurrent duplicates apply once.
const dataDir = mkdtempSync(join(tmpdir(), "medassist-refill-idempotency-"));
process.env.DATA_DIR = dataDir;
process.env.DOTENV_PATH = join(dataDir, "missing.env");
process.env.NODE_ENV = "test";
process.env.AUTH_ENABLED = "false";
process.env.OIDC_ENABLED = "false";
process.env.LOG_LEVEL = "silent";

const [
	{ default: Fastify },
	{ default: sensible },
	{ eq },
	{ documentationSchemaAjv },
	dbClient,
	schema,
	auth,
	routes,
] = await Promise.all([
	import("fastify"),
	import("@fastify/sensible"),
	import("drizzle-orm"),
	import("../utils/documentation-schema-keywords.js"),
	import("../db/client.js"),
	import("../db/schema.js"),
	import("../plugins/auth.js"),
	import("../routes/refills.js"),
]);

const { db, migrationsReady, withImmediateWriteTransaction } = dbClient;
const { medications, refillHistory } = schema;
const { getAnonymousUserId } = auth;
const { refillRoutes } = routes;

const KEY = "3f6c1d1e-8a5b-4c2f-9d7e-0a1b2c3d4e5f";
const OTHER_KEY = "9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d";

describe("refill Idempotency-Key", () => {
	let app: Awaited<ReturnType<typeof Fastify>>;
	let userId: number;
	let medicationId: number;

	beforeAll(async () => {
		await migrationsReady;
		app = Fastify({ logger: false, ajv: documentationSchemaAjv });
		await app.register(sensible);
		await app.register(refillRoutes);
		await app.ready();
		userId = await getAnonymousUserId();
	});

	afterAll(async () => {
		await app.close();
		db.$client.close();
		rmSync(dataDir, { force: true, recursive: true });
	});

	async function createMedication(overrides: Partial<typeof medications.$inferInsert> = {}): Promise<number> {
		const [medication] = await db
			.insert(medications)
			.values({
				userId,
				name: "Idempotency fixture",
				packageType: "blister",
				packCount: 1,
				blistersPerPack: 1,
				pillsPerBlister: 10,
				...overrides,
			})
			.returning({ id: medications.id });
		return medication.id;
	}

	function refill(
		id: number,
		payload: Record<string, unknown>,
		headers: Record<string, string> = {}
	): ReturnType<typeof app.inject> {
		return app.inject({ method: "POST", url: `/medications/${id}/refill`, payload, headers });
	}

	async function packCount(id: number): Promise<number> {
		const [row] = await db.select({ packCount: medications.packCount }).from(medications).where(eq(medications.id, id));
		return row.packCount;
	}

	beforeEach(async () => {
		await db.delete(refillHistory);
		await db.delete(medications);
		medicationId = await createMedication();
	});

	it("replays the original result without adding stock or history a second time", async () => {
		const first = await refill(medicationId, { packsAdded: 1 }, { "idempotency-key": KEY });
		const second = await refill(medicationId, { packsAdded: 1 }, { "idempotency-key": KEY });

		expect(first.statusCode).toBe(200);
		expect(first.headers["idempotent-replay"]).toBeUndefined();
		expect(second.statusCode).toBe(200);
		expect(second.headers["idempotent-replay"]).toBe("true");
		expect(second.json()).toEqual(first.json());
		expect(await packCount(medicationId)).toBe(2);
		const history = await db.select().from(refillHistory);
		expect(history).toHaveLength(1);
		expect(history[0].idempotencyKeyHash).toMatch(/^[0-9a-f]{64}$/);
		expect(JSON.stringify(history[0])).not.toContain(KEY);
	});

	it("replays after the medication changed so the first result is not turned into a conflict", async () => {
		await db.delete(medications);
		medicationId = await createMedication({
			prescriptionEnabled: true,
			prescriptionAuthorizedRefills: 1,
			prescriptionRemainingRefills: 1,
		});
		const payload = { packsAdded: 1, usePrescription: true };

		const first = await refill(medicationId, payload, { "idempotency-key": KEY });
		const replay = await refill(medicationId, payload, { "idempotency-key": KEY });
		const withoutKey = await refill(medicationId, payload);

		expect(first.statusCode).toBe(200);
		expect(replay.statusCode).toBe(200);
		expect(replay.json()).toEqual(first.json());
		expect(replay.json().prescription.remainingRefills).toBe(0);
		expect(withoutKey.statusCode).toBe(409);
		expect(await db.select().from(refillHistory)).toHaveLength(1);
	});

	it("treats an omitted default and its explicit value as the same request", async () => {
		const first = await refill(medicationId, { packsAdded: 1 }, { "idempotency-key": KEY });
		const second = await refill(
			medicationId,
			{ packsAdded: 1, loosePillsAdded: 0, quantityAdded: 0, usePrescription: false },
			{ "idempotency-key": KEY }
		);

		expect(second.headers["idempotent-replay"]).toBe("true");
		expect(second.json()).toEqual(first.json());
		expect(await packCount(medicationId)).toBe(2);
	});

	it("rejects a key that is reused for a different payload and changes nothing", async () => {
		await refill(medicationId, { packsAdded: 1 }, { "idempotency-key": KEY });
		const reused = await refill(medicationId, { packsAdded: 2 }, { "idempotency-key": KEY });

		expect(reused.statusCode).toBe(409);
		expect(reused.json()).toMatchObject({ code: "IDEMPOTENCY_KEY_REUSED" });
		expect(await packCount(medicationId)).toBe(2);
		expect(await db.select().from(refillHistory)).toHaveLength(1);
	});

	it("keeps the unkeyed behavior unchanged: every request applies", async () => {
		const first = await refill(medicationId, { packsAdded: 1 });
		const second = await refill(medicationId, { packsAdded: 1 });

		expect(first.statusCode).toBe(200);
		expect(second.statusCode).toBe(200);
		expect(second.headers["idempotent-replay"]).toBeUndefined();
		expect(second.json().refill.id).not.toBe(first.json().refill.id);
		expect(await packCount(medicationId)).toBe(3);
		const history = await db.select().from(refillHistory);
		expect(history).toHaveLength(2);
		expect(history.map((row) => row.idempotencyKeyHash)).toEqual([null, null]);
	});

	it("scopes a key to its medication and treats a different key as a new request", async () => {
		const otherMedicationId = await createMedication();

		await refill(medicationId, { packsAdded: 1 }, { "idempotency-key": KEY });
		const otherMedication = await refill(otherMedicationId, { packsAdded: 1 }, { "idempotency-key": KEY });
		const otherKey = await refill(medicationId, { packsAdded: 1 }, { "idempotency-key": OTHER_KEY });

		expect(otherMedication.headers["idempotent-replay"]).toBeUndefined();
		expect(otherKey.headers["idempotent-replay"]).toBeUndefined();
		expect(await packCount(otherMedicationId)).toBe(2);
		expect(await packCount(medicationId)).toBe(3);
	});

	it("applies two simultaneous requests with the same key exactly once", async () => {
		const responses = await Promise.all(
			Array.from({ length: 5 }, () => refill(medicationId, { packsAdded: 1 }, { "idempotency-key": KEY }))
		);

		expect(responses.map((response) => response.statusCode)).toEqual([200, 200, 200, 200, 200]);
		expect(responses.filter((response) => response.headers["idempotent-replay"] === "true")).toHaveLength(4);
		expect(new Set(responses.map((response) => JSON.stringify(response.json()))).size).toBe(1);
		expect(await packCount(medicationId)).toBe(2);
		expect(await db.select().from(refillHistory)).toHaveLength(1);
	});

	it("applies duplicates once even when they all pass the first lookup before any of them writes", async () => {
		// Hold the writer queue so every request finishes its unlocked lookup and then waits for the lock. Only the
		// check inside the write transaction can still tell the duplicates apart from the first request.
		let releaseWriter: () => void = () => {};
		const writerHeld = new Promise<void>((resolve) => {
			releaseWriter = resolve;
		});
		const blocker = withImmediateWriteTransaction(async () => {
			await writerHeld;
		});
		// The route enters the write transaction only after its unlocked lookup, so four calls prove that all
		// requests have passed that lookup and are queued behind the blocker. This replaces a timing guess.
		const writeEntries = vi.spyOn(dbClient, "withImmediateWriteTransaction");
		const pending = Array.from({ length: 4 }, () =>
			refill(medicationId, { packsAdded: 1 }, { "idempotency-key": KEY })
		);
		try {
			await vi.waitFor(() => expect(writeEntries).toHaveBeenCalledTimes(4), { timeout: 5000 });
		} finally {
			// Also on a timeout: the writer must be released and every request settled so later tests and the
			// teardown are not left waiting on the held write transaction.
			releaseWriter();
			await blocker;
			await Promise.allSettled(pending);
			writeEntries.mockRestore();
		}
		const responses = await Promise.all(pending);

		expect(responses.map((response) => response.statusCode)).toEqual([200, 200, 200, 200]);
		expect(responses.filter((response) => response.headers["idempotent-replay"] === "true")).toHaveLength(3);
		expect(await packCount(medicationId)).toBe(2);
		expect(await db.select().from(refillHistory)).toHaveLength(1);
	});

	it("does not store a key for a failed request, so a corrected retry can use it", async () => {
		const rejected = await refill(medicationId, { packsAdded: 1, usePrescription: true }, { "idempotency-key": KEY });
		expect(rejected.statusCode).toBe(400);

		const retried = await refill(medicationId, { packsAdded: 1 }, { "idempotency-key": KEY });

		expect(retried.statusCode).toBe(200);
		expect(retried.headers["idempotent-replay"]).toBeUndefined();
		expect(await packCount(medicationId)).toBe(2);
	});

	it("keeps legacy history rows without a key usable next to keyed rows", async () => {
		await db.insert(refillHistory).values({ userId, medicationId, packsAdded: 1 });
		await db.insert(refillHistory).values({ userId, medicationId, packsAdded: 2 });

		const keyed = await refill(medicationId, { packsAdded: 1 }, { "idempotency-key": KEY });
		const history = await app.inject({ method: "GET", url: `/medications/${medicationId}/refills` });

		expect(keyed.statusCode).toBe(200);
		expect(history.json()).toHaveLength(3);
		expect(Object.keys(history.json()[0])).not.toContain("idempotencyKeyHash");
	});

	it.each([
		["too short", "short-key"],
		["too long", "a".repeat(129)],
		["unsupported characters", "key with spaces and ! chars"],
		["several comma-joined values", `${KEY}, ${OTHER_KEY}`],
		["empty", ""],
	])("rejects an Idempotency-Key that is %s", async (_label, value) => {
		const response = await refill(medicationId, { packsAdded: 1 }, { "idempotency-key": value });

		expect(response.statusCode).toBe(400);
		expect(response.json()).toMatchObject({ code: "INVALID_IDEMPOTENCY_KEY" });
		expect(await packCount(medicationId)).toBe(1);
		expect(await db.select().from(refillHistory)).toHaveLength(0);
	});
});
