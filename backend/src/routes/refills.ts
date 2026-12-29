import { createHash } from "node:crypto";
import { and, desc, eq, like } from "drizzle-orm";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { db, withImmediateWriteTransaction } from "../db/client.js";
import { doseTracking, medications, refillHistory, userSettings } from "../db/schema.js";
import { getAnonymousUserId, requireAuth } from "../plugins/auth.js";
import { env } from "../plugins/env.js";
import {
	filterScheduledDoseRows,
	getActiveAsNeededStockEffectMilli,
	neutralizeAsNeededStockEffects,
} from "../services/as-needed-intakes-service.js";
import {
	computeMedicationConsumed,
	computeMedicationCurrentStockRaw,
	floorToStockMilli,
} from "../services/current-stock.js";
import type { AuthUser } from "../types/fastify.js";
import {
	applyOpenApiRouteStandards,
	genericErrorSchema,
	idParamsSchema,
	validationErrorSchema,
} from "../utils/openapi-route-standards.js";
import {
	isAmountBasedPackageType,
	isDiscreteCountPackageType,
	isLiquidContainerPackageType,
	isPackageAmountPackageType,
	normalizePackageType,
} from "../utils/package-profiles.js";

const refillSchema = z
	.object({
		packsAdded: z.number().int().min(0).default(0),
		loosePillsAdded: z.number().int().min(0).default(0),
		quantityAdded: z.number().int().min(0).default(0),
		usePrescription: z.boolean().default(false),
	})
	.refine((data) => data.packsAdded > 0 || data.loosePillsAdded > 0 || data.quantityAdded > 0, {
		message: "Must add at least one pack or some quantity",
	});

// Optional replay protection. A client that is unsure whether a refill was stored retries with the same key and
// receives the original result instead of adding the stock a second time. The key is untrusted input: it is bounded,
// restricted to URL-safe characters (a UUID fits) and only its hash is stored.
const idempotencyKeySchema = z.string().regex(/^[A-Za-z0-9_-]{16,128}$/);

const idempotencyHeadersOpenApiSchema = {
	type: "object",
	properties: {
		"idempotency-key": {
			type: "string",
			description:
				"Optional. 16-128 characters from A-Z, a-z, 0-9, '_' and '-'. Retrying with the same key and the same body returns the original result without adding stock again.",
		},
	},
} as const;

function sha256(value: string): string {
	return createHash("sha256").update(value).digest("hex");
}

// Fingerprint of everything that defines the request, so reusing a key for another refill is detected.
function fingerprintRefillRequest(
	medicationId: number,
	data: { packsAdded: number; loosePillsAdded: number; quantityAdded: number; usePrescription: boolean }
): string {
	return sha256(
		JSON.stringify([medicationId, data.packsAdded, data.loosePillsAdded, data.quantityAdded, data.usePrescription])
	);
}

const refillBodyOpenApiSchema = {
	type: "object",
	properties: {
		packsAdded: { type: "integer", minimum: 0, default: 0 },
		loosePillsAdded: { type: "integer", minimum: 0, default: 0 },
		quantityAdded: { type: "integer", minimum: 0, default: 0 },
		usePrescription: { type: "boolean", default: false },
	},
	description: "Provide at least one pack or some quantity.",
	example: {
		packsAdded: 1,
		loosePillsAdded: 4,
		quantityAdded: 4,
		usePrescription: true,
	},
} as const;

const refillResponseSchema = {
	type: "object",
	properties: {
		success: { type: "boolean" },
		refill: {
			type: "object",
			properties: {
				id: { type: "number" },
				packsAdded: { type: "integer" },
				loosePillsAdded: { type: "integer" },
				quantityAdded: { type: "number" },
				totalPillsAdded: { type: "number" },
				refillDate: { type: "string", format: "date-time" },
			},
		},
		newStock: {
			type: "object",
			properties: {
				packCount: { type: "integer" },
				looseTablets: { type: "integer" },
				totalPills: { type: "number" },
			},
		},
		prescription: {
			type: "object",
			properties: {
				used: { type: "boolean" },
				remainingRefills: { type: "integer" },
				authorizedRefills: { type: "integer" },
				lowRefillThreshold: { type: "integer" },
				enabled: { type: "boolean" },
			},
		},
	},
} as const;

const refillHistoryItemSchema = {
	type: "object",
	properties: {
		id: { type: "number" },
		packsAdded: { type: "integer" },
		loosePillsAdded: { type: "integer" },
		quantityAdded: { type: "number" },
		totalPillsAdded: { type: "number" },
		usedPrescription: { type: "boolean" },
		refillDate: { type: "string", format: "date-time" },
	},
} as const;

type RefillResponseBody = {
	success: true;
	refill: {
		id: number;
		packsAdded: number;
		loosePillsAdded: number;
		quantityAdded: number;
		totalPillsAdded: number;
		refillDate: Date | string;
	};
	newStock: { packCount: number; looseTablets: number; totalPills: number };
	prescription: {
		used: boolean;
		remainingRefills: number | null;
		authorizedRefills: number | null;
		lowRefillThreshold: number;
		enabled: boolean;
	};
};

type RefillIdempotencyRow = Pick<typeof refillHistory.$inferSelect, "requestFingerprint" | "idempotencyResponse">;

async function findRefillByIdempotencyKey(
	executor: typeof db,
	userId: number,
	medicationId: number,
	keyHash: string
): Promise<RefillIdempotencyRow | undefined> {
	const [row] = await executor
		.select({
			requestFingerprint: refillHistory.requestFingerprint,
			idempotencyResponse: refillHistory.idempotencyResponse,
		})
		.from(refillHistory)
		.where(
			and(
				eq(refillHistory.userId, userId),
				eq(refillHistory.medicationId, medicationId),
				eq(refillHistory.idempotencyKeyHash, keyHash)
			)
		);
	return row;
}

export async function refillRoutes(app: FastifyInstance) {
	// All refill routes require auth
	app.addHook("preHandler", requireAuth);
	applyOpenApiRouteStandards(app, { tag: "refills", protectedByDefault: true });

	// Helper to get user ID from request
	async function getUserId(request: FastifyRequest, reply: FastifyReply): Promise<number> {
		if (!env.AUTH_ENABLED) {
			return getAnonymousUserId();
		}
		const authUser = request.user as unknown as AuthUser | null;
		if (!authUser) {
			reply.status(401).send({ error: "User not authenticated", code: "AUTH_REQUIRED" });
			throw new Error("AUTH_REQUIRED");
		}
		return authUser.id;
	}

	// POST /medications/:id/refill - Add stock to medication
	app.post<{ Params: { id: string } }>(
		"/medications/:id/refill",
		{
			schema: {
				params: idParamsSchema,
				headers: idempotencyHeadersOpenApiSchema,
				body: refillBodyOpenApiSchema,
				response: {
					200: refillResponseSchema,
					400: { anyOf: [genericErrorSchema, validationErrorSchema] },
					401: genericErrorSchema,
					404: genericErrorSchema,
					409: genericErrorSchema,
				},
			},
		},
		async (req, reply) => {
			const rawIdempotencyKey = req.headers["idempotency-key"];
			let keyHash: string | null = null;
			if (rawIdempotencyKey !== undefined) {
				const idempotencyKey = idempotencyKeySchema.safeParse(rawIdempotencyKey);
				if (!idempotencyKey.success) {
					return reply.status(400).send({
						error: "Idempotency-Key must be 16-128 characters from A-Z, a-z, 0-9, '_' and '-'",
						code: "INVALID_IDEMPOTENCY_KEY",
					});
				}
				keyHash = sha256(idempotencyKey.data);
			}

			const parsed = refillSchema.safeParse(req.body);
			if (!parsed.success) return reply.status(400).send(parsed.error.format());

			const medId = Number(req.params.id);
			if (Number.isNaN(medId)) return reply.badRequest("Invalid medication id");
			const requestFingerprint = fingerprintRefillRequest(medId, parsed.data);

			// A retry resolves before any validation against the current medication: the first request may have
			// used up the prescription refills or changed the stock, which must not turn its replay into a conflict.
			// A key used for a different request is rejected instead of silently returning another refill's result.
			const replayOrReject = (existing: RefillIdempotencyRow) => {
				if (existing.requestFingerprint !== requestFingerprint) {
					return reply.status(409).send({
						error: "Idempotency-Key was already used for a different refill request",
						code: "IDEMPOTENCY_KEY_REUSED",
					});
				}
				// The response is stored in the same transaction as the key, so a keyed row always has it.
				if (!existing.idempotencyResponse) throw new Error("Stored idempotent refill has no response to replay");
				reply.header("Idempotent-Replay", "true");
				return reply.status(200).send(JSON.parse(existing.idempotencyResponse) as RefillResponseBody);
			};

			const userId = await getUserId(req, reply);

			// Verify ownership
			const [med] = await db
				.select()
				.from(medications)
				.where(and(eq(medications.id, medId), eq(medications.userId, userId)));
			if (!med) return reply.notFound("Medication not found");

			if (keyHash) {
				const existing = await findRefillByIdempotencyKey(db, userId, medId, keyHash);
				if (existing) return replayOrReject(existing);
			}

			const { packsAdded, loosePillsAdded, quantityAdded, usePrescription } = parsed.data;
			const packageType = normalizePackageType(med.packageType);
			const isDiscreteCountPackage = isDiscreteCountPackageType(packageType);
			const isAmountBased = isAmountBasedPackageType(packageType);
			const isPackageAmountPackage = isPackageAmountPackageType(packageType);
			const pillsPerPack = isDiscreteCountPackage ? 0 : med.blistersPerPack * med.pillsPerBlister;

			const requestedPackAdds = Math.max(0, packsAdded);
			const requestedLooseAdds = Math.max(0, loosePillsAdded);
			const requestedQuantityAdds = Math.max(0, quantityAdded > 0 ? quantityAdded : requestedLooseAdds);
			let effectivePacksAdded = requestedPackAdds;
			if (isDiscreteCountPackage) {
				effectivePacksAdded = 0;
			}
			const effectiveLoosePillsAdded = isPackageAmountPackage ? requestedQuantityAdds : requestedLooseAdds;
			const remainingPrescriptionRefills = med.prescriptionRemainingRefills ?? 0;
			const totalPillsAdded = isAmountBased
				? effectiveLoosePillsAdded
				: effectivePacksAdded * pillsPerPack + effectiveLoosePillsAdded;

			// Amount-based stock only grows by quantity, so a pack count without a quantity adds nothing.
			const addsNothing = isAmountBased
				? effectiveLoosePillsAdded < 1
				: effectivePacksAdded < 1 && effectiveLoosePillsAdded < 1;
			if (addsNothing) {
				return reply.status(400).send({ error: "Must add at least one pack or some loose pills" });
			}

			if (usePrescription) {
				if (!(med.prescriptionEnabled ?? false)) {
					return reply.status(400).send({ error: "Prescription refill is not enabled for this medication" });
				}
				if (remainingPrescriptionRefills <= 0) {
					return reply.status(409).send({ error: "No remaining prescription refills" });
				}
				if (!isDiscreteCountPackage && effectivePacksAdded > remainingPrescriptionRefills) {
					return reply.status(409).send({ error: "Packs to add exceed remaining prescription refills" });
				}
			}

			let consumedRefills = 0;
			if (usePrescription) {
				consumedRefills = isDiscreteCountPackage ? 1 : effectivePacksAdded;
			}
			const newRemainingRefills = usePrescription
				? Math.max(0, remainingPrescriptionRefills - consumedRefills)
				: (med.prescriptionRemainingRefills ?? null);

			const mutation = await withImmediateWriteTransaction(async (transactionDb) => {
				// The writer lock serializes concurrent requests, so a duplicate that raced past the lookup above
				// sees the first request's committed row here instead of applying the refill a second time.
				if (keyHash) {
					const existing = await findRefillByIdempotencyKey(transactionDb, userId, medId, keyHash);
					if (existing) return { kind: "replay" as const, existing };
				}
				const [current] = await transactionDb
					.select()
					.from(medications)
					.where(and(eq(medications.id, medId), eq(medications.userId, userId)));
				if (!current) return null;
				const refillInputsChanged =
					normalizePackageType(current.packageType) !== packageType ||
					current.blistersPerPack !== med.blistersPerPack ||
					current.pillsPerBlister !== med.pillsPerBlister ||
					current.prescriptionEnabled !== med.prescriptionEnabled ||
					current.prescriptionRemainingRefills !== med.prescriptionRemainingRefills;
				if (refillInputsChanged) return "conflict" as const;

				const refillBaselineAt = new Date();
				const activeEffectMilli = await getActiveAsNeededStockEffectMilli(transactionDb, userId, medId);
				const [settings] = await transactionDb
					.select({ stockCalculationMode: userSettings.stockCalculationMode })
					.from(userSettings)
					.where(eq(userSettings.userId, userId));
				const doseRows = await transactionDb
					.select()
					.from(doseTracking)
					.where(and(eq(doseTracking.userId, userId), like(doseTracking.doseId, `${medId}-%`)));
				const doses = await filterScheduledDoseRows(transactionDb, userId, doseRows);
				// The refill resets the consumption baseline below, so the target must start from the
				// stock actually left after scheduled intakes, not from the structural pack contents.
				const stockCalculationMode = settings?.stockCalculationMode === "manual" ? "manual" : "automatic";
				const stockBeforeRefill = computeMedicationCurrentStockRaw({
					medication: current,
					doses,
					stockCalculationMode,
					asNeededStockEffectMilli: activeEffectMilli,
					nowMs: refillBaselineAt.getTime(),
				});
				const stockAfterRefill = stockBeforeRefill + totalPillsAdded;
				// Doses taken ahead of schedule stay counted after the baseline reset. They are already part of
				// stockBeforeRefill, so the stored stock must include them to avoid subtracting them twice.
				const retainedConsumption = computeMedicationConsumed({
					medication: { ...current, lastStockCorrectionAt: refillBaselineAt },
					doses,
					stockCalculationMode,
					nowMs: refillBaselineAt.getTime(),
				});
				const targetCurrentStock = stockAfterRefill + retainedConsumption;
				const targetMilli = floorToStockMilli(targetCurrentStock);
				if (!Number.isSafeInteger(targetMilli)) return "unresolvable" as const;
				const targetWhole = Math.trunc(targetMilli / 1000);
				const rebaseMilli = targetMilli - targetWhole * 1000;
				const configuredAmountPerPackage = Number(current.packageAmountValue ?? 0);
				const fallbackAmountPerPackage = Math.max(
					1,
					Math.round((current.totalPills ?? current.looseTablets ?? 0) / Math.max(1, current.packCount || 1))
				);
				const amountPerPackage =
					Number.isFinite(configuredAmountPerPackage) && configuredAmountPerPackage > 0
						? configuredAmountPerPackage
						: fallbackAmountPerPackage;

				let newPackCount = current.packCount + effectivePacksAdded;
				let newLooseTablets = current.looseTablets + effectiveLoosePillsAdded;
				let newStockAdjustment = current.stockAdjustment ?? 0;
				let newTotalAmount = current.totalPills ?? current.looseTablets;
				if (isDiscreteCountPackage) {
					newLooseTablets = targetWhole;
					newTotalAmount = Math.max(newTotalAmount, targetWhole);
					newStockAdjustment = 0;
				} else if (isLiquidContainerPackageType(packageType)) {
					// Keep the representation of stock corrections and the edit form: the bottles' capacity in the
					// amount fields and the difference to the remaining amount in the adjustment. Storing the
					// remaining amount there would make an unchanged edit form look like a stock change.
					newPackCount = Math.max(1, Math.ceil(targetWhole / amountPerPackage));
					const bottleCapacity = Math.round(newPackCount * amountPerPackage);
					newLooseTablets = bottleCapacity;
					newTotalAmount = bottleCapacity;
					newStockAdjustment = targetWhole - bottleCapacity;
				} else if (isPackageAmountPackage) {
					newPackCount = Math.max(1, Math.ceil(targetWhole / amountPerPackage));
					newLooseTablets = targetWhole;
					newTotalAmount = targetWhole;
					newStockAdjustment = 0;
				} else {
					newStockAdjustment = targetWhole - (newPackCount * pillsPerPack + newLooseTablets);
				}

				await transactionDb
					.update(medications)
					.set({
						packCount: newPackCount,
						looseTablets: newLooseTablets,
						stockAdjustment: newStockAdjustment,
						scheduleStockRebaseMilli: rebaseMilli,
						totalPills: isPackageAmountPackage ? newTotalAmount : current.totalPills,
						packageAmountValue: isPackageAmountPackage ? amountPerPackage : current.packageAmountValue,
						prescriptionRemainingRefills: newRemainingRefills,
						lastStockCorrectionAt: refillBaselineAt,
						updatedAt: refillBaselineAt,
					})
					.where(and(eq(medications.id, medId), eq(medications.userId, userId)));
				await neutralizeAsNeededStockEffects(transactionDb, userId, medId, refillBaselineAt);
				const [refill] = await transactionDb
					.insert(refillHistory)
					.values({
						medicationId: medId,
						userId,
						packsAdded: effectivePacksAdded,
						loosePillsAdded: effectiveLoosePillsAdded,
						usedPrescription: usePrescription,
						idempotencyKeyHash: keyHash,
						requestFingerprint: keyHash ? requestFingerprint : null,
					})
					.returning();
				const body: RefillResponseBody = {
					success: true,
					refill: {
						id: refill.id,
						packsAdded: effectivePacksAdded,
						loosePillsAdded: effectiveLoosePillsAdded,
						quantityAdded: totalPillsAdded,
						totalPillsAdded,
						refillDate: refill.refillDate,
					},
					newStock: {
						packCount: newPackCount,
						looseTablets: newLooseTablets,
						totalPills: stockAfterRefill,
					},
					prescription: {
						used: usePrescription,
						remainingRefills: newRemainingRefills,
						authorizedRefills: med.prescriptionAuthorizedRefills ?? null,
						lowRefillThreshold: med.prescriptionLowRefillThreshold ?? 1,
						enabled: med.prescriptionEnabled ?? false,
					},
				};
				if (keyHash) {
					await transactionDb
						.update(refillHistory)
						.set({ idempotencyResponse: JSON.stringify(body) })
						.where(eq(refillHistory.id, refill.id));
				}
				return { kind: "stored" as const, body };
			});
			if (!mutation) return reply.notFound("Medication not found");
			if (mutation === "conflict") return reply.status(409).send({ error: "Medication changed; retry refill" });
			if (mutation === "unresolvable") {
				return reply.status(409).send({ error: "Current stock cannot be resolved safely" });
			}
			if (mutation.kind === "replay") return replayOrReject(mutation.existing);
			return mutation.body;
		}
	);

	// GET /medications/:id/refills - Get refill history for a medication
	app.get<{ Params: { id: string } }>(
		"/medications/:id/refills",
		{
			schema: {
				params: idParamsSchema,
				response: {
					200: { type: "array", items: refillHistoryItemSchema },
					400: genericErrorSchema,
					401: genericErrorSchema,
					404: genericErrorSchema,
				},
			},
		},
		async (req, reply) => {
			const medId = Number(req.params.id);
			if (Number.isNaN(medId)) return reply.badRequest("Invalid medication id");

			const userId = await getUserId(req, reply);

			// Verify ownership
			const [med] = await db
				.select()
				.from(medications)
				.where(and(eq(medications.id, medId), eq(medications.userId, userId)));
			if (!med) return reply.notFound("Medication not found");

			// Get refill history, newest first
			const refills = await db
				.select()
				.from(refillHistory)
				.where(and(eq(refillHistory.medicationId, medId), eq(refillHistory.userId, userId)))
				.orderBy(desc(refillHistory.refillDate));

			const packageType = normalizePackageType(med.packageType);
			const isDiscreteCountPackage = isDiscreteCountPackageType(packageType);
			const isAmountBased = isAmountBasedPackageType(packageType);
			const pillsPerPack = isDiscreteCountPackage ? 0 : med.blistersPerPack * med.pillsPerBlister;

			return refills.map((r) => ({
				id: r.id,
				packsAdded: r.packsAdded,
				loosePillsAdded: r.loosePillsAdded,
				quantityAdded: isAmountBased ? r.loosePillsAdded : r.packsAdded * pillsPerPack + r.loosePillsAdded,
				totalPillsAdded: isAmountBased ? r.loosePillsAdded : r.packsAdded * pillsPerPack + r.loosePillsAdded,
				usedPrescription: r.usedPrescription ?? false,
				refillDate: r.refillDate,
			}));
		}
	);
}
