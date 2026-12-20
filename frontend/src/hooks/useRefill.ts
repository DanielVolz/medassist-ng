import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useAuth } from "../components/Auth";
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
import { findMedCoverage, getCoverageStockFloor } from "../utils/schedule";
import { useModalHistory } from "./useModalHistory";

// A server error status does not establish that the refill was rolled back. The backend commits the refill
// transaction before it builds and serializes the response, so a 500 can leave the refill stored, and a
// gateway status from the /api proxy (502, 503, 504, or a vendor code such as 524) says nothing about whether
// the backend committed it before the response was lost or timed out. The refill route rejects validation
// (400), missing medication (404) and conflict (409) cases before it writes anything, so 4xx stays a
// definite failure.
const isUnknownOutcomeStatus = (status: number) => status >= 500 && status <= 599;

// Resolves true when the reloaded medications were applied; see useMedications.loadMeds.
type ReloadMedications = (options?: { silent?: boolean }) => Promise<boolean>;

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
	submitRefill: (medId: number, loadMeds: ReloadMedications, usePrescription?: boolean) => Promise<void>;
	submitStockCorrection: (medId: number, selectedMed: Medication, loadMeds: () => void) => Promise<void>;
	openRefillModal: () => void;
	closeRefillModal: () => void;
	openEditStockModal: (selectedMed: Medication, coverage: { all: Coverage[] }) => void;
	closeEditStockModal: () => void;
}

export function useRefill(): UseRefillReturn {
	const { authFetch } = useAuth();
	const { t } = useTranslation();
	// Refill state
	const [showRefillModal, setShowRefillModal] = useState(false);
	const [refillPacks, setRefillPacksValue] = useState(1);
	const [refillLoose, setRefillLooseValue] = useState(0);
	const [usePrescriptionRefill, setUsePrescriptionRefillValue] = useState(false);
	const [refillSaving, setRefillSaving] = useState(false);
	const [refillError, setRefillError] = useState<string | null>(null);
	const [refillHistory, setRefillHistory] = useState<RefillEntry[]>([]);
	const [refillHistoryExpanded, setRefillHistoryExpanded] = useState(false);
	// Identifies the current refill dialog session and submit. Opening, resetting, dismissing, and
	// submitting advance it so a response that arrives later can tell it is obsolete.
	const refillGenerationRef = useRef(0);
	// Identifies the latest refill history request. Only that request may write the history, so a slow
	// response for another medication or an earlier refill cannot overwrite a newer one. Only starting a
	// replacement load or clearing the state advances it; submitting a refill does not, because a failed
	// submit must not discard the history that was requested when the medication detail opened.
	const historyRequestRef = useRef(0);
	// Same purpose for the stock correction dialog and its submit.
	const editStockGenerationRef = useRef(0);
	// True while the correction dialog shows the floored prefill of a stock below one whole unit (for example
	// 0.7 tablets) and the user has not edited any field. Saving those untouched zeros would take the zero-reset
	// path and wipe the remaining medication, and the integer-only stock-adjustment endpoint cannot keep a
	// fraction, so an untouched save sends nothing. Any user edit clears it, even one that returns to the
	// prefilled values, because that is an explicit request to clear the fractional stock.
	const editStockUntouchedRemainderRef = useRef(false);

	// Edit stock (correction) state
	const [showEditStockModal, setShowEditStockModal] = useState(false);
	const [editStockFullBlisters, setEditStockFullBlistersValue] = useState(0);
	const [editStockPartialBlisterPills, setEditStockPartialBlisterPillsValue] = useState(0);
	const [editStockLoosePills, setEditStockLoosePillsValue] = useState(0);
	const [editStockSaving, setEditStockSaving] = useState(false);
	const [editStockMedication, setEditStockMedication] = useState<Medication | null>(null);

	// Editing the form invalidates a previously reported failure.
	const setRefillPacks: UseRefillReturn["setRefillPacks"] = useCallback((value) => {
		setRefillError(null);
		setRefillPacksValue(value);
	}, []);
	const setRefillLoose: UseRefillReturn["setRefillLoose"] = useCallback((value) => {
		setRefillError(null);
		setRefillLooseValue(value);
	}, []);
	// Automatic limiting to the remaining prescription refills is not a user edit, so it must keep a
	// reported failure (for example an unknown outcome) visible.
	const capRefillPacks: UseRefillReturn["capRefillPacks"] = useCallback((value) => {
		setRefillPacksValue(value);
	}, []);
	const setUsePrescriptionRefill: UseRefillReturn["setUsePrescriptionRefill"] = useCallback((value) => {
		setRefillError(null);
		setUsePrescriptionRefillValue(value);
	}, []);

	// Only these setters are user edits; the prefill and the reset assign the raw state setters directly.
	const setEditStockFullBlisters: UseRefillReturn["setEditStockFullBlisters"] = useCallback((value) => {
		editStockUntouchedRemainderRef.current = false;
		setEditStockFullBlistersValue(value);
	}, []);
	const setEditStockPartialBlisterPills: UseRefillReturn["setEditStockPartialBlisterPills"] = useCallback((value) => {
		editStockUntouchedRemainderRef.current = false;
		setEditStockPartialBlisterPillsValue(value);
	}, []);
	const setEditStockLoosePills: UseRefillReturn["setEditStockLoosePills"] = useCallback((value) => {
		editStockUntouchedRemainderRef.current = false;
		setEditStockLoosePillsValue(value);
	}, []);

	const resetRefillForm = useCallback(() => {
		refillGenerationRef.current += 1;
		setRefillPacksValue(1);
		setRefillLooseValue(0);
		setUsePrescriptionRefillValue(false);
		setRefillSaving(false);
		setRefillError(null);
	}, []);

	const clearRefillState = useCallback(() => {
		setShowRefillModal(false);
		resetRefillForm();
		historyRequestRef.current += 1;
		setRefillHistory([]);
		setRefillHistoryExpanded(false);
		editStockGenerationRef.current += 1;
		setShowEditStockModal(false);
		editStockUntouchedRemainderRef.current = false;
		setEditStockFullBlistersValue(0);
		setEditStockPartialBlisterPillsValue(0);
		setEditStockLoosePillsValue(0);
		setEditStockSaving(false);
		setEditStockMedication(null);
	}, [resetRefillForm]);

	// Load refill history for a medication
	const loadRefillHistory = useCallback(
		async (medId: number) => {
			historyRequestRef.current += 1;
			const request = historyRequestRef.current;
			let history: RefillEntry[] = [];
			try {
				const res = await authFetch(`/api/medications/${medId}/refills`);
				if (res.ok) {
					const data = await res.json();
					history = Array.isArray(data) ? data : data.refills || [];
				}
			} catch {
				// A failed load shows an empty history.
			}
			if (historyRequestRef.current !== request) return;
			setRefillHistory(history);
		},
		[authFetch]
	);

	const dismissRefillModal = useCallback(() => {
		refillGenerationRef.current += 1;
		setShowRefillModal(false);
		setRefillSaving(false);
		setRefillError(null);
	}, []);
	const { closeModal: closeRefillModal } = useModalHistory(showRefillModal, "refill", dismissRefillModal);
	const dismissEditStockModal = useCallback(() => {
		editStockGenerationRef.current += 1;
		editStockUntouchedRemainderRef.current = false;
		setShowEditStockModal(false);
		setEditStockSaving(false);
	}, []);
	const { closeModal: closeEditStockModal } = useModalHistory(showEditStockModal, "editStock", dismissEditStockModal);

	// Submit a refill
	const submitRefill = useCallback(
		async (medId: number, loadMeds: ReloadMedications, usePrescription: boolean = false) => {
			if (refillPacks < 1 && refillLoose < 1) return;
			refillGenerationRef.current += 1;
			const generation = refillGenerationRef.current;
			const isObsolete = () => refillGenerationRef.current !== generation;
			setRefillSaving(true);
			setRefillError(null);
			let res: Response | null = null;
			try {
				res = await authFetch(`/api/medications/${medId}/refill`, {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({
						packsAdded: refillPacks,
						loosePillsAdded: refillLoose,
						quantityAdded: refillLoose,
						usePrescription,
					}),
				});
			} catch {
				// Handled below: a lost response leaves the outcome unknown.
			}
			if (res === null || isUnknownOutcomeStatus(res.status)) {
				// The request may have reached the server before the response was lost, and the endpoint has no
				// idempotency key, so retrying blindly could record the refill twice. Reload the medications
				// silently and wait for it, keeping the dialog saving (submission disabled) meanwhile. Only a
				// reload that was applied may claim the stock is current; otherwise say it could not be
				// refreshed. Nothing is retried. An obsolete session still reloads but leaves the dialog alone.
				const refreshed = await loadMeds({ silent: true });
				if (isObsolete()) return;
				setRefillError(t(refreshed ? "refill.errors.unknown" : "refill.errors.unknownRefreshFailed"));
				setRefillSaving(false);
				return;
			}
			if (isObsolete()) {
				// The dialog was closed or reopened while the request was pending. The refill itself was
				// still recorded, so refresh the medications, but leave the dialog and the refill history
				// (which may now belong to another medication) untouched.
				if (res.ok) loadMeds();
				return;
			}
			if (!res.ok) {
				// 409 means the medication or its prescription refills changed; the user must reload.
				// Shown inline because the refill dialog covers the global feedback stack.
				setRefillError(t(res.status === 409 ? "refill.errors.conflict" : "refill.errors.failed"));
				setRefillSaving(false);
				return;
			}
			// resetRefillForm also clears the saving flag and makes this submit obsolete, so nothing after the
			// history refresh may touch the dialog state. The history load guards its own write.
			resetRefillForm();
			closeRefillModal();
			// Reload medications to get updated stock
			loadMeds();
			// Reload refill history
			await loadRefillHistory(medId);
		},
		[authFetch, refillPacks, refillLoose, resetRefillForm, closeRefillModal, loadRefillHistory, t]
	);

	// Submit a stock correction - user says how many pills they have RIGHT NOW
	const submitStockCorrection = useCallback(
		async (medId: number, selectedMed: Medication, loadMeds: () => void) => {
			if (!selectedMed) return;
			if (editStockUntouchedRemainderRef.current) {
				closeEditStockModal();
				return;
			}
			editStockGenerationRef.current += 1;
			const generation = editStockGenerationRef.current;
			const isObsolete = () => editStockGenerationRef.current !== generation;
			setEditStockSaving(true);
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
				if (isObsolete()) {
					// The dialog was dismissed or reopened while the request was pending. The correction itself
					// was still stored, so refresh the medications, but leave the current dialog untouched.
					if (res.ok) loadMeds();
					return;
				}
				setEditStockSaving(false);
				if (res.ok) {
					closeEditStockModal();
					// Reload medications to get updated stock
					loadMeds();
				}
			} catch {
				// A failed correction keeps the dialog open so it can be retried.
				if (isObsolete()) return;
				setEditStockSaving(false);
			}
		},
		[authFetch, editStockFullBlisters, editStockPartialBlisterPills, editStockLoosePills, closeEditStockModal]
	);

	const openRefillModal = useCallback(() => {
		resetRefillForm();
		setShowRefillModal(true);
	}, [resetRefillForm]);

	const openEditStockModal = useCallback((selectedMed: Medication, coverage: { all: Coverage[] }) => {
		if (!selectedMed) return;
		editStockGenerationRef.current += 1;
		setEditStockSaving(false);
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

		// Pre-fill with current values
		const loosePills = isAmountPackage || isDiscreteCountPackage ? 0 : knownLoose;
		const hasUnflooredRemainder = currentStock === 0 && (medCoverage?.medsLeft ?? dbTotal) > 0;
		editStockUntouchedRemainderRef.current = hasUnflooredRemainder;
		setEditStockFullBlistersValue(fullBlisters);
		setEditStockPartialBlisterPillsValue(partialPills);
		setEditStockLoosePillsValue(loosePills);
		setShowEditStockModal(true);
	}, []);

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
		refillHistory,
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
