import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type MedicationLoadResult, useMedications } from "../../hooks/useMedications";
import type { Medication } from "../../types";

const loggerMock = vi.hoisted(() => ({
	warn: vi.fn(),
	error: vi.fn(),
	info: vi.fn(),
	debug: vi.fn(),
}));
const MEDICATIONS_URL = "/api/medications?includeObsolete=true";
const withSignal = { signal: expect.any(AbortSignal) };
const authFetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => fetch(input, init));

vi.mock("../../components/Auth", () => ({ useAuth: () => ({ authFetch: authFetchMock }) }));

vi.mock("../../utils/logger", () => ({ log: loggerMock }));

function queueResponses(...payloads: unknown[]) {
	for (const payload of payloads) {
		(global.fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
			ok: true,
			json: () => Promise.resolve(payload),
		});
	}
}

describe("useMedications", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		authFetchMock.mockImplementation((input: RequestInfo | URL, init?: RequestInit) => fetch(input, init));
		(global.fetch as ReturnType<typeof vi.fn>).mockResolvedValue({
			ok: true,
			json: () => Promise.resolve([]),
		});
	});

	afterEach(() => {
		vi.clearAllMocks();
	});

	it("loads medications through authFetch", async () => {
		(global.fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
			ok: true,
			json: () => Promise.resolve([]),
		});

		const { result } = renderHook(() => useMedications());

		act(() => {
			result.current.loadMeds();
		});

		await waitFor(() => {
			expect(authFetchMock).toHaveBeenCalledWith(MEDICATIONS_URL, withSignal);
		});
	});

	it("initializes with empty state", () => {
		const { result } = renderHook(() => useMedications());

		expect(result.current.meds).toEqual([]);
		expect(result.current.loading).toBe(false);
		expect(result.current.saving).toBe(false);
		expect(result.current.uploadingImage).toBe(false);
	});

	it("loads medications from API", async () => {
		const mockMeds = [{ id: 1, name: "TestMed", packCount: 1 }];

		(global.fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
			ok: true,
			json: () => Promise.resolve(mockMeds),
		});

		const { result } = renderHook(() => useMedications());

		act(() => {
			result.current.loadMeds();
		});

		expect(result.current.loading).toBe(true);

		await waitFor(() => {
			expect(result.current.meds).toEqual(mockMeds);
		});

		expect(authFetchMock).toHaveBeenCalledWith(MEDICATIONS_URL, withSignal);
	});

	it("silently refreshes medication data without toggling global loading", async () => {
		let resolveRefresh: ((response: { ok: boolean; json: () => Promise<unknown> }) => void) | undefined;
		const refreshedMeds = [{ id: 2, name: "Refreshed" }];
		(global.fetch as ReturnType<typeof vi.fn>).mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					resolveRefresh = resolve;
				})
		);

		const { result } = renderHook(() => useMedications());
		let refresh: Promise<MedicationLoadResult> | undefined;
		act(() => {
			refresh = result.current.loadMeds({ silent: true });
		});

		expect(result.current.loading).toBe(false);
		resolveRefresh?.({ ok: true, json: () => Promise.resolve(refreshedMeds) });
		await act(async () => {
			await refresh;
		});
		expect(result.current.loading).toBe(false);
		expect(result.current.meds).toEqual(refreshedMeds);
	});

	it("keeps visible medication data when a silent refresh fails", async () => {
		const initialMeds = [{ id: 1, name: "Visible" }];
		(global.fetch as ReturnType<typeof vi.fn>)
			.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve(initialMeds) })
			.mockRejectedValueOnce(new Error("Refresh failed"));
		const { result } = renderHook(() => useMedications());

		await act(async () => {
			await result.current.loadMeds();
			await result.current.loadMeds({ silent: true });
		});

		expect(result.current.loading).toBe(false);
		expect(result.current.meds).toEqual(initialMeds);
	});

	it("handles API error gracefully", async () => {
		(global.fetch as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error("Network error"));

		const { result } = renderHook(() => useMedications());

		act(() => {
			result.current.loadMeds();
		});

		await waitFor(() => {
			expect(result.current.loading).toBe(false);
		});

		expect(result.current.meds).toEqual([]);
		expect(loggerMock.warn).toHaveBeenCalledWith(
			"[useMedications] load medications failed",
			expect.objectContaining({ error: "Network error" })
		);
	});

	it("treats a non-array response as a failed load and keeps the last known list", async () => {
		const knownMeds = [{ id: 1, name: "Known" }];
		queueResponses(knownMeds, { not: "array" });
		const { result } = renderHook(() => useMedications());

		await act(async () => {
			await result.current.loadMeds();
		});
		let outcome: MedicationLoadResult | undefined;
		await act(async () => {
			outcome = await result.current.loadMeds();
		});

		expect(outcome).toBe("failed");
		expect(result.current.meds).toEqual(knownMeds);
		expect(result.current.refreshFailed).toBe(true);
		expect(result.current.loading).toBe(false);
		expect(loggerMock.warn).toHaveBeenCalledWith(
			"[useMedications] load medications failed",
			expect.objectContaining({ error: "Invalid medications payload" })
		);
	});

	it.each([
		["an entry without a numeric id", [{ id: 1 }, { name: "No id" }]],
		["a null entry", [null]],
		["a string id", [{ id: "1" }]],
	])("treats an array with %s as a failed load", async (_name, payload) => {
		const knownMeds = [{ id: 1, name: "Known" }];
		queueResponses(knownMeds, payload);
		const { result } = renderHook(() => useMedications());

		await act(async () => {
			await result.current.loadMeds();
			await result.current.loadMeds({ silent: true });
		});

		expect(result.current.meds).toEqual(knownMeds);
		expect(result.current.refreshFailed).toBe(true);
	});

	it("keeps the last known list when a non-silent load fails with an HTTP error", async () => {
		const knownMeds = [{ id: 1, name: "Known" }];
		(global.fetch as ReturnType<typeof vi.fn>)
			.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve(knownMeds) })
			.mockResolvedValueOnce({ ok: false, status: 503 });
		const { result } = renderHook(() => useMedications());

		await act(async () => {
			await result.current.loadMeds();
		});
		let outcome: MedicationLoadResult | undefined;
		await act(async () => {
			outcome = await result.current.loadMeds();
		});

		expect(outcome).toBe("failed");
		expect(result.current.meds).toEqual(knownMeds);
		expect(result.current.refreshFailed).toBe(true);
		expect(result.current.loading).toBe(false);
		expect(loggerMock.warn).toHaveBeenCalledWith(
			"[useMedications] load medications failed",
			expect.objectContaining({ error: "HTTP 503" })
		);
	});

	it("reports a failed silent load and clears the failure once a later load is applied", async () => {
		const freshMeds = [{ id: 1, name: "Fresh" }];
		(global.fetch as ReturnType<typeof vi.fn>)
			.mockRejectedValueOnce(new Error("offline"))
			.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve(freshMeds) });
		const { result } = renderHook(() => useMedications());

		let outcome: MedicationLoadResult | undefined;
		await act(async () => {
			outcome = await result.current.loadMeds({ silent: true });
		});
		expect(outcome).toBe("failed");
		expect(result.current.refreshFailed).toBe(true);

		await act(async () => {
			outcome = await result.current.loadMeds({ silent: true });
		});
		expect(outcome).toBe("applied");
		expect(result.current.refreshFailed).toBe(false);
		expect(result.current.meds).toEqual(freshMeds);
	});

	describe("overlapping loads", () => {
		function deferredLoads() {
			const responses: Array<(meds: unknown) => void> = [];
			(global.fetch as ReturnType<typeof vi.fn>).mockImplementation(
				() =>
					new Promise((resolve) => {
						responses.push((meds) => resolve({ ok: true, json: () => Promise.resolve(meds) }));
					})
			);
			return responses;
		}

		it.each([
			["non-silent", false],
			["silent", true],
		])("ignores an older %s response that arrives after the newer one", async (_name, silent) => {
			const respond = deferredLoads();
			const oldMeds = [{ id: 1, name: "Old" }];
			const newMeds = [{ id: 1, name: "New" }];
			const { result } = renderHook(() => useMedications());

			let older: Promise<MedicationLoadResult> = Promise.resolve("failed");
			let newer: Promise<MedicationLoadResult> = Promise.resolve("failed");
			act(() => {
				older = result.current.loadMeds({ silent });
				newer = result.current.loadMeds({ silent });
			});
			await act(async () => {
				respond[1](newMeds);
				await newer;
			});
			expect(result.current.meds).toEqual(newMeds);
			await act(async () => {
				respond[0](oldMeds);
				await older;
			});

			expect(result.current.meds).toEqual(newMeds);
			expect(result.current.loading).toBe(false);
		});

		it("lets a replaced load wait for the newest load and report its outcome", async () => {
			const respond = deferredLoads();
			const newMeds = [{ id: 1, name: "New" }];
			const { result } = renderHook(() => useMedications());
			let older: Promise<MedicationLoadResult> = Promise.resolve("failed");
			act(() => {
				older = result.current.loadMeds({ silent: true });
				void result.current.loadMeds({ silent: true });
			});
			let olderOutcome: MedicationLoadResult | undefined;
			void older.then((outcome) => {
				olderOutcome = outcome;
			});

			// The older response arrives first but must neither apply nor settle the older call.
			await act(async () => {
				respond[0]([{ id: 1, name: "Old" }]);
			});
			expect(olderOutcome).toBeUndefined();
			expect(result.current.meds).toEqual([]);

			await act(async () => {
				respond[1](newMeds);
				await older;
			});
			expect(olderOutcome).toBe("applied");
			expect(result.current.meds).toEqual(newMeds);
		});

		it("does not report a failed older load when the newest load was applied", async () => {
			const respond = deferredLoads();
			const { result } = renderHook(() => useMedications());
			let older: Promise<MedicationLoadResult> = Promise.resolve("applied");
			let newer: Promise<MedicationLoadResult> = Promise.resolve("applied");
			act(() => {
				older = result.current.loadMeds({ silent: true });
				newer = result.current.loadMeds({ silent: true });
			});
			await act(async () => {
				respond[1]([{ id: 1, name: "New" }]);
				await newer;
				respond[0]({ not: "array" });
				await older;
			});

			expect(result.current.refreshFailed).toBe(false);
			expect(result.current.meds).toEqual([{ id: 1, name: "New" }]);
			expect(loggerMock.warn).not.toHaveBeenCalled();
		});

		it("aborts the request of the older load and treats its rejection as replaced, not as a failure", async () => {
			const signals: AbortSignal[] = [];
			(global.fetch as ReturnType<typeof vi.fn>).mockImplementation(
				(_url: string, init?: RequestInit) =>
					new Promise((resolve, reject) => {
						const signal = init?.signal as AbortSignal;
						signals.push(signal);
						signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
						if (signals.length === 2) resolve({ ok: true, json: () => Promise.resolve([{ id: 3 }]) });
					})
			);
			const { result } = renderHook(() => useMedications());

			let outcomes: MedicationLoadResult[] = [];
			await act(async () => {
				const older = result.current.loadMeds();
				const newer = result.current.loadMeds();
				outcomes = await Promise.all([older, newer]);
			});

			expect(signals[0].aborted).toBe(true);
			expect(signals[1].aborted).toBe(false);
			expect(outcomes).toEqual(["applied", "applied"]);
			expect(result.current.refreshFailed).toBe(false);
			expect(loggerMock.warn).not.toHaveBeenCalled();
		});

		it.each([
			["non-silent", false],
			["silent", true],
		])(
			"drops a late %s response after the state was cleared and keeps the next identity's list",
			async (_name, silent) => {
				const respond = deferredLoads();
				const { result } = renderHook(() => useMedications());
				let previousIdentityLoad: Promise<MedicationLoadResult> = Promise.resolve("failed");
				act(() => {
					previousIdentityLoad = result.current.loadMeds({ silent });
				});
				act(() => {
					result.current.clearMedicationsState();
				});
				expect(result.current.loading).toBe(false);

				let nextIdentityLoad: Promise<MedicationLoadResult> = Promise.resolve("failed");
				act(() => {
					nextIdentityLoad = result.current.loadMeds();
				});
				await act(async () => {
					respond[1]([{ id: 2, name: "Next identity" }]);
					await nextIdentityLoad;
				});
				let outcome: MedicationLoadResult | undefined;
				await act(async () => {
					respond[0]([{ id: 1, name: "Previous identity" }]);
					outcome = await previousIdentityLoad;
				});

				expect(outcome).toBe("superseded");
				expect(result.current.meds).toEqual([{ id: 2, name: "Next identity" }]);
			}
		);

		it("does not repopulate or flag a failure after logout when the late response fails", async () => {
			(global.fetch as ReturnType<typeof vi.fn>).mockImplementation(
				(_url: string, init: RequestInit) =>
					new Promise((_resolve, reject) => {
						(init.signal as AbortSignal).addEventListener("abort", () => reject(new Error("aborted")));
					})
			);
			const { result } = renderHook(() => useMedications());
			let pendingLoad: Promise<MedicationLoadResult> = Promise.resolve("applied");
			act(() => {
				pendingLoad = result.current.loadMeds();
			});
			act(() => {
				result.current.clearMedicationsState();
			});
			let outcome: MedicationLoadResult | undefined;
			await act(async () => {
				outcome = await pendingLoad;
			});

			expect(outcome).toBe("superseded");
			expect(result.current.meds).toEqual([]);
			expect(result.current.refreshFailed).toBe(false);
			expect(result.current.loading).toBe(false);
			expect(loggerMock.warn).not.toHaveBeenCalled();
		});
	});

	it("deletes medication", async () => {
		const mockMeds = [{ id: 1, name: "TestMed" }];
		(global.fetch as ReturnType<typeof vi.fn>)
			.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve(mockMeds) })
			.mockResolvedValueOnce({ ok: true })
			.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve([]) });

		const mockResetForm = vi.fn();
		const { result } = renderHook(() => useMedications());

		// First load meds
		act(() => {
			result.current.loadMeds();
		});

		await waitFor(() => {
			expect(result.current.meds).toEqual(mockMeds);
		});

		// Then delete
		await act(async () => {
			await result.current.deleteMed(1, 1, mockResetForm);
		});

		expect(authFetchMock).toHaveBeenCalledWith("/api/medications/1", { method: "DELETE" });
		expect(mockResetForm).toHaveBeenCalled();
	});

	it("still reloads medications when delete request fails", async () => {
		(global.fetch as ReturnType<typeof vi.fn>)
			.mockRejectedValueOnce(new Error("Delete failed"))
			.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve([]) });

		const mockResetForm = vi.fn();
		const { result } = renderHook(() => useMedications());

		await act(async () => {
			await result.current.deleteMed(5, 5, mockResetForm);
		});

		expect(authFetchMock).toHaveBeenCalledWith("/api/medications/5", { method: "DELETE" });
		expect(authFetchMock).toHaveBeenCalledWith(MEDICATIONS_URL, withSignal);
		expect(mockResetForm).toHaveBeenCalled();
	});

	it("does not call resetForm if editingId does not match", async () => {
		(global.fetch as ReturnType<typeof vi.fn>)
			.mockResolvedValueOnce({ ok: true })
			.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve([]) });

		const mockResetForm = vi.fn();
		const { result } = renderHook(() => useMedications());

		await act(async () => {
			await result.current.deleteMed(1, 2, mockResetForm);
		});

		expect(mockResetForm).not.toHaveBeenCalled();
	});

	it("uploads medication image", async () => {
		(global.fetch as ReturnType<typeof vi.fn>)
			.mockResolvedValueOnce({ ok: true })
			.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve([]) });

		const { result } = renderHook(() => useMedications());
		const file = new File(["test"], "test.jpg", { type: "image/jpeg" });

		await act(async () => {
			await result.current.uploadMedImage(1, file);
		});

		expect(fetch).toHaveBeenCalledWith(
			"/api/medications/1/image",
			expect.objectContaining({
				method: "POST",
				body: expect.any(FormData),
			})
		);
	});

	it("handles image upload error", async () => {
		(global.fetch as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error("Upload failed"));

		const { result } = renderHook(() => useMedications());
		const file = new File(["test"], "test.jpg", { type: "image/jpeg" });

		await expect(
			act(async () => {
				await result.current.uploadMedImage(1, file);
			})
		).rejects.toThrow("Upload failed");

		expect(result.current.uploadingImage).toBe(false);
	});

	it("deletes medication image", async () => {
		(global.fetch as ReturnType<typeof vi.fn>)
			.mockResolvedValueOnce({ ok: true })
			.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve([]) });

		const { result } = renderHook(() => useMedications());

		await act(async () => {
			await result.current.deleteMedImage(1);
		});

		expect(authFetchMock).toHaveBeenCalledWith("/api/medications/1/image", { method: "DELETE" });
	});

	it("allows setting meds directly", () => {
		const { result } = renderHook(() => useMedications());

		const newMeds: Medication[] = [
			{
				id: 1,
				name: "NewMed",
				packageType: "blister",
				packCount: 1,
				blistersPerPack: 1,
				pillsPerBlister: 30,
				looseTablets: 0,
				takenBy: [],
				blisters: [],
				updatedAt: null,
			},
		];

		act(() => {
			result.current.setMeds(newMeds);
		});

		expect(result.current.meds).toEqual(newMeds);
	});

	it("allows setting saving state", () => {
		const { result } = renderHook(() => useMedications());

		act(() => {
			result.current.setSaving(true);
		});

		expect(result.current.saving).toBe(true);
	});
});
