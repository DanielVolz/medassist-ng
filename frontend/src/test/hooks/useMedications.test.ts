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
			expect(authFetchMock).toHaveBeenCalledWith(MEDICATIONS_URL);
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

		expect(authFetchMock).toHaveBeenCalledWith(MEDICATIONS_URL);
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

	describe("single-flight loading", () => {
		const fetchMock = () => global.fetch as ReturnType<typeof vi.fn>;

		// Every request stays pending until the test settles it, in the order the requests were made.
		function deferredRequests() {
			const requests: Array<{ ok: (meds: unknown) => void; fail: () => void }> = [];
			fetchMock().mockImplementation(
				() =>
					new Promise((resolve, reject) => {
						requests.push({
							ok: (meds) => resolve({ ok: true, json: () => Promise.resolve(meds) }),
							fail: () => reject(new Error("offline")),
						});
					})
			);
			return requests;
		}

		it("never has a second request in flight and runs one trailing request for all later calls", async () => {
			const requests = deferredRequests();
			const { result } = renderHook(() => useMedications());

			let first: Promise<MedicationLoadResult> = Promise.resolve("failed");
			let second: Promise<MedicationLoadResult> = Promise.resolve("failed");
			let third: Promise<MedicationLoadResult> = Promise.resolve("failed");
			act(() => {
				first = result.current.loadMeds({ silent: true });
				second = result.current.loadMeds({ silent: true });
				third = result.current.loadMeds({ silent: true });
			});
			expect(requests).toHaveLength(1);
			expect(authFetchMock).toHaveBeenCalledWith(MEDICATIONS_URL);

			await act(async () => {
				requests[0].ok([{ id: 1, name: "Old" }]);
				await first;
			});
			expect(result.current.meds).toEqual([{ id: 1, name: "Old" }]);
			expect(requests).toHaveLength(2);

			await act(async () => {
				requests[1].ok([{ id: 1, name: "New" }]);
				await Promise.all([second, third]);
			});
			expect(requests).toHaveLength(2);
			expect(result.current.meds).toEqual([{ id: 1, name: "New" }]);
			expect(await second).toBe("applied");
			expect(await third).toBe("applied");
		});

		it("starts a new request once the queue is idle again", async () => {
			const requests = deferredRequests();
			const { result } = renderHook(() => useMedications());

			let load: Promise<MedicationLoadResult> = Promise.resolve("failed");
			act(() => {
				load = result.current.loadMeds({ silent: true });
			});
			await act(async () => {
				requests[0].ok([{ id: 1 }]);
				await load;
			});
			act(() => {
				load = result.current.loadMeds({ silent: true });
			});

			expect(requests).toHaveLength(2);
			await act(async () => {
				requests[1].ok([{ id: 2 }]);
				await load;
			});
			expect(result.current.meds).toEqual([{ id: 2 }]);
		});

		it("resolves a caller with the result of the request that served it and keeps the last list on a failed trailing run", async () => {
			const requests = deferredRequests();
			const { result } = renderHook(() => useMedications());
			let first: Promise<MedicationLoadResult> = Promise.resolve("failed");
			let second: Promise<MedicationLoadResult> = Promise.resolve("applied");
			let third: Promise<MedicationLoadResult> = Promise.resolve("applied");
			act(() => {
				first = result.current.loadMeds({ silent: true });
				second = result.current.loadMeds({ silent: true });
				third = result.current.loadMeds({ silent: true });
			});

			await act(async () => {
				requests[0].ok([{ id: 1, name: "Kept" }]);
				await first;
			});
			expect(await first).toBe("applied");
			expect(result.current.refreshFailed).toBe(false);

			await act(async () => {
				requests[1].fail();
				await Promise.all([second, third]);
			});
			expect(await second).toBe("failed");
			expect(await third).toBe("failed");
			expect(result.current.meds).toEqual([{ id: 1, name: "Kept" }]);
			expect(result.current.refreshFailed).toBe(true);

			let retry: Promise<MedicationLoadResult> = Promise.resolve("failed");
			act(() => {
				retry = result.current.loadMeds({ silent: true });
			});
			await act(async () => {
				requests[2].ok([{ id: 1, name: "Fresh" }]);
				await retry;
			});
			expect(await retry).toBe("applied");
			expect(result.current.refreshFailed).toBe(false);
			expect(result.current.meds).toEqual([{ id: 1, name: "Fresh" }]);
		});

		it("shows the global loading state only for runs that a non-silent caller asked for", async () => {
			const requests = deferredRequests();
			const { result } = renderHook(() => useMedications());
			let first: Promise<MedicationLoadResult> = Promise.resolve("failed");
			let trailing: Promise<MedicationLoadResult> = Promise.resolve("failed");
			act(() => {
				first = result.current.loadMeds({ silent: true });
				void result.current.loadMeds({ silent: true });
				trailing = result.current.loadMeds();
			});
			expect(result.current.loading).toBe(false);

			await act(async () => {
				requests[0].ok([]);
				await first;
			});
			expect(result.current.loading).toBe(true);

			await act(async () => {
				requests[1].ok([]);
				await trailing;
			});
			expect(result.current.loading).toBe(false);
		});

		it("keeps the trailing run silent when every joined caller is silent", async () => {
			const requests = deferredRequests();
			const { result } = renderHook(() => useMedications());
			let first: Promise<MedicationLoadResult> = Promise.resolve("failed");
			act(() => {
				first = result.current.loadMeds();
				void result.current.loadMeds({ silent: true });
			});
			expect(result.current.loading).toBe(true);

			await act(async () => {
				requests[0].ok([]);
				await first;
			});
			expect(result.current.loading).toBe(false);
			await act(async () => {
				requests[1].ok([]);
			});
			expect(result.current.loading).toBe(false);
		});

		it("keeps refreshFailed after a successful run while a newer load is waiting behind it", async () => {
			const requests = deferredRequests();
			const { result } = renderHook(() => useMedications());
			let failing: Promise<MedicationLoadResult> = Promise.resolve("applied");
			act(() => {
				failing = result.current.loadMeds({ silent: true });
			});
			await act(async () => {
				requests[0].fail();
				await failing;
			});
			expect(result.current.refreshFailed).toBe(true);

			// The retry loads a snapshot from before the mutation whose own reload queues up behind it.
			let retry: Promise<MedicationLoadResult> = Promise.resolve("failed");
			let mutationReload: Promise<MedicationLoadResult> = Promise.resolve("failed");
			act(() => {
				retry = result.current.loadMeds({ silent: true });
				mutationReload = result.current.loadMeds({ silent: true });
			});
			await act(async () => {
				requests[1].ok([{ id: 1, name: "Before mutation" }]);
				await retry;
			});
			expect(result.current.meds).toEqual([{ id: 1, name: "Before mutation" }]);
			expect(result.current.refreshFailed).toBe(true);

			await act(async () => {
				requests[2].ok([{ id: 1, name: "After mutation" }]);
				await mutationReload;
			});
			expect(result.current.refreshFailed).toBe(false);
			expect(result.current.meds).toEqual([{ id: 1, name: "After mutation" }]);
		});

		it("keeps refreshFailed when the waiting newer load fails after a successful run", async () => {
			const requests = deferredRequests();
			const { result } = renderHook(() => useMedications());
			let first: Promise<MedicationLoadResult> = Promise.resolve("applied");
			let second: Promise<MedicationLoadResult> = Promise.resolve("applied");
			act(() => {
				first = result.current.loadMeds({ silent: true });
				second = result.current.loadMeds({ silent: true });
			});
			await act(async () => {
				requests[0].ok([{ id: 1 }]);
				await first;
			});
			await act(async () => {
				requests[1].fail();
				await second;
			});

			expect(result.current.refreshFailed).toBe(true);
		});

		describe("deadline", () => {
			beforeEach(() => {
				vi.useFakeTimers();
			});
			afterEach(() => {
				vi.useRealTimers();
			});

			it("ends a hung request as failed, keeps the list, and lets a later load run without being overwritten by the late response", async () => {
				const requests = deferredRequests();
				const { result } = renderHook(() => useMedications());
				let hung: Promise<MedicationLoadResult> = Promise.resolve("applied");
				let waiting: Promise<MedicationLoadResult> = Promise.resolve("failed");
				act(() => {
					hung = result.current.loadMeds({ silent: true });
					waiting = result.current.loadMeds({ silent: true });
				});
				expect(requests).toHaveLength(1);

				await act(async () => {
					await vi.advanceTimersByTimeAsync(14_999);
				});
				expect(requests).toHaveLength(1);
				expect(result.current.refreshFailed).toBe(false);

				await act(async () => {
					await vi.advanceTimersByTimeAsync(1);
				});
				expect(await hung).toBe("failed");
				expect(result.current.refreshFailed).toBe(true);
				expect(loggerMock.warn).toHaveBeenCalledWith(
					"[useMedications] load medications failed",
					expect.objectContaining({ error: expect.stringContaining("Timed out") })
				);
				// The waiting caller now gets its own request.
				expect(requests).toHaveLength(2);

				await act(async () => {
					requests[1].ok([{ id: 1, name: "Fresh" }]);
					await waiting;
				});
				expect(await waiting).toBe("applied");
				expect(result.current.refreshFailed).toBe(false);

				// The response of the request that timed out arrives late and must be ignored.
				await act(async () => {
					requests[0].ok([{ id: 1, name: "Late and old" }]);
					await vi.advanceTimersByTimeAsync(0);
				});
				expect(result.current.meds).toEqual([{ id: 1, name: "Fresh" }]);
				expect(result.current.refreshFailed).toBe(false);
			});

			it("does not time out a request that answers in time", async () => {
				const requests = deferredRequests();
				const { result } = renderHook(() => useMedications());
				let load: Promise<MedicationLoadResult> = Promise.resolve("failed");
				act(() => {
					load = result.current.loadMeds({ silent: true });
				});
				await act(async () => {
					requests[0].ok([{ id: 1 }]);
					await load;
					await vi.advanceTimersByTimeAsync(60_000);
				});

				expect(await load).toBe("applied");
				expect(result.current.refreshFailed).toBe(false);
				expect(loggerMock.warn).not.toHaveBeenCalled();
			});
		});

		describe("when the state is cleared", () => {
			it.each([
				[
					"succeeds",
					(request: { ok: (meds: unknown) => void; fail: () => void }) => request.ok([{ id: 1, name: "Previous" }]),
				],
				["fails", (request: { ok: (meds: unknown) => void; fail: () => void }) => request.fail()],
			])("drops the late response of the previous identity when it %s", async (_name, settle) => {
				const requests = deferredRequests();
				const { result } = renderHook(() => useMedications());
				let previous: Promise<MedicationLoadResult> = Promise.resolve("failed");
				act(() => {
					previous = result.current.loadMeds();
				});
				act(() => {
					result.current.clearMedicationsState();
				});
				expect(result.current.loading).toBe(false);
				// The caller of the old identity is released at once instead of waiting for the request.
				expect(await previous).toBe("superseded");

				let next: Promise<MedicationLoadResult> = Promise.resolve("failed");
				act(() => {
					next = result.current.loadMeds();
				});
				expect(requests).toHaveLength(2);
				await act(async () => {
					requests[1].ok([{ id: 2, name: "Next" }]);
					await next;
				});
				await act(async () => {
					settle(requests[0]);
				});

				expect(await next).toBe("applied");
				expect(result.current.meds).toEqual([{ id: 2, name: "Next" }]);
				expect(result.current.refreshFailed).toBe(false);
				expect(result.current.loading).toBe(false);
				expect(loggerMock.warn).not.toHaveBeenCalled();
			});

			it("turns the reload of a mutation from before an identity change into a no-op for the new identity", async () => {
				const requests = deferredRequests();
				const { result } = renderHook(() => useMedications());
				const reloadOfOldMutation = result.current.captureReload();

				act(() => {
					result.current.clearMedicationsState();
				});
				let next: Promise<MedicationLoadResult> = Promise.resolve("failed");
				act(() => {
					next = result.current.loadMeds({ silent: true });
				});
				expect(requests).toHaveLength(1);

				// The old mutation finishes while the new identity's load runs: it must neither queue behind it
				// nor start a request of its own.
				let outcome: MedicationLoadResult = "applied";
				await act(async () => {
					outcome = await reloadOfOldMutation({ silent: true });
				});
				expect(outcome).toBe("superseded");
				expect(requests).toHaveLength(1);

				await act(async () => {
					requests[0].ok([{ id: 2, name: "Next" }]);
					await next;
				});
				expect(requests).toHaveLength(1);
				expect(result.current.meds).toEqual([{ id: 2, name: "Next" }]);
				expect(result.current.refreshFailed).toBe(false);
			});

			it("does not set refreshFailed of the new identity when a superseded mutation reloads", async () => {
				const requests = deferredRequests();
				const { result } = renderHook(() => useMedications());
				const reloadOfOldMutation = result.current.captureReload();
				act(() => {
					result.current.clearMedicationsState();
				});

				await act(async () => {
					await reloadOfOldMutation();
				});

				expect(requests).toHaveLength(0);
				expect(result.current.refreshFailed).toBe(false);
				expect(loggerMock.warn).not.toHaveBeenCalled();
			});

			it("reloads normally through a reload taken after the identity change", async () => {
				const requests = deferredRequests();
				const { result } = renderHook(() => useMedications());
				act(() => {
					result.current.clearMedicationsState();
				});
				const reload = result.current.captureReload();

				let outcome: Promise<MedicationLoadResult> = Promise.resolve("failed");
				act(() => {
					outcome = reload({ silent: true });
				});
				await act(async () => {
					requests[0].ok([{ id: 3, name: "Current" }]);
					await outcome;
				});
				expect(await outcome).toBe("applied");
				expect(result.current.meds).toEqual([{ id: 3, name: "Current" }]);
			});

			it("does not reload for a delete that finishes after an identity change", async () => {
				const requests = deferredRequests();
				const { result } = renderHook(() => useMedications());
				let pending: Promise<void> = Promise.resolve();
				act(() => {
					pending = result.current.deleteMed(1, null, vi.fn());
				});
				act(() => {
					result.current.clearMedicationsState();
				});
				// The delete request is the only one in flight.
				expect(requests).toHaveLength(1);
				await act(async () => {
					requests[0].ok({});
					await pending;
				});

				expect(requests).toHaveLength(1);
				expect(authFetchMock).not.toHaveBeenCalledWith(MEDICATIONS_URL);
			});

			it("does not run a queued trailing request of the previous identity and does not leak it into the next one", async () => {
				const requests = deferredRequests();
				const { result } = renderHook(() => useMedications());
				let running: Promise<MedicationLoadResult> = Promise.resolve("failed");
				let queued: Promise<MedicationLoadResult> = Promise.resolve("failed");
				act(() => {
					running = result.current.loadMeds({ silent: true });
					queued = result.current.loadMeds({ silent: true });
				});
				act(() => {
					result.current.clearMedicationsState();
				});
				expect(await running).toBe("superseded");
				expect(await queued).toBe("superseded");

				let next: Promise<MedicationLoadResult> = Promise.resolve("failed");
				act(() => {
					next = result.current.loadMeds({ silent: true });
				});
				await act(async () => {
					requests[0].ok([{ id: 1, name: "Previous" }]);
				});
				expect(requests).toHaveLength(2);
				await act(async () => {
					requests[1].ok([{ id: 2, name: "Next" }]);
					await next;
				});

				// No trailing request for the old caller, neither before nor after the new identity's request.
				expect(requests).toHaveLength(2);
				expect(result.current.meds).toEqual([{ id: 2, name: "Next" }]);
			});

			it("ends a StrictMode style clear, load, clear, load with exactly the new identity's data", async () => {
				const requests = deferredRequests();
				const { result } = renderHook(() => useMedications());
				const effectLoads: Array<Promise<MedicationLoadResult>> = [];
				act(() => {
					result.current.clearMedicationsState();
					effectLoads.push(result.current.loadMeds());
					result.current.clearMedicationsState();
					effectLoads.push(result.current.loadMeds());
				});
				expect(requests).toHaveLength(2);

				await act(async () => {
					requests[1].ok([{ id: 2, name: "Identity" }]);
					requests[0].ok([{ id: 1, name: "Discarded" }]);
					await Promise.all(effectLoads);
				});

				expect(await Promise.all(effectLoads)).toEqual(["superseded", "applied"]);
				expect(result.current.meds).toEqual([{ id: 2, name: "Identity" }]);
				expect(result.current.loading).toBe(false);
			});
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
		expect(authFetchMock).toHaveBeenCalledWith(MEDICATIONS_URL);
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
