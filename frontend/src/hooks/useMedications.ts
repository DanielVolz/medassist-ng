import { useCallback, useRef, useState } from "react";
import { useAuth } from "../components/Auth";
import type { Medication } from "../types";
import { log } from "../utils/logger";

// What a medication load ended with, as seen by the caller:
// - "applied": the list now holds the server's current medications.
// - "failed": the request or its payload was invalid; the last known list is kept and `refreshFailed` is set.
// - "superseded": the state was cleared (logout or identity switch) while the load was in flight. Nothing was
//   applied and nothing needs to be awaited.
// A load that a newer load replaced does not resolve to "superseded". It resolves with the outcome of the newest
// load, so awaiting any reload means that the newest list has been applied or has failed to load.
export type MedicationLoadResult = "applied" | "superseded" | "failed";
export type LoadMedications = (options?: { silent?: boolean }) => Promise<MedicationLoadResult>;

const ABORT_REASON_REPLACED = "replaced";
const ABORT_REASON_CLEARED = "cleared";

function isMedicationList(data: unknown): data is Medication[] {
	return Array.isArray(data) && data.every((entry) => typeof entry?.id === "number");
}

export interface UseMedicationsReturn {
	meds: Medication[];
	setMeds: React.Dispatch<React.SetStateAction<Medication[]>>;
	loading: boolean;
	// True while the newest medication load failed: the list may be older than the server's data.
	refreshFailed: boolean;
	saving: boolean;
	setSaving: React.Dispatch<React.SetStateAction<boolean>>;
	uploadingImage: boolean;
	clearMedicationsState: () => void;
	loadMeds: LoadMedications;
	deleteMed: (id: number, editingId: number | null, resetForm: () => void) => Promise<void>;
	uploadMedImage: (medId: number, file: File) => Promise<void>;
	deleteMedImage: (medId: number) => Promise<void>;
}

function getErrorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export function useMedications(): UseMedicationsReturn {
	const { authFetch } = useAuth();
	const [meds, setMeds] = useState<Medication[]>([]);
	const [loading, setLoading] = useState(false);
	const [refreshFailed, setRefreshFailed] = useState(false);
	const [saving, setSaving] = useState(false);
	const [uploadingImage, setUploadingImage] = useState(false);

	// Only the newest load may apply its response: starting a load aborts the one in flight, and a response of
	// an aborted load is dropped. Without this a slow older response could overwrite a newer list.
	const loadControllerRef = useRef<AbortController | null>(null);
	const newestLoadRef = useRef<Promise<MedicationLoadResult> | null>(null);

	const clearMedicationsState = useCallback(() => {
		loadControllerRef.current?.abort(ABORT_REASON_CLEARED);
		loadControllerRef.current = null;
		newestLoadRef.current = null;
		setMeds([]);
		setLoading(false);
		setRefreshFailed(false);
		setSaving(false);
		setUploadingImage(false);
	}, []);

	const runLoad = useCallback(
		async (silent: boolean): Promise<MedicationLoadResult> => {
			loadControllerRef.current?.abort(ABORT_REASON_REPLACED);
			const controller = new AbortController();
			loadControllerRef.current = controller;
			const { signal } = controller;
			if (!silent) setLoading(true);

			// An aborted load stops here without touching state. A replaced load reports the outcome of the newest
			// load, which `loadMeds` registers right after this function has started; a cleared one has none.
			const settleAborted = async (): Promise<MedicationLoadResult> => {
				const newest = signal.reason === ABORT_REASON_REPLACED ? newestLoadRef.current : null;
				return newest ? await newest : "superseded";
			};

			try {
				const res = await authFetch("/api/medications?includeObsolete=true", { signal });
				if (!res.ok) {
					throw new Error(`HTTP ${res.status}`);
				}
				const data: unknown = await res.json();
				if (signal.aborted) return await settleAborted();
				if (!isMedicationList(data)) {
					throw new Error("Invalid medications payload");
				}
				setMeds(data);
				setRefreshFailed(false);
				setLoading(false);
				return "applied";
			} catch (error: unknown) {
				if (signal.aborted) return await settleAborted();
				// The last known list stays visible, also after a non-silent load.
				log.warn("[useMedications] load medications failed", { error: getErrorMessage(error) });
				setRefreshFailed(true);
				setLoading(false);
				return "failed";
			}
		},
		[authFetch]
	);

	const loadMeds: LoadMedications = useCallback(
		({ silent = false } = {}) => {
			const load = runLoad(silent);
			newestLoadRef.current = load;
			return load;
		},
		[runLoad]
	);

	const deleteMed = useCallback(
		async (id: number, editingId: number | null, resetForm: () => void) => {
			try {
				const response = await authFetch(`/api/medications/${id}`, { method: "DELETE" });
				if (!response.ok) {
					throw new Error(`HTTP ${response.status}`);
				}
			} catch (error) {
				log.warn("[useMedications] delete medication failed", { medicationId: id, error: getErrorMessage(error) });
			}
			if (editingId === id) resetForm();
			loadMeds();
		},
		[authFetch, loadMeds]
	);

	const uploadMedImage = useCallback(
		async (medId: number, file: File) => {
			setUploadingImage(true);
			const formData = new FormData();
			formData.append("file", file);

			try {
				const res = await authFetch(`/api/medications/${medId}/image`, {
					method: "POST",
					body: formData,
				});
				if (!res.ok) {
					let code = "UNKNOWN";
					try {
						const errorBody = (await res.json()) as { code?: string };
						if (typeof errorBody?.code === "string" && errorBody.code.trim().length > 0) {
							code = errorBody.code;
						}
					} catch {
						// Keep fallback code when backend response has no JSON body.
					}
					throw new Error(code);
				}

				loadMeds();
			} catch (error) {
				if (error instanceof Error) {
					// Network failures (fetch itself throws) produce browser-specific messages.
					// Normalise to NETWORK_ERROR code so the UI can map to a translated string.
					if (error.message === "Failed to fetch" || error.message.startsWith("NetworkError")) {
						throw new Error("NETWORK_ERROR");
					}
					throw error;
				}
				throw new Error("UNKNOWN");
			} finally {
				setUploadingImage(false);
			}
		},
		[authFetch, loadMeds]
	);

	const deleteMedImage = useCallback(
		async (medId: number) => {
			try {
				const response = await authFetch(`/api/medications/${medId}/image`, { method: "DELETE" });
				if (!response.ok) {
					throw new Error(`HTTP ${response.status}`);
				}
			} catch (error) {
				log.warn("[useMedications] delete medication image failed", {
					medicationId: medId,
					error: getErrorMessage(error),
				});
			}
			loadMeds();
		},
		[authFetch, loadMeds]
	);

	return {
		meds,
		setMeds,
		loading,
		refreshFailed,
		saving,
		setSaving,
		uploadingImage,
		clearMedicationsState,
		loadMeds,
		deleteMed,
		uploadMedImage,
		deleteMedImage,
	};
}
