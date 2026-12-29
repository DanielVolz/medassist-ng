import { useCallback, useRef, useState } from "react";
import { useAuth } from "../components/Auth";
import type { Medication } from "../types";
import { log } from "../utils/logger";

// What a medication load ended with, as seen by the caller:
// - "applied": the list now holds the server's current medications.
// - "failed": the request or its payload was invalid; the last known list is kept and `refreshFailed` is set.
// - "superseded": the state was cleared (logout or identity switch) while the load was pending. Nothing was
//   applied and nothing needs to be awaited.
export type MedicationLoadResult = "applied" | "superseded" | "failed";
export type LoadMedications = (options?: { silent?: boolean }) => Promise<MedicationLoadResult>;

// Loading is single-flight: at most one medication request is in flight per identity, so an older response can
// never overwrite a newer one. A call while a request runs joins one trailing request, which starts only after
// the running one has finished, so it always reads data from after the call. `clearMedicationsState` replaces the
// whole queue. A request of a replaced queue discards its response, which is the only guard against the old
// identity's data.
interface LoadBatch {
	silent: boolean;
	promise: Promise<MedicationLoadResult>;
	resolve: (result: MedicationLoadResult) => void;
}

interface LoadQueue {
	running: LoadBatch | null;
	next: LoadBatch | null;
}

// A request that has not answered within this time ends its batch as failed, so a hung connection cannot keep
// every later load waiting behind it. The late response is ignored; nothing is aborted.
export const LOAD_DEADLINE_MS = 15_000;

export function withDeadline<T>(promise: Promise<T>, milliseconds: number): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const deadline = new Promise<never>((_resolve, reject) => {
		timer = setTimeout(() => reject(new Error(`Timed out after ${milliseconds} ms`)), milliseconds);
	});
	return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
}

function createBatch(silent: boolean): LoadBatch {
	let resolve!: (result: MedicationLoadResult) => void;
	const promise = new Promise<MedicationLoadResult>((resolvePromise) => {
		resolve = resolvePromise;
	});
	return { silent, promise, resolve };
}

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
	// A reload bound to the identity at the time of the call, for mutations that reload after their request.
	captureReload: () => LoadMedications;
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

	const queueRef = useRef<LoadQueue>({ running: null, next: null });

	const clearMedicationsState = useCallback(() => {
		const { running, next } = queueRef.current;
		queueRef.current = { running: null, next: null };
		running?.resolve("superseded");
		next?.resolve("superseded");
		setMeds([]);
		setLoading(false);
		setRefreshFailed(false);
		setSaving(false);
		setUploadingImage(false);
	}, []);

	// The request of one batch. A response that arrives after the queue was replaced is dropped untouched.
	const requestMedications = useCallback(
		async (queue: LoadQueue): Promise<MedicationLoadResult> => {
			const isCurrent = () => queue === queueRef.current;
			const fetchList = async (): Promise<unknown> => {
				const res = await authFetch("/api/medications?includeObsolete=true");
				if (!res.ok) {
					throw new Error(`HTTP ${res.status}`);
				}
				return res.json();
			};
			try {
				// Only the request that wins the race reaches the code below, so a late response cannot apply.
				const data = await withDeadline(fetchList(), LOAD_DEADLINE_MS);
				if (!isCurrent()) return "superseded";
				if (!isMedicationList(data)) {
					throw new Error("Invalid medications payload");
				}
				setMeds(data);
				return "applied";
			} catch (error: unknown) {
				if (!isCurrent()) return "superseded";
				// The last known list stays visible, also after a non-silent load.
				log.warn("[useMedications] load medications failed", { error: getErrorMessage(error) });
				setRefreshFailed(true);
				return "failed";
			}
		},
		[authFetch]
	);

	const runQueue = useCallback(
		async (queue: LoadQueue, first: LoadBatch) => {
			let batch: LoadBatch | null = first;
			while (batch) {
				queue.running = batch;
				setLoading(!batch.silent);
				const result = await requestMedications(queue);
				batch.resolve(result);
				if (queue !== queueRef.current) return;
				// The failure ends only with an applied batch that has no trailing reload waiting: that reload may
				// see newer data, and this decision and the start of the trailing request happen in one step.
				if (result === "applied" && queue.next === null) setRefreshFailed(false);
				batch = queue.next;
				queue.next = null;
			}
			queue.running = null;
			setLoading(false);
		},
		[requestMedications]
	);

	const loadMeds: LoadMedications = useCallback(
		({ silent = false } = {}) => {
			const queue = queueRef.current;
			if (!queue.running) {
				const batch = createBatch(silent);
				void runQueue(queue, batch);
				return batch.promise;
			}
			queue.next ??= createBatch(silent);
			queue.next.silent &&= silent;
			return queue.next.promise;
		},
		[runQueue]
	);

	// A mutation takes its reload at its start. After an in-place identity change (`clearMedicationsState`) the
	// reload of a mutation from before the change resolves "superseded" without touching the new identity's queue.
	const captureReload = useCallback((): LoadMedications => {
		const queue = queueRef.current;
		return (options) => (queue === queueRef.current ? loadMeds(options) : Promise.resolve("superseded"));
	}, [loadMeds]);

	const deleteMed = useCallback(
		async (id: number, editingId: number | null, resetForm: () => void) => {
			const reload = captureReload();
			try {
				const response = await authFetch(`/api/medications/${id}`, { method: "DELETE" });
				if (!response.ok) {
					throw new Error(`HTTP ${response.status}`);
				}
			} catch (error) {
				log.warn("[useMedications] delete medication failed", { medicationId: id, error: getErrorMessage(error) });
			}
			if (editingId === id) resetForm();
			void reload();
		},
		[authFetch, captureReload]
	);

	const uploadMedImage = useCallback(
		async (medId: number, file: File) => {
			const reload = captureReload();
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

				void reload();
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
		[authFetch, captureReload]
	);

	const deleteMedImage = useCallback(
		async (medId: number) => {
			const reload = captureReload();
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
			void reload();
		},
		[authFetch, captureReload]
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
		captureReload,
		deleteMed,
		uploadMedImage,
		deleteMedImage,
	};
}
