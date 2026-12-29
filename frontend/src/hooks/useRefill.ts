import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useAuth } from "../components/Auth";
import { useFeedback } from "../context/FeedbackContext";
import type { Coverage, Medication, RefillEntry } from "../types";
import {
	getMedTotal,
	getPackageSize,
	isAmountBasedPackageType,
	isDiscreteCountPackageType,
	isLiquidContainerPackageType,
	isPackageAmountPackageType,
	isTubePackageType,
} from "../types";
import { log } from "../utils/logger";
import { findMedCoverage, getCoverageStockFloor } from "../utils/schedule";
import { LOAD_DEADLINE_MS, type LoadMedications, withDeadline } from "./useMedications";
import { useModalHistory } from "./useModalHistory";

// A server error status does not establish that the refill was rolled back. The backend commits the refill
// transaction before it builds and serializes the response, so a 500 can leave the refill stored, and a
// gateway status from the /api proxy (502, 503, 504, or a vendor code such as 524) says nothing about whether
// the backend committed it before the response was lost or timed out. The refill route rejects validation
// (400), missing medication (404) and conflict (409) cases before it writes anything, so 4xx stays a
// definite failure.
const isUnknownOutcomeStatus = (status: number) => status >= 500 && status <= 599;

type RefillErrorKey = "refill.errors.unknown" | "refill.errors.conflict" | "refill.errors.failed";

// crypto.randomUUID() exists only in secure contexts, so it is missing on a plain-HTTP LAN origin such as the
// documented UI sandbox. getRandomValues() is available there; the 32 hex characters satisfy the key format.
function createIdempotencyKey(): string {
	if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
	return Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function getErrorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

// The refill history the detail shows. It belongs to one medication; `failed` keeps a failure visible while a retry
// runs, so a failed check is never mistaken for a medication without refills.
interface RefillHistoryState {
	medId: number | null;
	entries: RefillEntry[];
	loading: boolean;
	failed: boolean;
}

const EMPTY_REFILL_HISTORY: RefillHistoryState = { medId: null, entries: [], loading: false, failed: false };

export interface UseRefillReturn {
	// Refill state
	showRefillModal: boolean;
	setShowRefillModal: React.Dispatch<React.SetStateAction<boolean>>;
	refillPacks: number;
	setRefillPacks: React.Dispatch<React.SetStateAction<number>>;
	capRefillPacks: (value: number) => void;
	refillLoose: number;
	setRefillLoose: React.Dispatch<React.SetStateAction<number>>;
	usePrescriptionRefill: boolean;
	setUsePrescriptionRefill: React.Dispatch<React.SetStateAction<boolean>>;
	refillSaving: boolean;
	refillError: string | null;
	refillHistory: RefillEntry[];
	refillHistoryLoading: boolean;
	refillHistoryFailed: boolean;
	refillHistoryExpanded: boolean;
	setRefillHistoryExpanded: React.Dispatch<React.SetStateAction<boolean>>;

	// Edit stock (correction) state
	showEditStockModal: boolean;
	setShowEditStockModal: React.Dispatch<React.SetStateAction<boolean>>;
	editStockFullBlisters: number;
	setEditStockFullBlisters: React.Dispatch<React.SetStateAction<number>>;
	editStockPartialBlisterPills: number;
	setEditStockPartialBlisterPills: React.Dispatch<React.SetStateAction<number>>;
	editStockLoosePills: number;
	setEditStockLoosePills: React.Dispatch<React.SetStateAction<number>>;
	editStockSaving: boolean;
	editStockMedication: Medication | null;

	// Actions
	clearRefillState: () => void;
	loadRefillHistory: (medId: number) => Promise<void>;
	submitRefill: (medId: number, loadMeds: LoadMedications, usePrescription?: boolean) => Promise<void>;
	submitStockCorrection: (medId: number, selectedMed: Medication, loadMeds: LoadMedications) => Promise<void>;
	openRefillModal: () => void;
	closeRefillModal: () => void;
	openEditStockModal: (selectedMed: Medication, coverage: { all: Coverage[] }) => void;
	closeEditStockModal: () => void;
}

export interface UseRefillOptions {
	// The newest medication load failed, so the stock in `meds` may be outdated. Neither dialog opens and neither
	// submit runs meanwhile, also for a dialog that is already open: a correction computed from an old baseline
	// could overwrite the real stock, and a repeated refill could be recorded twice after an unknown outcome.
	refreshFailed?: boolean;
}

export function useRefill({ refreshFailed = false }: UseRefillOptions = {}): UseRefillReturn {
	const { authFetch } = useAuth();
	const { t } = useTranslation();
	const { showFeedback } = useFeedback();
	// Refill state
	const [showRefillModal, setShowRefillModal] = useState(false);
	const [refillPacks, setRefillPacksValue] = useState(1);
	const [refillLoose, setRefillLooseValue] = useState(0);
	const [usePrescriptionRefill, setUsePrescriptionRefillValue] = useState(false);
	const [refillSaving, setRefillSaving] = useState(false);
	// The failure is stored as a translation key, so the text follows a language change and can be forwarded to the
	// global feedback in the current language.
	const [refillErrorKey, setRefillErrorKey] = useState<RefillErrorKey | null>(null);
	const refillError = refillErrorKey === null ? null : t(refillErrorKey);
	const [history, setHistory] = useState<RefillHistoryState>(EMPTY_REFILL_HISTORY);
	// The newest history request. Only its response is applied, and its medication tells which history the
	// detail shows. Clearing the state drops it, so the response of a previous identity is never applied.
	const historyRequestRef = useRef<{ medId: number } | null>(null);
	const [refillHistoryExpanded, setRefillHistoryExpanded] = useState(false);
	// A stock mutation (refill or correction) holds the one shared lock from sending until the request has
	// settled, even when its dialog is dismissed meanwhile. Neither dialog can be opened and neither mutation
	// can be sent while the lock is held, so a response can never reach a newer dialog session and a
	// correction can never be computed from a stock baseline that a pending refill is about to change. The lock
	// stores its owner's token so that a request that outlives an identity switch cannot release a lock that a
	// newer submission now holds.
	const lockTokenRef = useRef(0);
	const mutationLockRef = useRef<number | null>(null);
	// One Idempotency-Key identifies one user-initiated refill attempt. A repeated submit of the same dialog with
	// the same values (a double click or a retry after an unknown outcome) reuses it, so the server returns the
	// first result instead of adding the stock twice. Changing the amount, opening the dialog again, a successful
	// refill and an identity switch all start a new attempt.
	const refillAttemptRef = useRef<{ signature: string; idempotencyKey: string } | null>(null);
	// Mirrors of the dialog visibility for responses that arrive after the dialog was dismissed.
	const showRefillModalRef = useRef(false);
	const showEditStockModalRef = useRef(false);

	// Edit stock (correction) state
	const [showEditStockModal, setShowEditStockModal] = useState(false);
	const [editStockFullBlisters, setEditStockFullBlisters] = useState(0);
	const [editStockPartialBlisterPills, setEditStockPartialBlisterPills] = useState(0);
	const [editStockLoosePills, setEditStockLoosePills] = useState(0);
	const [editStockSaving, setEditStockSaving] = useState(false);
	const [editStockMedication, setEditStockMedication] = useState<Medication | null>(null);

	// Editing the form invalidates a previously reported failure, except an unknown outcome: the refill may have
	// been stored, which no edit changes, and the recovery after a failed reload still has to pass the warning on.
	const clearEditableRefillError = useCallback(() => {
		refillAttemptRef.current = null;
		setRefillErrorKey((current) => (current === "refill.errors.unknown" ? current : null));
	}, []);
	const setRefillPacks: UseRefillReturn["setRefillPacks"] = useCallback(
		(value) => {
			clearEditableRefillError();
			setRefillPacksValue(value);
		},
		[clearEditableRefillError]
	);
	const setRefillLoose: UseRefillReturn["setRefillLoose"] = useCallback(
		(value) => {
			clearEditableRefillError();
			setRefillLooseValue(value);
		},
		[clearEditableRefillError]
	);
	// Automatic limiting to the remaining prescription refills is not a user edit, so it must keep a
	// reported failure (for example an unknown outcome) visible.
	const capRefillPacks: UseRefillReturn["capRefillPacks"] = useCallback((value) => {
		setRefillPacksValue(value);
	}, []);
	const setUsePrescriptionRefill: UseRefillReturn["setUsePrescriptionRefill"] = useCallback(
		(value) => {
			clearEditableRefillError();
			setUsePrescriptionRefillValue(value);
		},
		[clearEditableRefillError]
	);

	const resetRefillForm = useCallback(() => {
		refillAttemptRef.current = null;
		setRefillPacksValue(1);
		setRefillLooseValue(0);
		setUsePrescriptionRefillValue(false);
		setRefillErrorKey(null);
	}, []);

	// Identity switch or logout: the new identity must never be blocked by, or receive the result of, a request
	// of the previous one.
	const clearRefillState = useCallback(() => {
		mutationLockRef.current = null;
		setRefillSaving(false);
		setEditStockSaving(false);
		setShowRefillModal(false);
		resetRefillForm();
		historyRequestRef.current = null;
		setHistory(EMPTY_REFILL_HISTORY);
		setRefillHistoryExpanded(false);
		setShowEditStockModal(false);
		setEditStockFullBlisters(0);
		setEditStockPartialBlisterPills(0);
		setEditStockLoosePills(0);
		setEditStockMedication(null);
	}, [resetRefillForm]);

	// Load refill history for a medication. Loading is newest-wins: a response that is no longer the newest
	// request is dropped, so one medication's history can never replace another's. The entries of another
	// medication disappear at once; a reload of the same medication keeps its entries and a visible failure
	// until the result is known.
	const loadRefillHistory = useCallback(
		async (medId: number) => {
			const request = { medId };
			const fetchRefillHistory = async (id: number): Promise<RefillEntry[]> => {
				const res = await authFetch(`/api/medications/${id}/refills`);
				if (!res.ok) throw new Error(`HTTP ${res.status}`);
				const data = await res.json();
				const entries: unknown = Array.isArray(data) ? data : data?.refills;
				if (!Array.isArray(entries)) throw new Error("Invalid refill history response");
				return entries;
			};
			historyRequestRef.current = request;
			setHistory((current) =>
				current.medId === medId ? { ...current, loading: true } : { medId, entries: [], loading: true, failed: false }
			);
			try {
				// The whole request, including reading the body, has a deadline: a hung connection ends as a failure
				// that the user can retry instead of keeping the loading state or a disabled Retry forever.
				const entries = await withDeadline(fetchRefillHistory(medId), LOAD_DEADLINE_MS);
				if (historyRequestRef.current !== request) return;
				setHistory({ medId, entries, loading: false, failed: false });
			} catch (error) {
				if (historyRequestRef.current !== request) return;
				log.warn("[useRefill] refill history request failed", { medicationId: medId, error: getErrorMessage(error) });
				setHistory({ medId, entries: [], loading: false, failed: true });
			}
		},
		[authFetch]
	);

	const dismissRefillModal = useCallback(() => {
		setShowRefillModal(false);
		setRefillErrorKey(null);
	}, []);
	const { closeModal: closeRefillModal } = useModalHistory(showRefillModal, "refill", dismissRefillModal);
	const dismissEditStockModal = useCallback(() => {
		setShowEditStockModal(false);
	}, []);
	const { closeModal: closeEditStockModal } = useModalHistory(showEditStockModal, "editStock", dismissEditStockModal);

	// A dialog that was open when the reload failed still holds the old stock, so it would save that baseline
	// after the recovery. Instead of tracking which fields the user touched, the recovery closes both dialogs and
	// the user reopens them with the fresh stock. Fresh stock does not tell whether an unconfirmed refill was
	// stored, so that warning, the refill dialog's only copy of it, moves to the global feedback before the close.
	const previousRefreshFailedRef = useRef(refreshFailed);
	useEffect(() => {
		const recovered = previousRefreshFailedRef.current && !refreshFailed;
		previousRefreshFailedRef.current = refreshFailed;
		if (!recovered) return;
		if (showRefillModalRef.current) {
			if (refillErrorKey === "refill.errors.unknown") showFeedback({ message: t(refillErrorKey), tone: "error" });
			closeRefillModal();
		}
		if (showEditStockModalRef.current) closeEditStockModal();
	}, [refreshFailed, refillErrorKey, closeRefillModal, closeEditStockModal, showFeedback, t]);

	// Submit a refill
	const submitRefill = useCallback(
		async (medId: number, loadMeds: LoadMedications, usePrescription: boolean = false) => {
			if ((refillPacks < 1 && refillLoose < 1) || mutationLockRef.current !== null || refreshFailed) return;
			lockTokenRef.current += 1;
			const token = lockTokenRef.current;
			mutationLockRef.current = token;
			// Both are false once the state was cleared (identity switch) while the request was pending. Only the
			// dialog itself is gone after a dismissal, which the user must still hear about.
			const ownsLock = () => mutationLockRef.current === token;
			const isDialogLive = () => ownsLock() && showRefillModalRef.current;
			// A live dialog shows the failure inline because it covers the global feedback stack. A dismissed
			// dialog has no place to show it, so the global feedback does.
			const reportFailure = (errorKey: RefillErrorKey) => {
				if (isDialogLive()) {
					setRefillErrorKey(errorKey);
					return;
				}
				if (ownsLock()) showFeedback({ message: t(errorKey), tone: "error" });
			};
			// The refill may be stored (a success or an unknown outcome), so the history that the detail shows for
			// this medication is outdated, also after the dialog was dismissed. The reload is not awaited: it reports
			// its own state, and a hung request must not keep the lock. The history of another medication is left
			// alone.
			const reloadShownHistory = () => {
				if (ownsLock() && historyRequestRef.current?.medId === medId) void loadRefillHistory(medId);
			};
			setRefillSaving(true);
			setRefillErrorKey(null);
			try {
				// Inside the try so that a failing key generation still releases the lock.
				const signature = JSON.stringify([medId, refillPacks, refillLoose, usePrescription]);
				if (refillAttemptRef.current?.signature !== signature) {
					try {
						refillAttemptRef.current = { signature, idempotencyKey: createIdempotencyKey() };
					} catch (error) {
						log.warn("[useRefill] refill key generation failed", {
							medicationId: medId,
							error: getErrorMessage(error),
						});
						reportFailure("refill.errors.failed");
						return;
					}
				}
				const { idempotencyKey } = refillAttemptRef.current;
				let res: Response | null = null;
				try {
					res = await authFetch(`/api/medications/${medId}/refill`, {
						method: "POST",
						headers: { "Content-Type": "application/json", "Idempotency-Key": idempotencyKey },
						body: JSON.stringify({
							packsAdded: refillPacks,
							loosePillsAdded: refillLoose,
							quantityAdded: refillLoose,
							usePrescription,
						}),
					});
				} catch (error) {
					log.warn("[useRefill] refill request failed", { medicationId: medId, error: getErrorMessage(error) });
					// Handled below: a lost response leaves the outcome unknown.
				}
				if (res === null || isUnknownOutcomeStatus(res.status)) {
					if (res !== null) {
						log.warn("[useRefill] refill request ended with an unknown outcome", {
							medicationId: medId,
							status: res.status,
						});
					}
					// The request may have been stored. Nothing is retried automatically; a manual retry of the same
					// dialog reuses the Idempotency-Key, so the server answers with the stored result instead of
					// adding the stock again. The user hears about the unknown outcome right away. The lock is still
					// held until the silent reload has finished, so a correction can never be computed from the stock
					// from before a refill that was stored after all. The reload says nothing about the result.
					reportFailure("refill.errors.unknown");
					reloadShownHistory();
					await loadMeds({ silent: true });
					return;
				}
				if (!res.ok) {
					log.warn("[useRefill] refill request rejected", { medicationId: medId, status: res.status });
					// 409 means the medication or its prescription refills changed; the user must reload.
					reportFailure(res.status === 409 ? "refill.errors.conflict" : "refill.errors.failed");
					return;
				}
				if (ownsLock()) refillAttemptRef.current = null;
				// Reload medications to get updated stock. The lock is held until the reload has finished, so a
				// correction can never be computed from the stock from before this refill.
				const stockReloaded = loadMeds();
				// A dismissed dialog leaves nothing to close.
				if (isDialogLive()) {
					resetRefillForm();
					closeRefillModal();
				}
				reloadShownHistory();
				await stockReloaded;
			} finally {
				if (mutationLockRef.current === token) {
					mutationLockRef.current = null;
					setRefillSaving(false);
				}
			}
		},
		[
			authFetch,
			refillPacks,
			refillLoose,
			refreshFailed,
			resetRefillForm,
			closeRefillModal,
			loadRefillHistory,
			showFeedback,
			t,
		]
	);

	// Submit a stock correction - user says how many pills they have RIGHT NOW
	const submitStockCorrection = useCallback(
		async (medId: number, selectedMed: Medication, loadMeds: LoadMedications) => {
			if (!selectedMed || mutationLockRef.current !== null || refreshFailed) return;
			lockTokenRef.current += 1;
			const token = lockTokenRef.current;
			mutationLockRef.current = token;
			setEditStockSaving(true);
			let isStored = false;
			try {
				const isTubePackage = isTubePackageType(selectedMed.packageType);
				const isLiquidPackage = isLiquidContainerPackageType(selectedMed.packageType);
				const isAmountPackage = isAmountBasedPackageType(selectedMed.packageType);
				const isPackageAmountPackage = isPackageAmountPackageType(selectedMed.packageType);
				const isDiscreteCountPackage = isDiscreteCountPackageType(selectedMed.packageType);
				const liquidAmountPerBottle = Math.max(
					1,
					Number.isFinite(Number(selectedMed.packageAmountValue)) && Number(selectedMed.packageAmountValue) > 0
						? Number(selectedMed.packageAmountValue)
						: Math.max(
								1,
								Math.round(Number(getPackageSize(selectedMed) || 0) / Math.max(1, Number(selectedMed.packCount || 1)))
							)
				);

				// Clamp all fields to non-negative values.
				let finalFullBlisters = Math.max(0, editStockFullBlisters);
				let finalPartialPills = isAmountPackage
					? Math.max(0, editStockPartialBlisterPills)
					: Math.max(0, editStockPartialBlisterPills);
				const finalLoosePills = Math.max(0, editStockLoosePills);

				// Canonicalize blister values: partial overflow becomes additional full blisters.
				if (!isAmountPackage && selectedMed.pillsPerBlister > 0) {
					finalFullBlisters += Math.floor(finalPartialPills / selectedMed.pillsPerBlister);
					finalPartialPills %= selectedMed.pillsPerBlister;
				}

				// Structural max = sealed package capacity only (no looseTablets offset).
				const structuralMax = isAmountPackage
					? (selectedMed.totalPills ?? getPackageSize(selectedMed))
					: selectedMed.packCount * selectedMed.blistersPerPack * selectedMed.pillsPerBlister;
				const isZeroReset = finalFullBlisters === 0 && finalPartialPills === 0 && finalLoosePills === 0;
				let correctedLiquidBottleCount = Math.max(0, selectedMed.packCount);
				if (isLiquidPackage) {
					correctedLiquidBottleCount = isZeroReset ? 0 : Math.max(1, finalFullBlisters);
				}
				const liquidStructuralMax = isLiquidPackage
					? correctedLiquidBottleCount * liquidAmountPerBottle
					: structuralMax;

				// For blister meds, only sealed pills are capped to package size.
				// Loose pills are extra and can be above package size.
				let desiredTotal: number;
				if (isTubePackage) {
					desiredTotal = Math.max(0, finalPartialPills);
				} else if (isAmountPackage) {
					desiredTotal = Math.min(liquidStructuralMax, Math.max(0, finalPartialPills));
				} else {
					desiredTotal =
						Math.min(structuralMax, finalFullBlisters * selectedMed.pillsPerBlister + finalPartialPills) +
						finalLoosePills;
				}

				// The "base" from DB structure used to compute stockAdjustment differs by type:
				// - Bottle: looseTablets is the base (not changed during correction)
				// - Blister: use structuralMax + finalLoosePills as the new base so that
				//   updating looseTablets in the DB doesn't cause a stale-split display bug.
				let baseTotal: number;
				if (isLiquidPackage) {
					baseTotal = liquidStructuralMax;
				} else if (isDiscreteCountPackage) {
					baseTotal = selectedMed.looseTablets;
				} else if (isPackageAmountPackage) {
					baseTotal = getPackageSize(selectedMed);
				} else {
					baseTotal = structuralMax + finalLoosePills; // blister: base = sealed capacity + NEW loose pills
				}
				// stockAdjustment = what we need to make getMedTotal() return desiredTotal
				const newStockAdjustment = desiredTotal - baseTotal;

				// For blister corrections also send the new looseTablets value so the DB
				// reflects the actual loose count (avoids stale-split display on reload).
				const patchBody: {
					stockAdjustment: number;
					looseTablets?: number;
					totalPills?: number;
					packageAmountValue?: number;
					packCount?: number;
				} = {
					stockAdjustment: newStockAdjustment,
				};
				if (isZeroReset) {
					patchBody.stockAdjustment = 0;
					patchBody.packCount = 0;
					patchBody.looseTablets = 0;
					if (isPackageAmountPackage) {
						patchBody.totalPills = 0;
					}
				} else if (isTubePackage) {
					// Keep the configured amount per tube stable. A correction changes
					// the amount on hand, not the size of future tube refills.
					const correctedTubeCount = Math.max(1, Math.ceil(desiredTotal / liquidAmountPerBottle));
					patchBody.stockAdjustment = 0;
					patchBody.packCount = correctedTubeCount;
					patchBody.totalPills = desiredTotal;
					patchBody.looseTablets = desiredTotal;
					patchBody.packageAmountValue = liquidAmountPerBottle;
				} else if (isLiquidPackage) {
					// Liquid correction supports bottle-count updates.
					// Keep packageAmountValue (ml per bottle) and update capacity base by bottle count.
					patchBody.packCount = correctedLiquidBottleCount;
					patchBody.totalPills = liquidStructuralMax;
					patchBody.looseTablets = liquidStructuralMax;
				} else if (!isAmountPackage) {
					patchBody.looseTablets = finalLoosePills;
				}

				// Use the PATCH endpoint - it sets stockAdjustment, looseTablets, AND lastStockCorrectionAt
				const res = await authFetch(`/api/medications/${medId}/stock-adjustment`, {
					method: "PATCH",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify(patchBody),
				});
				if (!res.ok) {
					log.warn("[useRefill] stock correction request rejected", { medicationId: medId, status: res.status });
					return;
				}
				isStored = true;
				// A dialog dismissed meanwhile has nothing left to close.
				if (mutationLockRef.current === token && showEditStockModalRef.current) closeEditStockModal();
				// The lock covers the reload so the dialog cannot reopen with the stock from before the correction.
				await loadMeds();
			} catch (error) {
				// A failed correction keeps the dialog open so it can be retried.
				log.warn(
					isStored ? "[useRefill] reload after stock correction failed" : "[useRefill] stock correction request failed",
					{ medicationId: medId, error: getErrorMessage(error) }
				);
			} finally {
				if (mutationLockRef.current === token) {
					mutationLockRef.current = null;
					setEditStockSaving(false);
				}
			}
		},
		[
			authFetch,
			editStockFullBlisters,
			editStockPartialBlisterPills,
			editStockLoosePills,
			refreshFailed,
			closeEditStockModal,
		]
	);

	const openRefillModal = useCallback(() => {
		if (mutationLockRef.current !== null || refreshFailed) return;
		resetRefillForm();
		setShowRefillModal(true);
	}, [resetRefillForm, refreshFailed]);

	const openEditStockModal = useCallback(
		(selectedMed: Medication, coverage: { all: Coverage[] }) => {
			if (!selectedMed || mutationLockRef.current !== null || refreshFailed) return;
			setEditStockMedication(selectedMed);
			const isAmountPackage = isAmountBasedPackageType(selectedMed.packageType);
			const isDiscreteCountPackage = isDiscreteCountPackageType(selectedMed.packageType);
			// Get current stock from coverage (after consumption)
			const medCoverage = findMedCoverage(coverage.all, selectedMed);
			const dbTotal = getMedTotal(selectedMed);
			const currentStock = getCoverageStockFloor(medCoverage, dbTotal);

			// Bottle correction uses only total pills input.
			// For blister, keep loose pills separated from sealed blister/partial counts.
			const knownLoose = Math.min(currentStock, Math.max(0, selectedMed.looseTablets));
			const sealedPills = Math.max(0, currentStock - knownLoose);
			let fullBlisters: number;
			if (isLiquidContainerPackageType(selectedMed.packageType)) {
				fullBlisters = Math.max(1, selectedMed.packCount);
			} else if (isAmountPackage) {
				fullBlisters = 0;
			} else {
				fullBlisters = Math.floor(sealedPills / selectedMed.pillsPerBlister);
			}
			const partialPills = isAmountPackage ? Math.max(0, currentStock) : sealedPills % selectedMed.pillsPerBlister;

			// Pre-fill with current values. Stock is counted in whole units (the backend floors everywhere), so a
			// remainder below one unit is treated as empty and the prefill shows the floored 0.
			setEditStockFullBlisters(fullBlisters);
			setEditStockPartialBlisterPills(partialPills);
			setEditStockLoosePills(isAmountPackage || isDiscreteCountPackage ? 0 : knownLoose);
			setShowEditStockModal(true);
		},
		[refreshFailed]
	);

	// Logout unmounts the provider instead of switching identity. A request that settles afterwards must not
	// find its lock, so it neither reports to the surviving feedback stack nor updates this unmounted hook.
	useEffect(() => {
		return () => {
			mutationLockRef.current = null;
		};
	}, []);

	useEffect(() => {
		showRefillModalRef.current = showRefillModal;
	}, [showRefillModal]);

	useEffect(() => {
		showEditStockModalRef.current = showEditStockModal;
	}, [showEditStockModal]);

	useEffect(() => {
		if (!showEditStockModal) {
			setEditStockMedication(null);
		}
	}, [showEditStockModal]);

	return {
		clearRefillState,
		showRefillModal,
		setShowRefillModal,
		refillPacks,
		setRefillPacks,
		capRefillPacks,
		refillLoose,
		setRefillLoose,
		usePrescriptionRefill,
		setUsePrescriptionRefill,
		refillSaving,
		refillError,
		refillHistory: history.entries,
		refillHistoryLoading: history.loading,
		refillHistoryFailed: history.failed,
		refillHistoryExpanded,
		setRefillHistoryExpanded,
		showEditStockModal,
		setShowEditStockModal,
		editStockFullBlisters,
		setEditStockFullBlisters,
		editStockPartialBlisterPills,
		setEditStockPartialBlisterPills,
		editStockLoosePills,
		setEditStockLoosePills,
		editStockSaving,
		editStockMedication,
		loadRefillHistory,
		submitRefill,
		submitStockCorrection,
		openRefillModal,
		closeRefillModal,
		openEditStockModal,
		closeEditStockModal,
	};
}
