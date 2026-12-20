/* biome-ignore-all lint/a11y/noLabelWithoutControl: form uses custom inputs and display fields wrapped in label-like layout */
/* biome-ignore-all lint/correctness/useExhaustiveDependencies: modal-history callbacks are intentionally managed outside hook deps */
/* biome-ignore-all lint/suspicious/noArrayIndexKey: local draft intake rows do not have stable ids before persistence */

import { ActionIcon } from "@mantine/core";
import { Bell, Minus, Plus, Trash2 } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useLocation, useSearchParams } from "react-router-dom";
import { useAuth } from "../components/Auth";
import { DateInput, MonthInput } from "../components/DateInput";
import { FormNumberStepper } from "../components/FormNumberStepper";
import { MedicationEnrichmentSection } from "../components/MedicationEnrichmentSection";
import { MobileEditModal } from "../components/MobileEditModal";
import { MedicationDialogs } from "../components/medications/MedicationDialogs";
import { MedicationEditCoordinator } from "../components/medications/MedicationEditCoordinator";
import formClasses from "../components/medications/MedicationForm.module.css";
import { MedicationListSection } from "../components/medications/MedicationListSection";
import { RecordNowModal } from "../components/RecordNowModal";
import { useAppContext, useUnsavedChanges } from "../context";
import { useFeedback } from "../context/FeedbackContext";
import {
	buildMedicationSubmitPayload,
	getMedicationFormIssues,
	hasMedicationWeekdaySelectionError,
	MEDICATION_FORM_FIELD_LIMITS,
} from "../hooks/medicationFormModel";
import { useDocumentTitle } from "../hooks/useDocumentTitle";
import {
	MEDICATION_ENRICHMENT_INITIAL_LIMIT,
	MEDICATION_ENRICHMENT_LIMIT_STEP,
	MEDICATION_ENRICHMENT_MAX_LIMIT,
	useMedicationEnrichmentController,
} from "../hooks/useMedicationEnrichmentController";
import { useMedicationForm } from "../hooks/useMedicationForm";
import { registerHistoryPopGuard, useModalHistory } from "../hooks/useModalHistory";
import { useUnsavedChangesWarning } from "../hooks/useUnsavedChangesWarning";
import type {
	DoseUnit,
	FormState,
	Medication,
	MedicationEnrichmentEnrichResponse,
	MedicationEnrichmentPackageOption,
	MedicationEnrichmentSearchResponse,
	MedicationEnrichmentSearchResult,
	MedicationEnrichmentStrengthOption,
	PackageType,
} from "../types";
import {
	allowsPillFormSelection,
	DOSE_UNITS,
	getMedDisplayName,
	getPackageProfile,
	getPackageSize,
	isAmountBasedPackageType,
	isDiscreteCountPackageType,
	isLiquidContainerPackageType,
	isPackageAmountPackageType,
	isTubePackageType,
	normalizePackageType,
	PACKAGE_PROFILES,
} from "../types";
import { AppButton } from "../ui/primitives/AppButton";
import { AppCheckbox } from "../ui/primitives/AppCheckbox";
import { AppTooltip, AppTooltipIcon } from "../ui/primitives/AppTooltip";
import { formatNumber } from "../utils/formatters";
import { MAX_IMAGE_UPLOAD_BYTES, resolveImageUploadError } from "../utils/image-upload";
import {
	getIntakeScheduleMode,
	getMedicationIntakes,
	getWeekdayLabel,
	toggleWeekdaySelection,
	WEEKDAY_CODES,
} from "../utils/intake-schedule";
import { log } from "../utils/logger";
import { countMedicationEnrichmentDisplayResults } from "../utils/medication-enrichment";
import pageClasses from "./MedicationsPage.module.css";

function userStorageKey(userId: number | undefined, key: string): string {
	return userId ? `user_${userId}_${key}` : key;
}

const OBSOLETE_SECTION_STORAGE_KEY = "medicationsShowObsolete";
const OPEN_FDA_PACKAGE_CODE_PATTERN = /\s*\(([0-9A-Z]{4,}(?:-[0-9A-Z]{1,})+)\)\s*/gi;
type MedicationPageFocusTarget = "create" | "obsolete-toggle" | { medicationId: number };

function focusMedicationPageTarget(target: MedicationPageFocusTarget) {
	window.requestAnimationFrame(() => {
		let selector = '[data-medication-create="true"]';
		if (target === "obsolete-toggle") selector = '[data-obsolete-toggle="true"]';
		if (typeof target === "object") selector = `[data-medication-id="${target.medicationId}"]`;

		const element = document.querySelector<HTMLElement>(selector);
		if (element?.isConnected && element.getClientRects().length > 0) {
			element.focus();
			return;
		}

		document.querySelector<HTMLElement>('[data-medication-create="true"]')?.focus();
	});
}

function normalizeMedicationEnrichmentDoseUnit(unit: MedicationEnrichmentStrengthOption["doseUnit"]): DoseUnit | null {
	if (unit === "IU") return "units";
	if (
		unit === "mg" ||
		unit === "g" ||
		unit === "mcg" ||
		unit === "ml" ||
		unit === "units" ||
		unit === "puffs" ||
		unit === "injections"
	)
		return unit;
	return null;
}

function normalizeMedicationEnrichmentPackageText(value: string): string {
	return value.replace(OPEN_FDA_PACKAGE_CODE_PATTERN, " ").replace(/\s+/g, " ").trim();
}

function hasMatchingMedicationEnrichmentPackageStructure(
	left: MedicationEnrichmentPackageOption,
	right: MedicationEnrichmentPackageOption
): boolean {
	return (
		left.packageType === right.packageType &&
		left.packCount === right.packCount &&
		left.blistersPerPack === right.blistersPerPack &&
		left.pillsPerBlister === right.pillsPerBlister &&
		left.totalPills === right.totalPills &&
		left.looseTablets === right.looseTablets &&
		left.packageAmountValue === right.packageAmountValue &&
		left.packageAmountUnit === right.packageAmountUnit
	);
}

function matchesMedicationEnrichmentPackageOption(
	left: MedicationEnrichmentPackageOption,
	right: MedicationEnrichmentPackageOption
): boolean {
	const leftTexts = [left.label, left.description].map(normalizeMedicationEnrichmentPackageText).filter(Boolean);
	const rightTexts = [right.label, right.description].map(normalizeMedicationEnrichmentPackageText).filter(Boolean);
	const hasMatchingText = leftTexts.some((text) => rightTexts.includes(text));

	return (
		hasMatchingMedicationEnrichmentPackageStructure(left, right) ||
		(hasMatchingText && left.packageType === right.packageType)
	);
}

function applyMedicationEnrichmentSuggestions(
	form: FormState,
	suggestions: MedicationEnrichmentEnrichResponse["suggestions"]
): FormState {
	const nextForm: FormState = {
		...form,
		name: suggestions.name,
		genericName: suggestions.genericName ?? "",
	};

	if (suggestions.medicationForm === "tablet" || suggestions.medicationForm === "capsule") {
		return {
			...nextForm,
			medicationForm: suggestions.medicationForm,
			pillForm: suggestions.medicationForm,
		};
	}

	if (suggestions.medicationForm === "liquid" || suggestions.medicationForm === "topical") {
		return {
			...nextForm,
			medicationForm: suggestions.medicationForm,
		};
	}

	return nextForm;
}

function applyMedicationEnrichmentStrength(
	form: FormState,
	option: MedicationEnrichmentStrengthOption
): FormState | null {
	if (option.pillWeightMg === null) return null;
	const doseUnit = normalizeMedicationEnrichmentDoseUnit(option.doseUnit);
	if (!doseUnit) return null;

	return {
		...form,
		pillWeightMg: `${option.pillWeightMg}`,
		doseUnit,
	};
}

function applyMedicationEnrichmentPackage(form: FormState, option: MedicationEnrichmentPackageOption): FormState {
	const nextForm: FormState = {
		...form,
		packageType: option.packageType,
		packCount: `${option.packCount}`,
		blistersPerPack: option.blistersPerPack !== null ? `${option.blistersPerPack}` : "1",
		pillsPerBlister: option.pillsPerBlister !== null ? `${option.pillsPerBlister}` : "1",
		packageAmountValue: option.packageAmountValue !== null ? `${option.packageAmountValue}` : "",
		packageAmountUnit: option.packageAmountUnit ?? form.packageAmountUnit,
		totalPills: option.totalPills !== null ? `${option.totalPills}` : "",
		looseTablets: option.looseTablets !== null ? `${option.looseTablets}` : "0",
	};

	if (option.packageType === "blister") {
		return {
			...nextForm,
			totalPills: "",
			looseTablets: "0",
		};
	}

	if (option.packageType === "liquid_container") {
		return {
			...nextForm,
			medicationForm: "liquid",
		};
	}

	if (option.packageType === "tube") {
		return {
			...nextForm,
			medicationForm: "topical",
		};
	}

	return nextForm;
}

async function getMedicationEnrichmentErrorMessage(
	response: Response,
	fallback: string,
	unauthorizedFallback: string
): Promise<string> {
	if (response.status === 401) {
		return unauthorizedFallback;
	}

	try {
		const errorBody = (await response.json()) as { error?: string; message?: string };
		if (typeof errorBody?.error === "string" && errorBody.error.trim().length > 0) {
			return errorBody.error;
		}
		if (typeof errorBody?.message === "string" && errorBody.message.trim().length > 0) {
			return errorBody.message;
		}
	} catch {
		// keep translated fallback
	}

	return fallback;
}

export function MedicationsPage() {
	useDocumentTitle("nav.medications");
	const location = useLocation();
	const [searchParams, setSearchParams] = useSearchParams();
	const { t } = useTranslation();
	const { user, authFetch } = useAuth();
	const { showFeedback } = useFeedback();
	const {
		meds,
		saving,
		setSaving,
		loadMeds,
		deleteMed,
		uploadMedImage,
		deleteMedImage,
		uploadingImage,
		existingPeople,
		coverageByMed,
		settings,
		recordAsNeededIntake,
		refreshFailed,
	} = useAppContext();

	// Use the medication form hook
	const {
		form,
		setForm,
		originalForm,
		setOriginalForm,
		editingId,
		setEditingId,
		formSaved,
		setFormSaved,
		formChanged,
		fieldErrors,
		hasValidationErrors,
		takenByInput,
		setTakenByInput,
		addTakenByPerson,
		removeTakenByPerson,
		handleTakenByKeyDown,
		handleValueChange,
		addBlister,
		removeBlister,
		setBlisterValue,
		addIntake,
		removeIntake,
		setIntakeValue,
		resetForm,
		startEdit,
	} = useMedicationForm();

	// While the last medication reload failed, the list may hold outdated stock. An existing medication's form is
	// built from it and saves its stock fields too, so the entries into the edit form and saving it wait for a
	// successful refresh. A new medication does not depend on that list.
	const saveBlocked = refreshFailed && editingId !== null;
	const refreshFailedRef = useRef(refreshFailed);
	refreshFailedRef.current = refreshFailed;

	// Warn user about unsaved changes when navigating away
	useUnsavedChangesWarning(formChanged);

	// View mode: grid (default) or form (edit/new)
	// If navigating in with a medication deep-link, suppress rendering until the target form is ready
	const [pendingEditTransition, setPendingEditTransition] = useState(
		() => searchParams.has("editMedId") || searchParams.has("viewMedId")
	);
	const [viewMode, setViewMode] = useState<"grid" | "form">(pendingEditTransition ? "form" : "grid");
	const [lightboxImage, setLightboxImage] = useState<{ src: string; alt: string } | null>(null);
	const lightboxReturnFocusRef = useRef<HTMLElement | null>(null);
	const reportReturnFocusRef = useRef<HTMLElement | null>(null);
	const closeLightbox = useCallback(() => {
		setLightboxImage(null);
		window.requestAnimationFrame(() => {
			if (lightboxReturnFocusRef.current?.isConnected) lightboxReturnFocusRef.current.focus();
			else focusMedicationPageTarget("create");
		});
	}, []);
	const [activeTab, setActiveTab] = useState<"general" | "stock" | "prescription" | "schedule">("general");

	// Tab keyboard navigation handler
	const handleTabKeyDown = useCallback((e: React.KeyboardEvent<HTMLButtonElement>, tabName: typeof activeTab) => {
		const tabs: Array<typeof activeTab> = ["general", "stock", "schedule", "prescription"];
		const currentIndex = tabs.indexOf(tabName);
		let nextIndex: number | null = null;

		if (e.key === "ArrowRight") {
			e.preventDefault();
			nextIndex = (currentIndex + 1) % tabs.length;
		} else if (e.key === "ArrowLeft") {
			e.preventDefault();
			nextIndex = (currentIndex - 1 + tabs.length) % tabs.length;
		} else if (e.key === "Home") {
			e.preventDefault();
			nextIndex = 0;
		} else if (e.key === "End") {
			e.preventDefault();
			nextIndex = tabs.length - 1;
		}

		if (nextIndex !== null) {
			setActiveTab(tabs[nextIndex]);
			// Focus the next tab button
			setTimeout(() => {
				const nextTabButton = document.querySelector(
					`button[role="tab"][aria-controls="med-editor-panel-${tabs[nextIndex]}"]`
				) as HTMLButtonElement;
				nextTabButton?.focus();
			}, 0);
		}
	}, []);

	const [recordNowMedication, setRecordNowMedication] = useState<Medication | null>(null);
	const canRecordNow = useCallback(
		(medication: Medication) => {
			if (viewMode !== "grid" || medication.isObsolete || getMedicationIntakes(medication).length > 0) return false;
			if (!medication.medicationEndDate) return true;
			const timezone = settings.timezone || settings.serverTimezone || undefined;
			const today = new Date().toLocaleDateString("en-CA", { timeZone: timezone });
			return medication.medicationEndDate.slice(0, 10) >= today;
		},
		[settings.serverTimezone, settings.timezone, viewMode]
	);

	// Mobile modal state (declared early because it's used in useEffect below)
	const [showEditModal, setShowEditModal] = useState(pendingEditTransition && window.innerWidth <= 768);
	const editorReturnFocusRef = useRef<HTMLElement | null>(null);
	const editorWasOpenRef = useRef(viewMode === "form" || showEditModal);
	const pendingPageFocusRef = useRef<MedicationPageFocusTarget | null>(null);
	const deleteTriggerRef = useRef<HTMLElement | null>(null);
	const obsoleteTriggerRef = useRef<HTMLElement | null>(null);
	const deleteConfirmFocusTargetRef = useRef<MedicationPageFocusTarget | null>(null);
	const obsoleteWasConfirmedRef = useRef(false);
	const showEditModalRef = useRef(false);
	const mobileEditHistoryUrlRef = useRef<string | null>(null);
	useEffect(() => {
		showEditModalRef.current = showEditModal;
	}, [showEditModal]);
	useEffect(() => {
		const editorOpen = viewMode === "form" || showEditModal;
		if (editorWasOpenRef.current && !editorOpen) {
			const pendingTarget = pendingPageFocusRef.current;
			pendingPageFocusRef.current = null;
			if (pendingTarget) {
				focusMedicationPageTarget(pendingTarget);
			} else {
				const returnTarget = editorReturnFocusRef.current;
				window.requestAnimationFrame(() => {
					if (returnTarget?.isConnected) {
						returnTarget.focus();
						return;
					}
					focusMedicationPageTarget("create");
				});
			}
		}
		editorWasOpenRef.current = editorOpen;
	}, [showEditModal, viewMode]);
	useEffect(() => {
		if (showEditModal) mobileEditHistoryUrlRef.current = window.location.href;
	}, [location.key, location.pathname, location.search, showEditModal]);
	const processedMedicationLinkRef = useRef<string | null>(null);
	const hasDesktopFormHistoryState = useRef(false);

	const getMedicationLinkState = useCallback((params: URLSearchParams) => {
		const viewMedId = params.get("viewMedId");
		if (viewMedId) {
			return { mode: "view" as const, linkedMedId: viewMedId };
		}

		const editMedId = params.get("editMedId");
		if (editMedId) {
			return { mode: "edit" as const, linkedMedId: editMedId };
		}

		return { mode: null, linkedMedId: null };
	}, []);

	// Sync formChanged state to the global context for navigation blocking
	const { setHasUnsavedChanges } = useUnsavedChanges();
	useEffect(() => {
		setHasUnsavedChanges(formChanged);
		return () => setHasUnsavedChanges(false); // Clear on unmount
	}, [formChanged, setHasUnsavedChanges]);

	// Push history state when form changes to capture browser back button
	const hasUnsavedHistoryState = useRef(false);
	useEffect(() => {
		if (formChanged && !hasUnsavedHistoryState.current && !showEditModal) {
			// Push a history state so we can intercept browser back
			window.history.pushState({ unsavedChanges: true }, "");
			hasUnsavedHistoryState.current = true;
		} else if (!formChanged && hasUnsavedHistoryState.current) {
			// Clean up history state when form is saved/reset
			hasUnsavedHistoryState.current = false;
		}
	}, [formChanged, showEditModal]);

	// Push a history state when desktop form is open so browser back returns to grid view.
	useEffect(() => {
		const isDesktop = window.innerWidth > 768;
		if (isDesktop && viewMode === "form" && !showEditModal && !hasDesktopFormHistoryState.current) {
			window.history.pushState({ desktopForm: true }, "");
			hasDesktopFormHistoryState.current = true;
		}
		if ((viewMode === "grid" || showEditModal) && hasDesktopFormHistoryState.current) {
			hasDesktopFormHistoryState.current = false;
		}
	}, [viewMode, showEditModal]);

	// Image state for new medications
	const [pendingImage, setPendingImage] = useState<File | null>(null);
	const [pendingImagePreview, setPendingImagePreview] = useState<string | null>(null);
	// Track if close was confirmed programmatically (to avoid double confirmation)
	const closeConfirmedRef = useRef(false);
	// Pending action to execute after user confirms "Leave" in unsaved changes modal. An action that opens an
	// existing medication for editing needs fresh data when it runs, not when it was queued.
	const pendingActionRef = useRef<{ run: () => void; needsFreshData?: boolean } | null>(null);
	// Confirmation modal for unsaved changes
	const [showUnsavedConfirm, setShowUnsavedConfirm] = useState(false);
	const [unsavedConfirmSource, setUnsavedConfirmSource] = useState<"mobile-edit" | "desktop-form" | null>(null);
	const unsavedConfirmTriggerRef = useRef<HTMLElement | null>(null);
	const unsavedConfirmWasCancelledRef = useRef(false);
	const formChangedRef = useRef(formChanged);
	formChangedRef.current = formChanged;
	const showUnsavedConfirmRef = useRef(showUnsavedConfirm);
	showUnsavedConfirmRef.current = showUnsavedConfirm;
	const cancellingUnsavedConfirmRef = useRef(false);
	const mobileEditPopGuardRef = useRef<() => boolean>(() => false);
	mobileEditPopGuardRef.current = () => {
		if (
			!showEditModalRef.current ||
			!formChangedRef.current ||
			showUnsavedConfirmRef.current ||
			closeConfirmedRef.current ||
			cancellingUnsavedConfirmRef.current
		) {
			return false;
		}
		const editorUrl = mobileEditHistoryUrlRef.current;
		if (!editorUrl) return false;

		window.history.pushState({ modal: "edit" }, "", editorUrl);
		requestUnsavedConfirmation("mobile-edit");
		return true;
	};
	const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);
	const [deleteCandidate, setDeleteCandidate] = useState<Medication | null>(null);
	const [showObsoleteConfirm, setShowObsoleteConfirm] = useState(false);
	const [obsoleteCandidate, setObsoleteCandidate] = useState<Medication | null>(null);
	const [showNoScheduleConfirm, setShowNoScheduleConfirm] = useState(false);
	const noScheduleTriggerRef = useRef<HTMLElement | null>(null);

	function requestUnsavedConfirmation(source: "mobile-edit" | "desktop-form") {
		unsavedConfirmTriggerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
		unsavedConfirmWasCancelledRef.current = false;
		setUnsavedConfirmSource(source);
		setShowUnsavedConfirm(true);
	}

	function restoreUnsavedConfirmationFocus() {
		if (!unsavedConfirmWasCancelledRef.current) return;
		unsavedConfirmWasCancelledRef.current = false;
		const trigger = unsavedConfirmTriggerRef.current;
		if (trigger?.isConnected && trigger.getClientRects().length > 0) {
			trigger.focus();
			return;
		}
		focusMedicationPageTarget("create");
	}

	function restoreNoScheduleConfirmationFocus() {
		const trigger = noScheduleTriggerRef.current;
		if (trigger?.isConnected && trigger.getClientRects().length > 0) {
			trigger.focus();
			return;
		}
		restoreNoScheduleFocus();
	}

	function restoreDeleteConfirmationFocus() {
		const focusTarget = deleteConfirmFocusTargetRef.current;
		deleteConfirmFocusTargetRef.current = null;
		pendingPageFocusRef.current = null;
		if (focusTarget) {
			focusMedicationPageTarget(focusTarget);
			return;
		}
		const trigger = deleteTriggerRef.current;
		if (trigger?.isConnected && trigger.getClientRects().length > 0) trigger.focus();
		else focusMedicationPageTarget("create");
	}

	function restoreObsoleteConfirmationFocus() {
		if (obsoleteWasConfirmedRef.current) {
			obsoleteWasConfirmedRef.current = false;
			pendingPageFocusRef.current = null;
			focusMedicationPageTarget("obsolete-toggle");
			return;
		}
		const trigger = obsoleteTriggerRef.current;
		if (trigger?.isConnected && trigger.getClientRects().length > 0) trigger.focus();
		else focusMedicationPageTarget("create");
	}
	const [allMeds, setAllMeds] = useState<Medication[]>(meds);
	const [imageUploadError, setImageUploadError] = useState<string | null>(null);
	const {
		medicationEnrichment,
		setMedicationEnrichment,
		medicationEnrichmentQueryRef,
		resetMedicationEnrichment,
		handleMedicationEnrichmentQueryChange,
	} = useMedicationEnrichmentController();

	const performMedicationEnrichmentSearch = useCallback(
		async (
			requestedLimit: number,
			preserveExistingResults = false,
			previousVisibleResultCount = countMedicationEnrichmentDisplayResults(medicationEnrichment.results),
			queryOverride?: string
		) => {
			const trimmedQuery = (queryOverride ?? medicationEnrichmentQueryRef.current).trim();
			if (!trimmedQuery) return;
			const limit = Math.min(requestedLimit, MEDICATION_ENRICHMENT_MAX_LIMIT);
			medicationEnrichmentQueryRef.current = trimmedQuery;

			setMedicationEnrichment((previous) => ({
				...previous,
				query: trimmedQuery,
				results: preserveExistingResults ? previous.results : [],
				hasMoreResults: preserveExistingResults ? previous.hasMoreResults : false,
				resultLimit: limit,
				isSearching: true,
				hasSearched: preserveExistingResults ? previous.hasSearched : false,
				searchError: null,
				applyingCode: null,
				applyingPackageLabel: null,
				...(preserveExistingResults
					? {}
					: {
							activeResultCode: null,
							appliedSelection: null,
							enrichError: null,
							meta: null,
							strengthOptions: [],
							packageOptions: [],
							appliedStrengthLabel: null,
							appliedPackageLabel: null,
						}),
			}));

			try {
				const params = new URLSearchParams({ q: trimmedQuery, limit: String(limit) });
				const response = await authFetch(`/api/medication-enrichment/search?${params.toString()}`);

				if (!response.ok) {
					throw new Error(
						await getMedicationEnrichmentErrorMessage(
							response,
							t("form.enrichment.searchError"),
							t("form.enrichment.authRequired")
						)
					);
				}

				const data = (await response.json()) as MedicationEnrichmentSearchResponse;
				const nextResults = Array.isArray(data.results) ? data.results : [];
				const nextVisibleResultCount = countMedicationEnrichmentDisplayResults(nextResults);
				const reachedResultLimitCap = limit >= MEDICATION_ENRICHMENT_MAX_LIMIT;
				const shouldLoadUntilVisibleResultChanges =
					preserveExistingResults &&
					Boolean(data.hasMore) &&
					!reachedResultLimitCap &&
					nextVisibleResultCount <= previousVisibleResultCount;

				if (shouldLoadUntilVisibleResultChanges) {
					await performMedicationEnrichmentSearch(
						Math.min(limit + MEDICATION_ENRICHMENT_LIMIT_STEP, MEDICATION_ENRICHMENT_MAX_LIMIT),
						true,
						previousVisibleResultCount,
						trimmedQuery
					);
					return;
				}

				setMedicationEnrichment((previous) => {
					const loadedAdditionalResults = !preserveExistingResults || nextResults.length > previous.results.length;

					return {
						...previous,
						query: data.query,
						results: nextResults,
						hasMoreResults: Boolean(data.hasMore) && !reachedResultLimitCap && loadedAdditionalResults,
						resultLimit: limit,
						isSearching: false,
						hasSearched: true,
						searchError: null,
					};
				});
				medicationEnrichmentQueryRef.current = data.query;
			} catch (error) {
				const message =
					error instanceof Error && error.message.trim().length > 0 ? error.message : t("form.enrichment.searchError");

				setMedicationEnrichment((previous) => ({
					...previous,
					results: preserveExistingResults ? previous.results : [],
					hasMoreResults: false,
					resultLimit: limit,
					isSearching: false,
					hasSearched: true,
					searchError: message,
				}));
			}
		},
		[authFetch, medicationEnrichment.query, medicationEnrichment.results, t]
	);

	const handlePendingMedicationImageSelection = useCallback(
		(event: React.ChangeEvent<HTMLInputElement>) => {
			const file = event.target.files?.[0];
			event.target.value = "";
			if (!file) return;
			if (file.size > MAX_IMAGE_UPLOAD_BYTES) {
				setImageUploadError(t("form.imageUploadErrors.tooLarge"));
				setPendingImage(null);
				setPendingImagePreview(null);
				return;
			}

			setImageUploadError(null);
			setPendingImage(file);
			const reader = new FileReader();
			reader.onload = (ev) => setPendingImagePreview(ev.target?.result as string);
			reader.readAsDataURL(file);
		},
		[t]
	);

	useEffect(() => {
		setImageUploadError(null);
	}, [editingId]);
	const [showObsolete, setShowObsolete] = useState(true);
	const [readOnlyView, setReadOnlyView] = useState(false);
	const [showReportModal, setShowReportModal] = useState(false);
	const closeReportModal = useCallback(() => {
		setShowReportModal(false);
	}, []);
	const restoreReportFocus = useCallback(() => {
		const trigger = reportReturnFocusRef.current;
		if (!trigger) return;
		reportReturnFocusRef.current = null;
		if (trigger?.isConnected && trigger.getClientRects().length > 0) trigger.focus();
		else focusMedicationPageTarget("create");
	}, []);
	useModalHistory(!!lightboxImage, "medication-image-lightbox", closeLightbox);
	const { closeModal: closeUnsavedConfirm } = useModalHistory(
		showUnsavedConfirm,
		"medication-unsaved-confirm",
		handleCancelClose
	);
	function cancelUnsavedConfirm() {
		cancellingUnsavedConfirmRef.current = true;
		closeUnsavedConfirm();
	}
	const [showNameValidation, setShowNameValidation] = useState(false);

	useEffect(() => {
		const saved = localStorage.getItem(userStorageKey(user?.id, OBSOLETE_SECTION_STORAGE_KEY));
		if (saved !== null) {
			setShowObsolete(saved === "true");
		}
	}, [user?.id]);

	const toggleObsoleteSection = useCallback(() => {
		setShowObsolete((prev) => {
			const next = !prev;
			localStorage.setItem(userStorageKey(user?.id, OBSOLETE_SECTION_STORAGE_KEY), String(next));
			return next;
		});
	}, [user?.id]);

	const handleMedicationEnrichmentSearch = useCallback(async () => {
		await performMedicationEnrichmentSearch(
			MEDICATION_ENRICHMENT_INITIAL_LIMIT,
			false,
			countMedicationEnrichmentDisplayResults(medicationEnrichment.results),
			medicationEnrichmentQueryRef.current
		);
	}, [medicationEnrichment.results, performMedicationEnrichmentSearch]);

	const loadAllMeds = useCallback(async () => {
		try {
			const res = await authFetch("/api/medications?includeObsolete=true");
			const data = (await res.json()) as unknown;
			setAllMeds(Array.isArray(data) ? (data as Medication[]) : []);
		} catch {
			setAllMeds([]);
		}
	}, [authFetch]);

	useEffect(() => {
		void loadAllMeds();
	}, [loadAllMeds]);

	const tryUploadMedImage = useCallback(
		async (medId: number, file: File) => {
			setImageUploadError(null);
			if (file.size > MAX_IMAGE_UPLOAD_BYTES) {
				setImageUploadError(t("form.imageUploadErrors.tooLarge"));
				return false;
			}
			try {
				await uploadMedImage(medId, file);
				void loadAllMeds();
				setImageUploadError(null);
				return true;
			} catch (error) {
				const code = error instanceof Error ? error.message : "UNKNOWN";
				setImageUploadError(resolveImageUploadError(code, t));
				return false;
			}
		},
		[t, uploadMedImage, loadAllMeds]
	);

	const handleUploadMedImage = useCallback(
		async (medId: number, file: File) => {
			await tryUploadMedImage(medId, file);
		},
		[tryUploadMedImage]
	);

	const handleDeleteMedImage = useCallback(
		async (medId: number) => {
			await deleteMedImage(medId);
			void loadAllMeds();
		},
		[deleteMedImage, loadAllMeds]
	);

	const applicableMedicationEnrichmentStrengthOptions = useMemo(() => {
		if (!allowsPillFormSelection(form.packageType)) return [];

		return [...medicationEnrichment.strengthOptions]
			.filter(
				(option) => option.pillWeightMg !== null && normalizeMedicationEnrichmentDoseUnit(option.doseUnit) !== null
			)
			.sort((left, right) => {
				const leftWeight = left.pillWeightMg ?? Number.POSITIVE_INFINITY;
				const rightWeight = right.pillWeightMg ?? Number.POSITIVE_INFINITY;
				if (leftWeight !== rightWeight) {
					return leftWeight - rightWeight;
				}
				return left.label.localeCompare(right.label, undefined, { numeric: true });
			});
	}, [form.packageType, medicationEnrichment.strengthOptions]);

	const handleMedicationEnrichmentLoadMore = useCallback(async () => {
		if (
			medicationEnrichment.isSearching ||
			!medicationEnrichment.hasMoreResults ||
			medicationEnrichment.resultLimit >= MEDICATION_ENRICHMENT_MAX_LIMIT
		)
			return;
		await performMedicationEnrichmentSearch(
			Math.min(medicationEnrichment.resultLimit + MEDICATION_ENRICHMENT_LIMIT_STEP, MEDICATION_ENRICHMENT_MAX_LIMIT),
			true
		);
	}, [
		medicationEnrichment.hasMoreResults,
		medicationEnrichment.isSearching,
		medicationEnrichment.resultLimit,
		performMedicationEnrichmentSearch,
	]);

	const handleMedicationEnrichmentApply = useCallback(
		async (result: MedicationEnrichmentSearchResult, preferredPackageOption?: MedicationEnrichmentPackageOption) => {
			setMedicationEnrichment((previous) => ({
				...previous,
				applyingCode: result.code,
				applyingPackageLabel: preferredPackageOption?.label ?? null,
				activeResultCode: result.code,
				enrichError: null,
				appliedSelection: null,
				meta: null,
				strengthOptions: [],
				packageOptions: [],
				appliedStrengthLabel: null,
				appliedPackageLabel: null,
			}));

			try {
				const response = await authFetch("/api/medication-enrichment/enrich", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({
						query: medicationEnrichment.query.trim() || result.name,
						name: result.name,
						genericName: result.genericName ?? null,
						code: result.code,
						source: result.source,
					}),
				});

				if (!response.ok) {
					throw new Error(
						await getMedicationEnrichmentErrorMessage(
							response,
							t("form.enrichment.applyError"),
							t("form.enrichment.authRequired")
						)
					);
				}

				const data = (await response.json()) as MedicationEnrichmentEnrichResponse;
				let nextForm = applyMedicationEnrichmentSuggestions(form, data.suggestions);
				let appliedPackageLabel: string | null = null;
				let appliedStrengthLabel: string | null = null;
				const matchedPreferredPackageOption = preferredPackageOption
					? (data.suggestions.packageOptions.find((option) =>
							matchesMedicationEnrichmentPackageOption(option, preferredPackageOption)
						) ?? null)
					: null;

				if (matchedPreferredPackageOption) {
					nextForm = applyMedicationEnrichmentPackage(nextForm, matchedPreferredPackageOption);
					appliedPackageLabel = matchedPreferredPackageOption.label;
				} else if (data.suggestions.packageOptions.length === 1) {
					nextForm = applyMedicationEnrichmentPackage(nextForm, data.suggestions.packageOptions[0]);
					appliedPackageLabel = data.suggestions.packageOptions[0].label;
				}

				if (allowsPillFormSelection(nextForm.packageType) && data.suggestions.strengthOptions.length === 1) {
					const autoAppliedForm = applyMedicationEnrichmentStrength(nextForm, data.suggestions.strengthOptions[0]);
					if (autoAppliedForm) {
						nextForm = autoAppliedForm;
						appliedStrengthLabel = data.suggestions.strengthOptions[0].label;
					}
				}

				setForm(nextForm);
				setMedicationEnrichment((previous) => ({
					...previous,
					applyingCode: null,
					applyingPackageLabel: null,
					activeResultCode: result.code,
					appliedSelection: data.selection,
					enrichError: null,
					meta: data.meta,
					strengthOptions: data.suggestions.strengthOptions,
					packageOptions: data.suggestions.packageOptions,
					appliedStrengthLabel,
					appliedPackageLabel,
				}));
			} catch (error) {
				const message =
					error instanceof Error && error.message.trim().length > 0 ? error.message : t("form.enrichment.applyError");

				setMedicationEnrichment((previous) => ({
					...previous,
					applyingCode: null,
					applyingPackageLabel: null,
					activeResultCode: null,
					appliedSelection: null,
					enrichError: message,
					meta: null,
					strengthOptions: [],
					packageOptions: [],
					appliedStrengthLabel: null,
					appliedPackageLabel: null,
				}));
			}
		},
		[authFetch, form, medicationEnrichment.query, setForm, t]
	);

	const handleMedicationEnrichmentStrengthApply = useCallback(
		(option: MedicationEnrichmentStrengthOption) => {
			setForm((currentForm) => {
				const nextForm = applyMedicationEnrichmentStrength(currentForm, option);
				return nextForm ?? currentForm;
			});
			setMedicationEnrichment((previous) => ({
				...previous,
				appliedStrengthLabel: option.label,
			}));
		},
		[setForm]
	);

	const handleMedicationEnrichmentPackageApply = useCallback(
		(option: MedicationEnrichmentPackageOption) => {
			setForm((currentForm) => applyMedicationEnrichmentPackage(currentForm, option));
			setMedicationEnrichment((previous) => ({
				...previous,
				appliedPackageLabel: option.label,
				applyingPackageLabel: null,
				appliedStrengthLabel: null,
			}));
		},
		[setForm]
	);

	const medicationEnrichmentViewModel = useMemo(
		() => ({
			...medicationEnrichment,
			strengthOptions: applicableMedicationEnrichmentStrengthOptions,
		}),
		[applicableMedicationEnrichmentStrengthOptions, medicationEnrichment]
	);

	// Calculate total tablets
	const totalTablets = useMemo(() => {
		if (isAmountBasedPackageType(form.packageType)) {
			// For bottle type, looseTablets is the current stock
			return Number(form.looseTablets) || 0;
		}
		// For blister type
		const packCount = Number(form.packCount) || 0;
		const blistersPerPack = Number(form.blistersPerPack) || 0;
		const pillsPerBlister = Number(form.pillsPerBlister) || 1;
		return packCount * blistersPerPack * pillsPerBlister;
	}, [form.packageType, form.packCount, form.blistersPerPack, form.pillsPerBlister, form.looseTablets]);
	const decrementValueLabel = t("editStock.decreaseValue");
	const incrementValueLabel = t("editStock.increaseValue");

	const formIssues = useMemo(() => getMedicationFormIssues(form, t), [form, t]);
	const { dateConsistencyError } = formIssues;

	const allowFractionalIntake = useMemo(() => {
		if (isLiquidContainerPackageType(form.packageType)) return true;
		if (isTubePackageType(form.packageType)) return form.medicationForm === "liquid";
		return form.pillForm === "tablet";
	}, [form.packageType, form.medicationForm, form.pillForm]);

	const getDiscreteUnitLabel = useCallback(
		(packageType: PackageType, count: number) => {
			if (packageType === "inhaler") return count === 1 ? t("common.puff") : t("common.puffs");
			if (packageType === "injection") return count === 1 ? t("common.injection") : t("common.injections");
			return count === 1 ? t("common.pill") : t("common.pills");
		},
		[t]
	);

	const getUsageLabel = useCallback(
		(intakeUnit: "ml" | "tsp" | "tbsp") => {
			if (isLiquidContainerPackageType(form.packageType)) {
				if (intakeUnit === "tsp") return t("form.blisters.usageTsp");
				if (intakeUnit === "tbsp") return t("form.blisters.usageTbsp");
				return t("form.blisters.usageMl");
			}
			if (isTubePackageType(form.packageType)) {
				return form.medicationForm === "liquid" ? t("form.blisters.usageMl") : t("form.blisters.usageApplication");
			}
			if (form.packageType === "inhaler") return t("common.puffs");
			if (form.packageType === "injection") return t("common.injections");
			if (form.pillForm === "capsule") return t("form.blisters.usageCapsules");
			return t("form.blisters.usageTablets");
		},
		[form.packageType, form.medicationForm, form.pillForm, t]
	);

	const usesAmountLabels = isPackageAmountPackageType(form.packageType);
	const usesCountLabels = isDiscreteCountPackageType(form.packageType) && form.packageType !== "bottle";
	const totalCapacityLabel = usesAmountLabels ? t("form.totalAmount") : t("form.totalCapacity");
	let currentStockLabel = t("form.currentPills");
	if (usesAmountLabels) {
		currentStockLabel = t("form.currentAmount");
	} else if (usesCountLabels) {
		currentStockLabel = t("form.currentStockCount");
	}
	let totalLabel = t("form.total");
	if (usesAmountLabels) {
		totalLabel = t("form.totalAmountLabel");
	} else if (usesCountLabels) {
		totalLabel = t("form.totalCount");
	}
	const weekdayOptions = useMemo(
		() =>
			WEEKDAY_CODES.map((day) => ({
				value: day,
				shortLabel: getWeekdayLabel(day, t, "short"),
				longLabel: getWeekdayLabel(day, t, "long"),
			})),
		[t]
	);
	const hasWeekdaySelectionError = hasMedicationWeekdaySelectionError;

	const getMedicationPackageTypeLabel = useCallback(
		(med: Medication) => {
			return t(getPackageProfile(med.packageType).labelKey);
		},
		[t]
	);

	const getMedicationStockSuffix = useCallback(
		(med: Medication) => {
			if (isTubePackageType(med.packageType)) return "";
			if (isLiquidContainerPackageType(med.packageType)) return " ml";
			return ` ${getDiscreteUnitLabel(normalizePackageType(med.packageType), getPackageSize(med))}`;
		},
		[getDiscreteUnitLabel]
	);

	const getMedicationUsageUnitLabel = useCallback(
		(med: Medication, usage: number) => {
			if (isTubePackageType(med.packageType)) {
				return med.medicationForm === "liquid" ? "ml" : t("form.blisters.usageApplication");
			}
			if (isLiquidContainerPackageType(med.packageType)) return "ml";
			return getDiscreteUnitLabel(normalizePackageType(med.packageType), usage);
		},
		[getDiscreteUnitLabel, t]
	);

	const clearMedicationLinkParams = useCallback(() => {
		setSearchParams(
			(prevParams) => {
				if (!prevParams.has("editMedId") && !prevParams.has("viewMedId")) return prevParams;
				const nextParams = new URLSearchParams(prevParams);
				nextParams.delete("editMedId");
				nextParams.delete("viewMedId");
				return nextParams;
			},
			{ replace: true }
		);
	}, [setSearchParams]);

	// Open mobile edit modal
	function openEditModal() {
		if (showEditModalRef.current) return;
		showEditModalRef.current = true;
		setShowEditModal(true);
		window.history.pushState({ modal: "edit" }, "");
	}

	// Close mobile edit modal
	function closeEditModal() {
		if (showEditModal) {
			// Check for unsaved changes before closing
			if (formChanged) {
				requestUnsavedConfirmation("mobile-edit");
				return;
			}
			clearMedicationLinkParams();
			// Mark as confirmed to avoid double confirmation in popstate handler
			closeConfirmedRef.current = true;
			window.history.back();
		}
	}

	// Handle confirmed close (user clicked "Leave" in confirmation modal)
	function handleConfirmClose() {
		// The reload failed while the confirmation was open: opening the medication now would start the form from an
		// outdated stock. Cancel through the regular path (it also removes the confirmation's history entry), as if
		// the user had stayed. The disabled edit button that queued the action must not get the focus back.
		if (pendingActionRef.current?.needsFreshData && refreshFailedRef.current) {
			unsavedConfirmTriggerRef.current = null;
			cancelUnsavedConfirm();
			return;
		}
		const source = unsavedConfirmSource;
		unsavedConfirmWasCancelledRef.current = false;
		const pendingAction = pendingActionRef.current;
		setShowUnsavedConfirm(false);
		setUnsavedConfirmSource(null);
		pendingActionRef.current = null;
		closeConfirmedRef.current = true;
		hasUnsavedHistoryState.current = false;

		if (pendingAction) {
			// There's a pending action (e.g. switching to another medication) — reset and run it
			resetForm();
			resetMedicationEnrichment();
			setReadOnlyView(false);
			pendingAction.run();
		} else if (source === "mobile-edit" && showEditModal) {
			clearMedicationLinkParams();
			setShowEditModal(false);
			setViewMode("grid");
			resetForm();
			resetMedicationEnrichment();
			setReadOnlyView(false);
			// Leave both the confirmation and its underlying editor history entry.
			window.history.go(-2);
		} else {
			// Desktop form — reset and go back to grid
			handleResetForm();
		}
	}

	// Handle cancelled close (user clicked "Stay" in confirmation modal)
	function handleCancelClose() {
		unsavedConfirmWasCancelledRef.current = true;
		setShowUnsavedConfirm(false);
		pendingActionRef.current = null;
		if (unsavedConfirmSource === "mobile-edit") {
			setShowEditModal(true);
		}
		setUnsavedConfirmSource(null);
	}

	function clearRegularSchedule() {
		setForm((previous) => ({ ...previous, intakes: [] }));
	}

	function restoreNoScheduleFocus() {
		requestAnimationFrame(() => {
			const checkboxes = Array.from(
				document.querySelectorAll<HTMLElement>('[data-testid="no-regular-schedule"] input')
			);
			const checkbox = checkboxes.find((candidate) => candidate.getClientRects().length > 0) ?? checkboxes[0];
			checkbox?.focus();
		});
	}

	function requestClearRegularSchedule() {
		if (form.intakes.length === 0) return;
		noScheduleTriggerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
		if (editingId !== null && originalForm.intakes.length > 0) {
			setShowNoScheduleConfirm(true);
			return;
		}
		clearRegularSchedule();
		restoreNoScheduleFocus();
	}

	function handleNoRegularScheduleChange(checked: boolean) {
		if (checked) {
			requestClearRegularSchedule();
			return;
		}
		if (form.intakes.length === 0) {
			addIntake(form.takenBy.length === 1 ? form.takenBy[0] : undefined);
		}
	}

	function handleRemoveIntake(idx: number) {
		if (form.intakes.length > 1) {
			removeIntake(idx);
			return;
		}
		requestClearRegularSchedule();
	}

	function handleConfirmNoSchedule() {
		clearRegularSchedule();
		setShowNoScheduleConfirm(false);
	}

	function cancelNoScheduleConfirmation() {
		setShowNoScheduleConfirm(false);
	}

	function handleCancelNoSchedule() {
		cancelNoScheduleConfirmation();
	}

	// Helper to reset form and clear history state
	function handleResetForm() {
		hasDesktopFormHistoryState.current = false;
		if (hasUnsavedHistoryState.current) {
			hasUnsavedHistoryState.current = false;
			// Go back to remove the unsaved changes history entry
			window.history.back();
		}
		resetForm();
		resetMedicationEnrichment();
		setShowNameValidation(false);
		setActiveTab("general");
		setReadOnlyView(false);
		setViewMode("grid");
	}

	// Guard for desktop form Back/Cancel — shows unsaved changes modal if needed
	function handleDesktopFormLeave() {
		if (readOnlyView) {
			handleResetForm();
			return;
		}
		if (formChanged) {
			requestUnsavedConfirmation("desktop-form");
			return;
		}
		handleResetForm();
	}

	function getDeleteFocusTarget(medication: Medication): MedicationPageFocusTarget {
		const sameGroup = allMeds.filter((candidate) => candidate.isObsolete === medication.isObsolete);
		const index = sameGroup.findIndex((candidate) => candidate.id === medication.id);
		const adjacent = sameGroup[index + 1] ?? sameGroup[index - 1];
		if (adjacent && (!adjacent.isObsolete || showObsolete)) return { medicationId: adjacent.id };

		const otherGroup = allMeds.find((candidate) => candidate.isObsolete !== medication.isObsolete);
		if (otherGroup && (!otherGroup.isObsolete || showObsolete)) return { medicationId: otherGroup.id };
		return "create";
	}

	function requestDeleteMed(med: Medication, trigger: HTMLElement) {
		deleteTriggerRef.current = trigger;
		setDeleteCandidate(med);
		setShowDeleteConfirm(true);
		window.history.pushState({ modal: "delete-confirm" }, "");
	}

	async function handleConfirmDelete() {
		if (!deleteCandidate) return;
		const focusTarget = getDeleteFocusTarget(deleteCandidate);
		deleteConfirmFocusTargetRef.current = focusTarget;
		pendingPageFocusRef.current = focusTarget;
		await deleteMed(deleteCandidate.id, editingId, resetForm);
		await loadAllMeds();
		setShowDeleteConfirm(false);
		setDeleteCandidate(null);
		// Pop the delete-confirm history entry
		window.history.back();
	}

	function handleCancelDelete() {
		setShowDeleteConfirm(false);
		setDeleteCandidate(null);
		// Pop the delete-confirm history entry
		window.history.back();
	}

	function requestMarkObsolete(med: Medication, trigger: HTMLElement) {
		obsoleteTriggerRef.current = trigger;
		setObsoleteCandidate(med);
		setShowObsoleteConfirm(true);
		window.history.pushState({ modal: "obsolete-confirm" }, "");
	}

	async function handleConfirmMarkObsolete() {
		if (!obsoleteCandidate) return;
		obsoleteWasConfirmedRef.current = true;
		pendingPageFocusRef.current = "obsolete-toggle";
		await markMedicationObsolete(obsoleteCandidate.id);
		setShowObsoleteConfirm(false);
		setObsoleteCandidate(null);
		window.history.back();
	}

	function handleCancelMarkObsolete() {
		setShowObsoleteConfirm(false);
		setObsoleteCandidate(null);
		window.history.back();
	}

	async function markMedicationObsolete(id: number) {
		try {
			await authFetch(`/api/medications/${id}/obsolete`, { method: "POST" });
			if (editingId === id) {
				handleResetForm();
			}
			loadMeds();
			await loadAllMeds();
		} catch {
			// ignore
		}
	}

	async function reactivateMedication(id: number) {
		try {
			await authFetch(`/api/medications/${id}/reactivate`, { method: "POST" });
			loadMeds();
			await loadAllMeds();
			focusMedicationPageTarget({ medicationId: id });
		} catch {
			// ignore
		}
	}

	// Save medication
	async function saveMedication(e: React.FormEvent) {
		e.preventDefault();
		if (readOnlyView || saveBlocked) return;
		if (getMedicationFormIssues(form, t).hasErrors) {
			setShowNameValidation(true);
			// Move focus to the first visible error for keyboard and
			// screen-reader users, then scroll it into view.
			const fieldErrors = Array.from(document.querySelectorAll<HTMLElement>(".field-error"));
			const firstVisibleError = fieldErrors.find((el) => el.offsetParent !== null);
			if (firstVisibleError) {
				firstVisibleError.tabIndex = -1;
				firstVisibleError.scrollIntoView({ behavior: "smooth", block: "center" });
				firstVisibleError.focus();
				// Brief highlight pulse
				firstVisibleError.classList.add("error-pulse");
				setTimeout(() => firstVisibleError.classList.remove("error-pulse"), 1500);
			}
			return;
		}
		if (saving) return;
		setSaving(true);
		const body = buildMedicationSubmitPayload(form);

		try {
			let url = "/api/medications";
			let method = "POST";
			if (editingId) {
				url = `/api/medications/${editingId}`;
				method = "PUT";
			}

			const res = await fetch(url, {
				method,
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(body),
				credentials: "include",
			});

			if (!res.ok) {
				let errorMessage = t("common.saveFailed");
				try {
					const errorBody = (await res.json()) as { error?: string; message?: string };
					if (typeof errorBody?.error === "string" && errorBody.error.trim().length > 0) {
						errorMessage = errorBody.error;
					} else if (typeof errorBody?.message === "string" && errorBody.message.trim().length > 0) {
						errorMessage = errorBody.message;
					}
				} catch {
					// keep translated fallback
				}
				throw new Error(errorMessage);
			}

			const saved = await res.json();

			// Upload image if pending (for new medications)
			if (!editingId && pendingImage && saved.id) {
				const uploaded = await tryUploadMedImage(saved.id, pendingImage);
				if (!uploaded) {
					// Keep user in edit mode so upload error stays visible and retry is immediate.
					setEditingId(saved.id);
					setFormSaved(true);
					setOriginalForm(form);
					setPendingImage(null);
					setPendingImagePreview(null);
					loadMeds();
					void loadAllMeds();
					setSaving(false);
					return;
				}
				setPendingImage(null);
				setPendingImagePreview(null);
			}

			setFormSaved(true);
			loadMeds();
			void loadAllMeds();

			// Clean up history state if we had unsaved changes
			if (hasUnsavedHistoryState.current) {
				hasUnsavedHistoryState.current = false;
				// Don't go back here, just clear the flag - the state will be cleaned naturally
			}

			// Reset form after successful save
			if (!editingId) {
				showFeedback({ message: t("common.saved"), tone: "success" });
				const shouldCloseMobileModal = showEditModal && window.innerWidth <= 768;
				if (shouldCloseMobileModal) {
					// Treat post-save close as confirmed so popstate does not trigger unsaved guards.
					closeConfirmedRef.current = true;
					clearMedicationLinkParams();
					setShowEditModal(false);
					setReadOnlyView(false);
					setActiveTab("general");
					setViewMode("grid");
					resetForm();
					resetMedicationEnrichment();
					window.history.back();
					setSaving(false);
					return;
				}
				resetForm();
				resetMedicationEnrichment();
				setViewMode("grid");
			} else {
				// Update originalForm so formChanged becomes false
				setOriginalForm(form);
			}
		} catch (err) {
			log.error("Save error:", err);
			showFeedback({
				message: err instanceof Error && err.message ? err.message : t("common.saveFailed"),
				tone: "error",
			});
		}

		setSaving(false);
	}

	// Handle browser back button for modals and unsaved changes
	useEffect(() => {
		return registerHistoryPopGuard(() => mobileEditPopGuardRef.current());
	}, []);

	useEffect(() => {
		const handlePopState = (event: PopStateEvent) => {
			if (cancellingUnsavedConfirmRef.current) {
				cancellingUnsavedConfirmRef.current = false;
				return;
			}
			const currentParams = new URLSearchParams(window.location.search);
			const { mode: currentLinkMode, linkedMedId: currentMedicationLinkId } = getMedicationLinkState(currentParams);

			// Obsolete confirmation is open — dismiss it and stay where we are
			if (showObsoleteConfirm) {
				setShowObsoleteConfirm(false);
				setObsoleteCandidate(null);
				return;
			}

			// Delete confirmation is open — dismiss it and stay where we are
			if (showDeleteConfirm) {
				setShowDeleteConfirm(false);
				setDeleteCandidate(null);
				return;
			}

			// If close was already confirmed programmatically, allow navigation
			if (closeConfirmedRef.current) {
				closeConfirmedRef.current = false;
				if (currentMedicationLinkId && currentLinkMode) {
					// Prevent URL popstate from immediately reopening mobile edit for the same id.
					processedMedicationLinkRef.current = `${currentLinkMode}:${currentMedicationLinkId}`;
					clearMedicationLinkParams();
				}
				if (showEditModal) {
					setShowEditModal(false);
					setViewMode("grid");
					resetForm();
					resetMedicationEnrichment();
				}
				return;
			}

			// Handle mobile edit modal
			if (showEditModal) {
				// Check for unsaved changes (user pressed browser back directly)
				if (formChanged) {
					event.stopImmediatePropagation();
					// Re-push history state to stay in modal
					window.history.pushState({ modal: "edit" }, "");
					// Show confirmation modal
					requestUnsavedConfirmation("mobile-edit");
					return;
				}
				if (currentMedicationLinkId && currentLinkMode) {
					// Mark as handled before URL cleanup to avoid same-tick re-open races.
					processedMedicationLinkRef.current = `${currentLinkMode}:${currentMedicationLinkId}`;
				}
				clearMedicationLinkParams();
				setShowEditModal(false);
				setViewMode("grid");
				resetForm();
				resetMedicationEnrichment();
				return;
			}

			// Handle desktop form: browser back should return to medication overview grid.
			if (viewMode === "form" && hasDesktopFormHistoryState.current) {
				if (formChanged) {
					window.history.pushState({ desktopForm: true }, "");
					requestUnsavedConfirmation("desktop-form");
					return;
				}
				hasDesktopFormHistoryState.current = false;
				resetForm();
				resetMedicationEnrichment();
				setShowNameValidation(false);
				setActiveTab("general");
				setReadOnlyView(false);
				setViewMode("grid");
				return;
			}

			// Handle desktop form with unsaved changes
			if (formChanged && hasUnsavedHistoryState.current) {
				// Re-push history state to stay on page
				window.history.pushState({ unsavedChanges: true }, "");
				// Show confirmation modal
				requestUnsavedConfirmation("desktop-form");
			}
		};
		window.addEventListener("popstate", handlePopState, true);
		return () => window.removeEventListener("popstate", handlePopState, true);
	}, [
		showObsoleteConfirm,
		showDeleteConfirm,
		showEditModal,
		viewMode,
		formChanged,
		resetForm,
		clearMedicationLinkParams,
		getMedicationLinkState,
	]);

	function scrollToTopForDesktopEdit() {
		if (window.innerWidth <= 768) return;
		window.requestAnimationFrame(() => {
			window.scrollTo({ top: 0, behavior: "smooth" });
		});
	}

	const getLatestMedication = useCallback(
		(med: Medication) => meds.find((candidate) => candidate.id === med.id) ?? med,
		[meds]
	);

	// The queued edit runs later, so it reads the current values through refs instead of its captured ones.
	const getLatestMedicationRef = useRef(getLatestMedication);
	getLatestMedicationRef.current = getLatestMedication;

	function handleEditClick(med: Medication, trigger: HTMLElement) {
		const returnTarget = trigger.closest<HTMLElement>("[data-medication-id]") ?? trigger;
		const latestMedication = getLatestMedication(med);
		if (formChanged) {
			pendingActionRef.current = {
				needsFreshData: true,
				run: () => {
					const medicationNow = getLatestMedicationRef.current(med);
					editorReturnFocusRef.current = returnTarget;
					setShowNameValidation(false);
					setReadOnlyView(false);
					resetMedicationEnrichment(medicationNow.name || medicationNow.genericName || "");
					startEdit(medicationNow, openEditModal);
					setViewMode("form");
					scrollToTopForDesktopEdit();
				},
			};
			requestUnsavedConfirmation(showEditModal ? "mobile-edit" : "desktop-form");
			return;
		}
		editorReturnFocusRef.current = returnTarget;
		setShowNameValidation(false);
		setReadOnlyView(false);
		setActiveTab("general");
		resetMedicationEnrichment(latestMedication.name || latestMedication.genericName || "");
		startEdit(latestMedication, openEditModal);
		setViewMode("form");
		scrollToTopForDesktopEdit();
	}

	function handleViewClick(med: Medication, trigger: HTMLElement) {
		const returnTarget = trigger.closest<HTMLElement>("[data-medication-id]") ?? trigger;
		const latestMedication = getLatestMedication(med);
		if (formChanged) {
			pendingActionRef.current = {
				run: () => {
					editorReturnFocusRef.current = returnTarget;
					setShowNameValidation(false);
					setReadOnlyView(true);
					resetMedicationEnrichment(latestMedication.name || latestMedication.genericName || "");
					startEdit(latestMedication, openEditModal);
					setViewMode("form");
					scrollToTopForDesktopEdit();
				},
			};
			requestUnsavedConfirmation(showEditModal ? "mobile-edit" : "desktop-form");
			return;
		}
		editorReturnFocusRef.current = returnTarget;
		setShowNameValidation(false);
		setReadOnlyView(true);
		setActiveTab("general");
		resetMedicationEnrichment(latestMedication.name || latestMedication.genericName || "");
		startEdit(latestMedication, openEditModal);
		setViewMode("form");
		scrollToTopForDesktopEdit();
	}

	function handleNewEntryClick(trigger: HTMLElement) {
		if (formChanged) {
			pendingActionRef.current = {
				run: () => {
					editorReturnFocusRef.current = trigger;
					resetForm();
					resetMedicationEnrichment();
					setShowNameValidation(false);
					setReadOnlyView(false);
					if (window.innerWidth <= 768) {
						openEditModal();
					} else {
						setViewMode("form");
					}
				},
			};
			requestUnsavedConfirmation(showEditModal ? "mobile-edit" : "desktop-form");
			return;
		}
		editorReturnFocusRef.current = trigger;
		resetForm();
		resetMedicationEnrichment();
		setShowNameValidation(false);
		setReadOnlyView(false);
		if (window.innerWidth <= 768) {
			openEditModal();
		} else {
			setViewMode("form");
		}
	}

	const activeMeds = useMemo(() => allMeds.filter((med) => !med.isObsolete), [allMeds]);
	const obsoleteMeds = useMemo(() => allMeds.filter((med) => med.isObsolete), [allMeds]);

	const orderedMeds = useMemo(() => {
		if (!editingId) {
			return activeMeds;
		}

		const selectedMedication = activeMeds.find((med) => med.id === editingId);
		if (!selectedMedication) {
			return activeMeds;
		}

		return [selectedMedication, ...activeMeds.filter((med) => med.id !== editingId)];
	}, [activeMeds, editingId]);

	useEffect(() => {
		const { mode: linkMode, linkedMedId } = getMedicationLinkState(searchParams);
		if (!linkedMedId || !linkMode) {
			processedMedicationLinkRef.current = null;
			return;
		}
		// An edit link waits for fresh data; the app-wide notice offers the retry that lets it proceed.
		if (linkMode === "edit" && refreshFailed) return;
		const linkKey = `${linkMode}:${linkedMedId}`;
		if (processedMedicationLinkRef.current === linkKey) return;
		const parsedMedId = Number.parseInt(linkedMedId, 10);
		if (Number.isNaN(parsedMedId)) return;
		const medicationToEdit =
			meds.find((med) => med.id === parsedMedId) ?? allMeds.find((med) => med.id === parsedMedId);
		if (!medicationToEdit) return;

		processedMedicationLinkRef.current = linkKey;

		setShowNameValidation(false);
		setReadOnlyView(linkMode === "view");
		setActiveTab("general");
		resetMedicationEnrichment(medicationToEdit.name || medicationToEdit.genericName || "");
		startEdit(medicationToEdit, openEditModal);
		setViewMode("form");
		scrollToTopForDesktopEdit();
		setPendingEditTransition(false);
		window.dispatchEvent(new Event("medassist:edit-transition-ready"));

		const nextParams = new URLSearchParams(searchParams);
		nextParams.delete("editMedId");
		nextParams.delete("viewMedId");
		setSearchParams(nextParams, { replace: true });
	}, [allMeds, getMedicationLinkState, meds, openEditModal, refreshFailed, searchParams, setSearchParams, startEdit]);

	const selectedMedication = useMemo(() => {
		if (!editingId) return null;
		return allMeds.find((med) => med.id === editingId) ?? null;
	}, [allMeds, editingId]);

	// While navigating from detail modal to edit, render nothing until form is populated
	if (pendingEditTransition) {
		return null;
	}

	return (
		<section
			className={[pageClasses.layout, viewMode === "form" ? pageClasses.layoutEditing : ""].filter(Boolean).join(" ")}
			data-testid="medications-layout"
		>
			<MedicationListSection
				orderedMeds={orderedMeds}
				obsoleteMeds={obsoleteMeds}
				editingId={editingId}
				isCompact={viewMode === "form"}
				showObsolete={showObsolete}
				coverageByMed={coverageByMed}
				canRecordNow={canRecordNow}
				onNewEntry={handleNewEntryClick}
				onOpenReport={(trigger) => {
					reportReturnFocusRef.current = trigger;
					setShowReportModal(true);
				}}
				onEdit={handleEditClick}
				editDisabled={refreshFailed}
				onRecordNow={setRecordNowMedication}
				onView={handleViewClick}
				onMarkObsolete={requestMarkObsolete}
				onDelete={requestDeleteMed}
				onReactivate={reactivateMedication}
				onToggleObsolete={toggleObsoleteSection}
				onImagePreview={(med, trigger) => {
					lightboxReturnFocusRef.current = trigger;
					setLightboxImage({ src: `/api/images/${med.imageUrl}`, alt: getMedDisplayName(med) });
				}}
				getMedicationPackageTypeLabel={getMedicationPackageTypeLabel}
				getMedicationStockSuffix={getMedicationStockSuffix}
				getMedicationUsageUnitLabel={getMedicationUsageUnitLabel}
			/>

			{/* ── Desktop Edit Panel: inline below medication list ── */}
			<MedicationEditCoordinator
				viewMode={viewMode}
				editingId={editingId}
				readOnlyView={readOnlyView}
				selectedMedicationName={selectedMedication ? getMedDisplayName(selectedMedication) : undefined}
				onBack={handleDesktopFormLeave}
				onSubmit={saveMedication}
				toolbar={
					<div className={formClasses.tabs} role="tablist" aria-label={t("form.sections.ariaLabel")}>
						<button
							type="button"
							role="tab"
							id="med-editor-tab-general"
							aria-selected={activeTab === "general"}
							aria-controls="med-editor-panel-general"
							tabIndex={activeTab === "general" ? 0 : -1}
							className={[formClasses.tab, activeTab === "general" ? formClasses.tabActive : ""]
								.filter(Boolean)
								.join(" ")}
							onClick={() => setActiveTab("general")}
							onKeyDown={(e) => handleTabKeyDown(e, "general")}
						>
							{t("form.sections.general")}
						</button>
						<button
							type="button"
							role="tab"
							id="med-editor-tab-stock"
							aria-selected={activeTab === "stock"}
							aria-controls="med-editor-panel-stock"
							tabIndex={activeTab === "stock" ? 0 : -1}
							className={[formClasses.tab, activeTab === "stock" ? formClasses.tabActive : ""]
								.filter(Boolean)
								.join(" ")}
							onClick={() => setActiveTab("stock")}
							onKeyDown={(e) => handleTabKeyDown(e, "stock")}
						>
							{t("form.sections.stock")}
						</button>
						<button
							type="button"
							role="tab"
							id="med-editor-tab-schedule"
							aria-selected={activeTab === "schedule"}
							aria-controls="med-editor-panel-schedule"
							tabIndex={activeTab === "schedule" ? 0 : -1}
							className={[formClasses.tab, activeTab === "schedule" ? formClasses.tabActive : ""]
								.filter(Boolean)
								.join(" ")}
							onClick={() => setActiveTab("schedule")}
							onKeyDown={(e) => handleTabKeyDown(e, "schedule")}
						>
							{t("form.sections.schedule")}
						</button>
						<button
							type="button"
							role="tab"
							id="med-editor-tab-prescription"
							aria-selected={activeTab === "prescription"}
							aria-controls="med-editor-panel-prescription"
							tabIndex={activeTab === "prescription" ? 0 : -1}
							className={[formClasses.tab, activeTab === "prescription" ? formClasses.tabActive : ""]
								.filter(Boolean)
								.join(" ")}
							onClick={() => setActiveTab("prescription")}
							onKeyDown={(e) => handleTabKeyDown(e, "prescription")}
						>
							{t("form.sections.prescription")}
						</button>
					</div>
				}
				actions={
					<>
						<AppButton type="button" tone="secondary" onClick={handleDesktopFormLeave}>
							{readOnlyView || (formSaved && !formChanged) ? t("common.close") : t("common.cancel")}
						</AppButton>
						{!readOnlyView && (
							<AppButton
								type="submit"
								disabled={saving || saveBlocked || (!formChanged && (formSaved || !!editingId))}
								tone={formIssues.hasErrors ? "warning" : "primary"}
							>
								{formSaved && !formChanged ? t("common.saved") : t("common.save")}
							</AppButton>
						)}
					</>
				}
			>
				<fieldset className="readonly-fieldset" disabled={readOnlyView}>
					<div
						role="tabpanel"
						id="med-editor-panel-general"
						aria-labelledby="med-editor-tab-general"
						hidden={activeTab !== "general"}
						className={[formClasses.tabPanel, activeTab === "general" ? formClasses.tabPanelActive : ""]
							.filter(Boolean)
							.join(" ")}
					>
						<div className={["full", formClasses.category].join(" ")}>
							<h4 className={formClasses.categoryTitle}>{t("form.sections.general")}</h4>
							<label className={!readOnlyView && showNameValidation && fieldErrors.name ? "has-error" : ""}>
								{t("form.commercialName")}
								<input
									value={form.name}
									onChange={(e) => {
										setShowNameValidation(true);
										setForm({ ...form, name: e.target.value });
									}}
									onBlur={() => setShowNameValidation(true)}
									placeholder={t("form.placeholders.commercial")}
									maxLength={MEDICATION_FORM_FIELD_LIMITS.name.max}
									aria-invalid={!readOnlyView && showNameValidation && fieldErrors.name ? true : undefined}
									aria-describedby={!readOnlyView && showNameValidation && fieldErrors.name ? "name-error" : undefined}
								/>
								{!readOnlyView && showNameValidation && fieldErrors.name && (
									<span id="name-error" className="field-error" role="alert">
										{fieldErrors.name}
									</span>
								)}
							</label>
							<label className={!readOnlyView && showNameValidation && fieldErrors.genericName ? "has-error" : ""}>
								{t("form.genericName")}
								<input
									value={form.genericName}
									onChange={(e) => {
										setShowNameValidation(true);
										setForm({ ...form, genericName: e.target.value });
									}}
									onBlur={() => setShowNameValidation(true)}
									placeholder={t("form.placeholders.generic")}
									maxLength={MEDICATION_FORM_FIELD_LIMITS.genericName.max}
									aria-invalid={!readOnlyView && showNameValidation && fieldErrors.genericName ? true : undefined}
									aria-describedby={
										!readOnlyView && showNameValidation && fieldErrors.genericName ? "generic-name-error" : undefined
									}
								/>
								{!readOnlyView && showNameValidation && fieldErrors.genericName && (
									<span id="generic-name-error" className="field-error" role="alert">
										{fieldErrors.genericName}
									</span>
								)}
							</label>
							<MedicationEnrichmentSection
								state={medicationEnrichmentViewModel}
								onQueryChange={handleMedicationEnrichmentQueryChange}
								onSearch={handleMedicationEnrichmentSearch}
								onLoadMoreResults={handleMedicationEnrichmentLoadMore}
								onApplyResult={handleMedicationEnrichmentApply}
								onApplyStrength={handleMedicationEnrichmentStrengthApply}
								onApplyPackage={handleMedicationEnrichmentPackageApply}
							/>
							<div className="full date-pair-group">
								<label className="date-pair-field">
									{t("form.medicationStartDate")}
									<DateInput
										value={form.medicationStartDate}
										onChange={(e) => handleValueChange("medicationStartDate", e.target.value)}
										placeholder={t("common.optional")}
										aria-invalid={!readOnlyView && dateConsistencyError ? true : undefined}
										aria-describedby={!readOnlyView && dateConsistencyError ? "date-error" : undefined}
									/>
									{!readOnlyView && dateConsistencyError && (
										<span id="date-error" className="field-error" role="alert">
											{dateConsistencyError}
										</span>
									)}
								</label>
								<label className="date-pair-field">
									{t("form.medicationEndDate")}
									<DateInput
										value={form.medicationEndDate}
										onChange={(e) => handleValueChange("medicationEndDate", e.target.value)}
										placeholder={t("common.optional")}
									/>
								</label>
							</div>
							<label>
								{t("form.packageType")}
								<select
									className={[formClasses.selectField, formClasses.packageTypeSelect].join(" ")}
									value={form.packageType}
									onChange={(e) => handleValueChange("packageType", e.target.value as PackageType)}
								>
									{PACKAGE_PROFILES.map((profile) => (
										<option key={profile.value} value={profile.value}>
											{t(profile.labelKey)}
										</option>
									))}
								</select>
							</label>
							{allowsPillFormSelection(form.packageType) && (
								<label>
									{t("form.pillForm")}
									<select
										className={formClasses.selectField}
										value={form.pillForm}
										onChange={(e) => handleValueChange("pillForm", e.target.value as FormState["pillForm"])}
									>
										<option value="tablet">{t("form.medicationFormTablet")}</option>
										<option value="capsule">{t("form.medicationFormCapsule")}</option>
									</select>
								</label>
							)}
							{isTubePackageType(form.packageType) && (
								<label>
									{t("form.medicationForm")}
									<select
										className={formClasses.selectField}
										value={"topical"}
										onChange={() => handleValueChange("medicationForm", "topical")}
									>
										<option value="topical">{t("form.medicationFormTopical")}</option>
									</select>
								</label>
							)}
							{isLiquidContainerPackageType(form.packageType) && (
								<label>
									{t("form.medicationForm")}
									<select
										className={formClasses.selectField}
										value={"liquid"}
										onChange={() => handleValueChange("medicationForm", "liquid")}
									>
										<option value="liquid">{t("form.medicationFormLiquid")}</option>
									</select>
								</label>
							)}
							{form.medicationEndDate && (
								<label className={`full ${formClasses.inlineToggleField}`}>
									<span className={formClasses.inlineToggleText}>{t("form.autoMarkObsoleteAfterEndDate")}</span>
									<span className="toggle-switch small">
										<input
											type="checkbox"
											checked={form.autoMarkObsoleteAfterEndDate}
											onChange={(e) => handleValueChange("autoMarkObsoleteAfterEndDate", e.target.checked)}
										/>
										<span className="toggle-slider"></span>
									</span>
								</label>
							)}
							<label className={`full ${fieldErrors.takenBy ? "has-error" : ""}`}>
								{t("form.takenBy")}
								<div className="tag-input-container">
									{form.takenBy.map((person) => (
										<span key={person} className="tag">
											{person}
											{!readOnlyView && (
												<button type="button" className="tag-remove" onClick={() => removeTakenByPerson(person)}>
													×
												</button>
											)}
										</span>
									))}
									{!readOnlyView && (
										<>
											<input
												value={takenByInput}
												onChange={(e) => setTakenByInput(e.target.value)}
												onKeyDown={handleTakenByKeyDown}
												onBlur={() => {
													if (takenByInput.trim()) addTakenByPerson(takenByInput);
												}}
												placeholder={
													form.takenBy.length === 0 ? t("form.placeholders.takenBy") : t("form.placeholders.addPerson")
												}
												maxLength={MEDICATION_FORM_FIELD_LIMITS.takenBy.max}
												list="takenby-suggestions"
												aria-invalid={fieldErrors.takenBy ? true : undefined}
												aria-describedby={fieldErrors.takenBy ? "taken-by-error" : undefined}
											/>
											<datalist id="takenby-suggestions">
												{existingPeople
													.filter((p) => !form.takenBy.includes(p))
													.map((person) => (
														<option key={person} value={person} />
													))}
											</datalist>
										</>
									)}
								</div>
								{fieldErrors.takenBy && (
									<span id="taken-by-error" className="field-error" role="alert">
										{fieldErrors.takenBy}
									</span>
								)}
							</label>
						</div>

						<div className={["full", formClasses.category, formClasses.imageSection].join(" ")}>
							<h4 className={formClasses.categoryTitle}>{t("form.medicationImage")}</h4>
							{(() => {
								if (editingId) {
									const currentMed = meds.find((m) => m.id === editingId);
									if (currentMed?.imageUrl) {
										return (
											<div className={formClasses.imagePreview}>
												<img
													className={formClasses.imagePreviewImage}
													src={`/api/images/${currentMed.imageUrl}`}
													alt={currentMed.name}
												/>
												<AppTooltip label={t("form.removeImage")}>
													<ActionIcon
														type="button"
														color="red"
														variant="subtle"
														onClick={() => handleDeleteMedImage(editingId)}
														aria-label={t("form.removeImage")}
													>
														<Trash2 size={18} aria-hidden="true" />
													</ActionIcon>
												</AppTooltip>
											</div>
										);
									}
									return (
										<>
											<label htmlFor="med-image-upload-existing" className={formClasses.imageUploadLabel}>
												{t("form.uploadImage")}
											</label>
											<input
												id="med-image-upload-existing"
												type="file"
												accept="image/jpeg,image/png,image/webp,image/gif"
												onChange={(e) => {
													const file = e.target.files?.[0];
													e.target.value = "";
													if (file) void tryUploadMedImage(editingId, file);
												}}
												disabled={uploadingImage}
											/>
										</>
									);
								}
								if (pendingImagePreview) {
									return (
										<div className={formClasses.imagePreview}>
											<img className={formClasses.imagePreviewImage} src={pendingImagePreview} alt="Preview" />
											<AppTooltip label={t("form.removeImage")}>
												<ActionIcon
													type="button"
													color="red"
													variant="subtle"
													onClick={() => {
														setPendingImage(null);
														setPendingImagePreview(null);
													}}
													aria-label={t("form.removeImage")}
												>
													<Trash2 size={18} aria-hidden="true" />
												</ActionIcon>
											</AppTooltip>
										</div>
									);
								}
								return (
									<>
										<label htmlFor="med-image-upload-new" className={formClasses.imageUploadLabel}>
											{t("form.uploadImage")}
										</label>
										<input
											id="med-image-upload-new"
											type="file"
											accept="image/jpeg,image/png,image/webp,image/gif"
											onChange={handlePendingMedicationImageSelection}
										/>
									</>
								);
							})()}
							{imageUploadError && <span className="field-error">{imageUploadError}</span>}
						</div>
					</div>
					{/* end general tab */}

					<div
						role="tabpanel"
						id="med-editor-panel-stock"
						aria-labelledby="med-editor-tab-stock"
						hidden={activeTab !== "stock"}
						className={[formClasses.tabPanel, activeTab === "stock" ? formClasses.tabPanelActive : ""]
							.filter(Boolean)
							.join(" ")}
					>
						<div className={["full", formClasses.category].join(" ")}>
							<h4 className={formClasses.categoryTitle}>{t("form.sections.stock")}</h4>
							{(() => {
								if (!isAmountBasedPackageType(form.packageType)) {
									return (
										<>
											<label>
												{t("form.packs")}
												<FormNumberStepper
													value={form.packCount}
													onChange={(nextValue) => handleValueChange("packCount", nextValue)}
													min={0}
													decrementLabel={decrementValueLabel}
													incrementLabel={incrementValueLabel}
												/>
											</label>
											<label>
												{t("form.blistersPerPack")}
												<FormNumberStepper
													value={form.blistersPerPack}
													onChange={(nextValue) => handleValueChange("blistersPerPack", nextValue)}
													min={1}
													decrementLabel={decrementValueLabel}
													incrementLabel={incrementValueLabel}
												/>
											</label>
											<label>
												{t("form.pillsPerBlister")}
												<FormNumberStepper
													value={form.pillsPerBlister}
													onChange={(nextValue) => handleValueChange("pillsPerBlister", nextValue)}
													min={1}
													decrementLabel={decrementValueLabel}
													incrementLabel={incrementValueLabel}
												/>
											</label>
											<label>
												{t("form.total")}
												<div className="static-value">{formatNumber(totalTablets)}</div>
											</label>
										</>
									);
								}

								if (isTubePackageType(form.packageType)) {
									return (
										<>
											<label>
												{t("form.tubes")}
												<FormNumberStepper
													value={form.packCount}
													onChange={(nextValue) => handleValueChange("packCount", nextValue)}
													min={1}
													decrementLabel={decrementValueLabel}
													incrementLabel={incrementValueLabel}
												/>
											</label>
											<label className="full">
												{t("form.packageAmountPerTube")}
												<div className="dose-input-group">
													<input
														type="text"
														inputMode="decimal"
														pattern="[0-9]*\.?[0-9]*"
														value={form.packageAmountValue ?? "0"}
														onChange={(e) => handleValueChange("packageAmountValue", e.target.value)}
														placeholder="0"
													/>
													<select
														value="g"
														disabled
														className={[formClasses.selectField, formClasses.doseUnitSelect].join(" ")}
														aria-label={t("form.packageAmountUnitG")}
													>
														<option value="g">{t("form.packageAmountUnitG")}</option>
													</select>
												</div>
											</label>
											<label>
												{t("form.totalAmount")}
												<div className="static-value">
													{formatNumber((Number(form.packCount) || 0) * (Number(form.packageAmountValue ?? 0) || 0))}
													{t("form.packageAmountUnitG")}
												</div>
											</label>
										</>
									);
								}

								return (
									<>
										<label>
											{totalCapacityLabel}
											<FormNumberStepper
												value={form.totalPills}
												onChange={(nextValue) => handleValueChange("totalPills", nextValue)}
												min={0}
												decrementLabel={decrementValueLabel}
												incrementLabel={incrementValueLabel}
											/>
										</label>
										<label>
											{currentStockLabel}
											<FormNumberStepper
												value={form.looseTablets}
												onChange={(nextValue) => handleValueChange("looseTablets", nextValue)}
												min={0}
												decrementLabel={decrementValueLabel}
												incrementLabel={incrementValueLabel}
											/>
										</label>
									</>
								);
							})()}
							{allowsPillFormSelection(form.packageType) && (
								<label className="full">
									{t("form.pillWeight")} ({form.doseUnit})
									<div className="dose-input-group">
										<input
											type="text"
											inputMode="decimal"
											pattern="[0-9]*\.?[0-9]*"
											value={form.pillWeightMg}
											onChange={(e) => handleValueChange("pillWeightMg", e.target.value)}
											placeholder={t("form.placeholders.weight")}
										/>
										<select
											value={form.doseUnit}
											onChange={(e) => handleValueChange("doseUnit", e.target.value as DoseUnit)}
											className={[formClasses.selectField, formClasses.doseUnitSelect].join(" ")}
										>
											{DOSE_UNITS.map((unit) => (
												<option key={unit.value} value={unit.value}>
													{unit.label}
												</option>
											))}
										</select>
									</div>
								</label>
							)}
							{isAmountBasedPackageType(form.packageType) && !isTubePackageType(form.packageType) && (
								<div className="full stock-total-row">
									<label className="stock-total-field">
										{totalLabel}
										<div className="static-value">{formatNumber(totalTablets)}</div>
									</label>
								</div>
							)}
							{isLiquidContainerPackageType(form.packageType) && (
								<label className="full">
									{t("form.packageAmount")}
									<div className="dose-input-group">
										<input
											type="text"
											inputMode="decimal"
											pattern="[0-9]*\.?[0-9]*"
											value={form.packageAmountValue ?? "0"}
											onChange={(e) => handleValueChange("packageAmountValue", e.target.value)}
											placeholder="0"
										/>
										<select
											value="ml"
											disabled
											className={[formClasses.selectField, formClasses.doseUnitSelect].join(" ")}
											aria-label={t("form.packageAmountUnitMl")}
										>
											<option value="ml">{t("form.packageAmountUnitMl")}</option>
										</select>
									</div>
								</label>
							)}
							<label>
								{t("form.expiryDate")}
								<MonthInput
									value={form.expiryDate}
									onChange={(e) => handleValueChange("expiryDate", e.target.value)}
									placeholder={t("common.optional")}
								/>
							</label>
							<label className={`full ${fieldErrors.notes ? "has-error" : ""}`}>
								{t("form.notes")}
								<textarea
									value={form.notes}
									onChange={(e) => handleValueChange("notes", e.target.value)}
									placeholder={t("form.placeholders.notes")}
									rows={2}
									maxLength={MEDICATION_FORM_FIELD_LIMITS.notes.max}
									className="auto-resize"
									aria-invalid={fieldErrors.notes ? true : undefined}
									aria-describedby={fieldErrors.notes ? "notes-error" : undefined}
									onInput={(e) => {
										const t = e.target as HTMLTextAreaElement;
										t.style.height = "auto";
										t.style.height = `${t.scrollHeight}px`;
									}}
								/>
								{form.notes.length > 0 && (
									<span
										className={`char-count ${form.notes.length > MEDICATION_FORM_FIELD_LIMITS.notes.max * 0.9 ? "warning" : ""}`}
									>
										{t("common.validation.tooLong", {
											current: form.notes.length,
											max: MEDICATION_FORM_FIELD_LIMITS.notes.max,
										})}
									</span>
								)}
								{fieldErrors.notes && (
									<span id="notes-error" className="field-error" role="alert">
										{fieldErrors.notes}
									</span>
								)}
							</label>
						</div>
					</div>
					{/* end stock tab */}

					<div
						role="tabpanel"
						id="med-editor-panel-prescription"
						aria-labelledby="med-editor-tab-prescription"
						hidden={activeTab !== "prescription"}
						className={[formClasses.tabPanel, activeTab === "prescription" ? formClasses.tabPanelActive : ""]
							.filter(Boolean)
							.join(" ")}
					>
						<div className={["full", formClasses.category].join(" ")}>
							<h4 className={formClasses.categoryTitle}>{t("form.sections.prescription")}</h4>
							<div className="full">
								<AppCheckbox
									checked={form.prescriptionEnabled}
									label={t("prescription.enabled")}
									onChange={(checked) => handleValueChange("prescriptionEnabled", checked)}
								/>
							</div>
							{form.prescriptionEnabled && (
								<>
									<label className="prescription-field">
										{t("prescription.authorizedRefills")}
										<FormNumberStepper
											value={form.prescriptionAuthorizedRefills}
											onChange={(nextValue) => handleValueChange("prescriptionAuthorizedRefills", nextValue)}
											min={0}
											decrementLabel={decrementValueLabel}
											incrementLabel={incrementValueLabel}
										/>
									</label>
									<label className="prescription-field">
										{t("prescription.remainingRefills")}
										<FormNumberStepper
											value={form.prescriptionRemainingRefills}
											onChange={(nextValue) => handleValueChange("prescriptionRemainingRefills", nextValue)}
											min={0}
											decrementLabel={decrementValueLabel}
											incrementLabel={incrementValueLabel}
										/>
									</label>
									<label className="prescription-field">
										{t("prescription.lowThreshold")}
										<FormNumberStepper
											value={form.prescriptionLowRefillThreshold}
											onChange={(nextValue) => handleValueChange("prescriptionLowRefillThreshold", nextValue)}
											min={0}
											decrementLabel={decrementValueLabel}
											incrementLabel={incrementValueLabel}
										/>
									</label>
									<label className="prescription-field">
										{t("prescription.expiryDate")}
										<DateInput
											value={form.prescriptionExpiryDate}
											onChange={(e) => handleValueChange("prescriptionExpiryDate", e.target.value)}
										/>
									</label>
								</>
							)}
						</div>
					</div>
					{/* end prescription tab */}

					<div
						role="tabpanel"
						id="med-editor-panel-schedule"
						aria-labelledby="med-editor-tab-schedule"
						hidden={activeTab !== "schedule"}
						className={[formClasses.tabPanel, activeTab === "schedule" ? formClasses.tabPanelActive : ""]
							.filter(Boolean)
							.join(" ")}
					>
						<div className={["full", formClasses.category, formClasses.intakeSection].join(" ")}>
							<div className={formClasses.categoryHeader}>
								<h4 className={formClasses.categoryTitle}>{t("form.blisters.title")}</h4>
								{!readOnlyView && form.intakes.length > 0 && (
									<AppTooltip label={t("form.blisters.addIntake")}>
										<ActionIcon
											data-testid="add-intake-button"
											type="button"
											color="brand"
											variant="filled"
											onClick={() => addIntake(form.takenBy.length === 1 ? form.takenBy[0] : undefined)}
											aria-label={t("form.blisters.addIntake")}
										>
											<Plus size={18} aria-hidden="true" />
										</ActionIcon>
									</AppTooltip>
								)}
							</div>
							<AppCheckbox
								data-testid="no-regular-schedule"
								checked={form.intakes.length === 0}
								disabled={readOnlyView}
								label={t("form.blisters.noRegularSchedule")}
								onChange={handleNoRegularScheduleChange}
							/>
							{form.intakes.length === 0 && (
								<div className={formClasses.noScheduleEmpty}>{t("form.blisters.noRegularScheduleHint")}</div>
							)}
							{form.intakes.map((intake, idx) => {
								const scheduleMode = getIntakeScheduleMode(intake);
								const selectedWeekdays = intake.weekdays ?? [];
								return (
									<div key={idx} className={["blister-row", formClasses.intakeRow].join(" ")}>
										<div className={formClasses.intakeFields}>
											<label>
												{getUsageLabel(intake.intakeUnit ?? "ml")}
												<FormNumberStepper
													value={intake.usage}
													onChange={(nextValue) => setIntakeValue(idx, "usage", nextValue)}
													min={allowFractionalIntake ? 0.5 : 1}
													step={allowFractionalIntake ? 0.5 : 1}
													allowDecimal={allowFractionalIntake}
													decrementLabel={decrementValueLabel}
													incrementLabel={incrementValueLabel}
												/>
											</label>
											<label>
												{t("form.blisters.scheduleMode")}
												<select
													className={formClasses.selectField}
													value={scheduleMode}
													onChange={(e) =>
														setIntakeValue(idx, "scheduleMode", e.target.value as "interval" | "weekdays")
													}
												>
													<option value="interval">{t("form.blisters.scheduleModeInterval")}</option>
													<option value="weekdays">{t("form.blisters.scheduleModeWeekdays")}</option>
												</select>
											</label>
											{scheduleMode === "interval" ? (
												<label>
													{t("form.blisters.everyDays")}
													<FormNumberStepper
														value={intake.every}
														onChange={(nextValue) => setIntakeValue(idx, "every", nextValue)}
														min={1}
														decrementLabel={decrementValueLabel}
														incrementLabel={incrementValueLabel}
													/>
												</label>
											) : (
												<label className={formClasses.intakeWideField}>
													{t("form.blisters.weekdays")}
													<div className="badges">
														{weekdayOptions.map((weekday) => {
															const isSelected = selectedWeekdays.includes(weekday.value);
															return (
																<AppTooltip key={weekday.value} label={weekday.longLabel}>
																	<button
																		type="button"
																		className={isSelected ? "pill clickable" : "pill clickable neutral"}
																		aria-label={weekday.longLabel}
																		aria-pressed={isSelected}
																		onClick={() =>
																			setIntakeValue(
																				idx,
																				"weekdays",
																				toggleWeekdaySelection(selectedWeekdays, weekday.value)
																			)
																		}
																	>
																		{weekday.shortLabel}
																	</button>
																</AppTooltip>
															);
														})}
													</div>
													{!readOnlyView && hasWeekdaySelectionError(intake) && (
														<span className="field-error">{t("form.blisters.weekdaysRequired")}</span>
													)}
												</label>
											)}
											<label>
												{t("form.blisters.startDate")}
												<DateInput
													value={intake.startDate}
													onChange={(e) => setIntakeValue(idx, "startDate", e.target.value)}
												/>
											</label>
											<label>
												{t("form.blisters.startTime")}
												<input
													type="time"
													value={intake.startTime}
													onChange={(e) => setIntakeValue(idx, "startTime", e.target.value)}
												/>
											</label>
											{isLiquidContainerPackageType(form.packageType) && (
												<label>
													{t("form.blisters.intakeUnit")}
													<select
														className={formClasses.selectField}
														value={intake.intakeUnit}
														onChange={(e) => setIntakeValue(idx, "intakeUnit", e.target.value as "ml" | "tsp" | "tbsp")}
													>
														<option value="ml">{t("form.blisters.intakeUnitMl")}</option>
														<option value="tsp">{t("form.blisters.intakeUnitTsp")}</option>
														<option value="tbsp">{t("form.blisters.intakeUnitTbsp")}</option>
													</select>
												</label>
											)}
											{form.takenBy.length === 0 ? null : (
												<label className={formClasses.intakeTakenByField}>
													<span className={formClasses.fieldLabelWithTooltip}>
														{t("form.blisters.takenByIntake")}
														<AppTooltipIcon label={t("form.blisters.takenByTooltip")} />
													</span>
													<select
														className={formClasses.selectField}
														value={intake.takenBy}
														onChange={(e) => setIntakeValue(idx, "takenBy", e.target.value)}
													>
														<option value="">{t("common.none")}</option>
														{form.takenBy.map((person) => (
															<option key={person} value={person}>
																{person}
															</option>
														))}
													</select>
												</label>
											)}
											<div className={formClasses.intakeActions}>
												<div className={formClasses.intakeReminderAction}>
													<Bell size={14} aria-hidden="true" />
													<AppCheckbox
														checked={intake.intakeRemindersEnabled}
														label={t("form.blisters.remind")}
														onChange={(checked) => setIntakeValue(idx, "intakeRemindersEnabled", checked)}
														tooltip={t("form.blisters.remindTooltip")}
													/>
												</div>
												{!readOnlyView && (
													<AppButton
														type="button"
														tone="secondary"
														size="compact-sm"
														className={formClasses.intakeRemoveAction}
														leftSection={<Minus size={16} aria-hidden="true" />}
														onClick={() => handleRemoveIntake(idx)}
													>
														{t("common.remove")}
													</AppButton>
												)}
											</div>
										</div>
									</div>
								);
							})}
						</div>
					</div>
					{/* end schedule tab */}
				</fieldset>
			</MedicationEditCoordinator>

			<RecordNowModal
				existingPeople={existingPeople}
				medication={recordNowMedication}
				onClose={() => setRecordNowMedication(null)}
				onRecord={recordAsNeededIntake}
			/>

			<MedicationDialogs
				mobileEditModal={
					<MobileEditModal
						show={showEditModal}
						editingId={editingId}
						form={form}
						onFormChange={setForm}
						medicationEnrichment={medicationEnrichmentViewModel}
						onMedicationEnrichmentQueryChange={handleMedicationEnrichmentQueryChange}
						onMedicationEnrichmentSearch={handleMedicationEnrichmentSearch}
						onMedicationEnrichmentLoadMore={handleMedicationEnrichmentLoadMore}
						onMedicationEnrichmentApply={handleMedicationEnrichmentApply}
						onMedicationEnrichmentStrengthApply={handleMedicationEnrichmentStrengthApply}
						onMedicationEnrichmentPackageApply={handleMedicationEnrichmentPackageApply}
						fieldErrors={fieldErrors}
						saving={saving}
						saveBlocked={saveBlocked}
						onRetryRefresh={() => loadMeds({ silent: true })}
						formSaved={formSaved}
						formChanged={formChanged}
						hasValidationErrors={hasValidationErrors}
						dateConsistencyError={dateConsistencyError}
						readOnlyMode={readOnlyView}
						takenByInput={takenByInput}
						onTakenByInputChange={setTakenByInput}
						existingPeople={existingPeople}
						onAddTakenByPerson={addTakenByPerson}
						onRemoveTakenByPerson={removeTakenByPerson}
						onTakenByKeyDown={handleTakenByKeyDown}
						onSetBlisterValue={setBlisterValue}
						onAddBlister={addBlister}
						onRemoveBlister={removeBlister}
						onSetIntakeValue={setIntakeValue}
						onAddIntake={addIntake}
						onRemoveIntake={handleRemoveIntake}
						onNoRegularScheduleChange={handleNoRegularScheduleChange}
						onHandleValueChange={handleValueChange}
						meds={allMeds}
						onUploadMedImage={handleUploadMedImage}
						onDeleteMedImage={handleDeleteMedImage}
						imageUploadError={imageUploadError}
						onClose={closeEditModal}
						onResetForm={handleResetForm}
						onSaveMedication={saveMedication}
					/>
				}
				showUnsavedConfirm={showUnsavedConfirm}
				unsavedTitle={t("common.unsavedChanges.title", "Unsaved Changes")}
				unsavedMessage={t("common.unsavedChanges.message")}
				unsavedConfirmLabel={t("common.unsavedChanges.leave", "Leave")}
				unsavedCancelLabel={
					unsavedConfirmSource === "mobile-edit" ? t("common.back") : t("common.unsavedChanges.stay", "Stay")
				}
				onConfirmClose={handleConfirmClose}
				onCancelClose={cancelUnsavedConfirm}
				onUnsavedConfirmExit={restoreUnsavedConfirmationFocus}
				showNoScheduleConfirm={showNoScheduleConfirm}
				noScheduleTitle={t("form.blisters.removeLastTitle")}
				noScheduleMessage={t("form.blisters.removeLastMessage")}
				noScheduleConfirmLabel={t("form.blisters.removeLastConfirm")}
				noScheduleCancelLabel={t("common.cancel")}
				onConfirmNoSchedule={handleConfirmNoSchedule}
				onCancelNoSchedule={handleCancelNoSchedule}
				onNoScheduleConfirmExit={restoreNoScheduleConfirmationFocus}
				showObsoleteConfirm={showObsoleteConfirm}
				obsoleteCandidate={obsoleteCandidate}
				obsoleteTitle={t("medications.obsoleteModal.title")}
				obsoleteMessage={t("medications.obsoleteModal.message", { name: obsoleteCandidate?.name ?? "" })}
				obsoleteConfirmLabel={t("medications.list.markObsolete")}
				obsoleteCancelLabel={t("common.cancel")}
				onConfirmMarkObsolete={handleConfirmMarkObsolete}
				onCancelMarkObsolete={handleCancelMarkObsolete}
				onObsoleteConfirmExit={restoreObsoleteConfirmationFocus}
				showDeleteConfirm={showDeleteConfirm}
				deleteCandidate={deleteCandidate}
				deleteTitle={t("medications.deleteModal.title")}
				deleteMessage={t("medications.deleteModal.message", { name: deleteCandidate?.name ?? "" })}
				deleteConfirmLabel={t("common.delete")}
				deleteCancelLabel={t("common.cancel")}
				onConfirmDelete={handleConfirmDelete}
				onCancelDelete={handleCancelDelete}
				onDeleteConfirmExit={restoreDeleteConfirmationFocus}
				showEditModal={showEditModal}
				lightboxImage={lightboxImage}
				onCloseLightbox={closeLightbox}
				showReportModal={showReportModal}
				onCloseReportModal={closeReportModal}
				onReportModalExit={restoreReportFocus}
				medications={allMeds}
			/>
		</section>
	);
}
