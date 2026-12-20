import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useModalHistory } from "../../hooks/useModalHistory";
import { useRefill } from "../../hooks/useRefill";
import type { Coverage, Medication } from "../../types";

const feedbackMock = vi.hoisted(() => ({ showFeedback: vi.fn() }));
const authFetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => fetch(input, init));

vi.mock("../../components/Auth", () => ({
	useAuth: () => ({
		authFetch: authFetchMock,
	}),
}));

vi.mock("../../context/FeedbackContext", () => ({
	useFeedback: () => ({
		showFeedback: feedbackMock.showFeedback,
		dismissFeedback: vi.fn(),
		clearFeedback: vi.fn(),
	}),
}));

function parseRequestBody(requestInit: RequestInit | undefined) {
	expect(requestInit).toBeDefined();
	expect(typeof requestInit?.body).toBe("string");
	return JSON.parse(requestInit?.body as string) as Record<string, unknown>;
}

// The medication reload reports whether its response was applied, which decides how an unknown refill
// outcome is worded.
const reloadApplied = () => vi.fn().mockResolvedValue(true);

function createRefillMedication(overrides: Partial<Medication> = {}): Medication {
	return {
		id: 1,
		name: "Test Med",
		packCount: 1,
		blistersPerPack: 2,
		pillsPerBlister: 10,
		looseTablets: 5,
		takenBy: [],
		packageType: "blister",
		blisters: [],
		updatedAt: null,
		...overrides,
	};
}

async function submitZeroedStockCorrection(options: { id: number; med: Medication; coverage: Coverage }) {
	(global.fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ ok: true });

	const mockLoadMeds = vi.fn();
	const { result } = renderHook(() => useRefill());

	act(() => {
		result.current.openEditStockModal(options.med, { all: [options.coverage] });
		result.current.setEditStockFullBlisters(0);
		result.current.setEditStockPartialBlisterPills(0);
	});

	await act(async () => {
		await result.current.submitStockCorrection(options.id, options.med, mockLoadMeds);
	});

	const [, requestInit] = authFetchMock.mock.calls[0] ?? [];
	return parseRequestBody(requestInit);
}

describe("useRefill", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		authFetchMock.mockImplementation((input: RequestInfo | URL, init?: RequestInit) => fetch(input, init));
		(global.fetch as ReturnType<typeof vi.fn>).mockResolvedValue({
			ok: true,
			json: () => Promise.resolve({}),
		});
		vi.spyOn(window.history, "pushState").mockImplementation(() => {});
		vi.spyOn(window.history, "back").mockImplementation(() => {});
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("loads refill history through authFetch", async () => {
		(global.fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
			ok: true,
			json: () => Promise.resolve([]),
		});

		const { result } = renderHook(() => useRefill());

		await act(async () => {
			await result.current.loadRefillHistory(1);
		});

		expect(authFetchMock).toHaveBeenCalledWith("/api/medications/1/refills");
	});

	it("initializes with default state", () => {
		const { result } = renderHook(() => useRefill());

		expect(result.current.showRefillModal).toBe(false);
		expect(result.current.refillPacks).toBe(1);
		expect(result.current.refillLoose).toBe(0);
		expect(result.current.refillSaving).toBe(false);
		expect(result.current.refillHistory).toEqual([]);
		expect(result.current.refillHistoryExpanded).toBe(false);
		expect(result.current.showEditStockModal).toBe(false);
	});

	it("loads refill history", async () => {
		const mockHistory = [
			{ id: 1, packsAdded: 2, loosePillsAdded: 0, quantityAdded: 20, createdAt: "2024-03-15T10:00:00Z" },
		];

		(global.fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
			ok: true,
			json: () => Promise.resolve(mockHistory),
		});

		const { result } = renderHook(() => useRefill());

		await act(async () => {
			await result.current.loadRefillHistory(1);
		});

		expect(result.current.refillHistory).toEqual(mockHistory);
	});

	it("handles refill history with refills wrapper", async () => {
		const mockHistory = {
			refills: [{ id: 1, packsAdded: 2, quantityAdded: 20, createdAt: "2024-03-15T10:00:00Z" }],
		};

		(global.fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
			ok: true,
			json: () => Promise.resolve(mockHistory),
		});

		const { result } = renderHook(() => useRefill());

		await act(async () => {
			await result.current.loadRefillHistory(1);
		});

		expect(result.current.refillHistory).toEqual(mockHistory.refills);
	});

	it("handles refill history error", async () => {
		(global.fetch as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error("Network error"));

		const { result } = renderHook(() => useRefill());

		await act(async () => {
			await result.current.loadRefillHistory(1);
		});

		expect(result.current.refillHistory).toEqual([]);
	});

	it("opens refill modal and pushes history", () => {
		const { result } = renderHook(() => useRefill());

		act(() => {
			result.current.openRefillModal();
		});

		expect(result.current.showRefillModal).toBe(true);
		expect(window.history.pushState).toHaveBeenCalledWith({ modal: "refill" }, "");
	});

	it("resets stale refill form state when opening modal", () => {
		const { result } = renderHook(() => useRefill());

		act(() => {
			result.current.setRefillPacks(4);
			result.current.setRefillLoose(9);
			result.current.setUsePrescriptionRefill(true);
		});

		act(() => {
			result.current.openRefillModal();
		});

		expect(result.current.showRefillModal).toBe(true);
		expect(result.current.refillPacks).toBe(1);
		expect(result.current.refillLoose).toBe(0);
		expect(result.current.usePrescriptionRefill).toBe(false);
	});

	it("closes refill modal using history back", () => {
		const { result } = renderHook(() => useRefill());

		act(() => {
			result.current.openRefillModal();
		});

		act(() => {
			result.current.closeRefillModal();
		});

		expect(window.history.back).toHaveBeenCalled();
	});

	it("does not call history back when refill modal not open", () => {
		const { result } = renderHook(() => useRefill());

		act(() => {
			result.current.closeRefillModal();
		});

		expect(window.history.back).not.toHaveBeenCalled();
	});

	it("submits refill successfully", async () => {
		(global.fetch as ReturnType<typeof vi.fn>)
			.mockResolvedValueOnce({
				ok: true,
				json: () => Promise.resolve({ newStock: { packCount: 3, looseTablets: 5 } }),
			})
			.mockResolvedValueOnce({
				ok: true,
				json: () => Promise.resolve([]),
			});

		const mockLoadMeds = vi.fn();

		const { result } = renderHook(() => useRefill());

		// Open modal first
		act(() => {
			result.current.openRefillModal();
		});

		await act(async () => {
			await result.current.submitRefill(1, mockLoadMeds);
		});

		expect(authFetchMock).toHaveBeenNthCalledWith(
			1,
			"/api/medications/1/refill",
			expect.objectContaining({
				method: "POST",
				body: JSON.stringify({ packsAdded: 1, loosePillsAdded: 0, quantityAdded: 0, usePrescription: false }),
			})
		);
		expect(authFetchMock).toHaveBeenNthCalledWith(2, "/api/medications/1/refills");
		expect(mockLoadMeds).toHaveBeenCalled();
	});

	it.each(["refill", "stock"])(
		"dismisses successful %s saves without closing the underlying detail on popstate",
		async (kind) => {
			const parentClose = vi.fn();
			const { result } = renderHook(() => {
				useModalHistory(true, "medDetail", parentClose);
				return useRefill();
			});
			const med = createRefillMedication();
			act(() => {
				if (kind === "refill") result.current.openRefillModal();
				else result.current.openEditStockModal(med, { all: [] });
			});
			await act(async () => {
				if (kind === "refill") await result.current.submitRefill(1, vi.fn());
				else await result.current.submitStockCorrection(1, med, vi.fn());
			});
			expect(result.current.showRefillModal).toBe(false);
			expect(result.current.showEditStockModal).toBe(false);
			expect(window.history.back).toHaveBeenCalledTimes(1);
			act(() => window.dispatchEvent(new PopStateEvent("popstate")));
			expect(parentClose).not.toHaveBeenCalled();
			act(() => window.dispatchEvent(new PopStateEvent("popstate")));
			expect(parentClose).toHaveBeenCalledTimes(1);
		}
	);

	it.each([
		{ status: 409, message: "refill.errors.conflict" },
		{ status: 400, message: "refill.errors.failed" },
	])("keeps the refill modal open and reports a $status response inline", async ({ status, message }) => {
		(global.fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ ok: false, status });
		const mockLoadMeds = vi.fn();
		const { result } = renderHook(() => useRefill());
		act(() => {
			result.current.openRefillModal();
		});

		await act(async () => {
			await result.current.submitRefill(1, mockLoadMeds);
		});

		expect(result.current.refillError).toBe(message);
		expect(feedbackMock.showFeedback).not.toHaveBeenCalled();
		expect(result.current.showRefillModal).toBe(true);
		expect(result.current.refillSaving).toBe(false);
		expect(mockLoadMeds).not.toHaveBeenCalled();
	});

	describe("unknown refill outcome", () => {
		const entry = { id: 7, packsAdded: 1, loosePillsAdded: 0, quantityAdded: 10, createdAt: "2024-03-15" };

		async function submitWithOutcome(settle: () => void, loadMeds = reloadApplied()) {
			settle();
			const hook = renderHook(() => useRefill());
			act(() => {
				hook.result.current.openRefillModal();
			});
			await act(async () => {
				await hook.result.current.submitRefill(1, loadMeds);
			});
			return { ...hook, loadMeds };
		}

		const mockFetch = () => global.fetch as ReturnType<typeof vi.fn>;
		it.each<[string, () => void]>([
			["a network failure", () => mockFetch().mockRejectedValueOnce(new Error("offline"))],
			[
				"a 500 response (the refill may be committed before the response fails)",
				() => mockFetch().mockResolvedValueOnce({ ok: false, status: 500 }),
			],
			["a 502 gateway response", () => mockFetch().mockResolvedValueOnce({ ok: false, status: 502 })],
			["a 503 gateway response", () => mockFetch().mockResolvedValueOnce({ ok: false, status: 503 })],
			["a 504 gateway response", () => mockFetch().mockResolvedValueOnce({ ok: false, status: 504 })],
			["a 524 timeout response", () => mockFetch().mockResolvedValueOnce({ ok: false, status: 524 })],
			["a 501 response", () => mockFetch().mockResolvedValueOnce({ ok: false, status: 501 })],
		])(
			"reports an unknown outcome inline, silently reloads only the medications, and keeps the dialog open after %s",
			async (_name, settle) => {
				const { result, loadMeds } = await submitWithOutcome(settle);

				expect(result.current.refillError).toBe("refill.errors.unknown");
				expect(feedbackMock.showFeedback).not.toHaveBeenCalled();
				expect(result.current.refillSaving).toBe(false);
				expect(result.current.showRefillModal).toBe(true);
				expect(loadMeds).toHaveBeenCalledTimes(1);
				expect(loadMeds).toHaveBeenCalledWith({ silent: true });
				// One refill POST only: the refill is never retried and the history is not reloaded.
				expect(authFetchMock).toHaveBeenCalledTimes(1);
				expect(authFetchMock.mock.calls[0]?.[1]).toMatchObject({ method: "POST" });
			}
		);

		it("states that the stock could not be refreshed when the silent reload did not apply", async () => {
			const loadMeds = vi.fn().mockResolvedValue(false);
			const { result } = await submitWithOutcome(
				() => mockFetch().mockResolvedValueOnce({ ok: false, status: 503 }),
				loadMeds
			);

			expect(result.current.refillError).toBe("refill.errors.unknownRefreshFailed");
			expect(result.current.refillSaving).toBe(false);
			expect(result.current.showRefillModal).toBe(true);
			expect(loadMeds).toHaveBeenCalledWith({ silent: true });
			expect(authFetchMock).toHaveBeenCalledTimes(1);
		});

		it("keeps submission disabled and the outcome unreported until the reload has finished", async () => {
			mockFetch().mockResolvedValueOnce({ ok: false, status: 500 });
			let finishReload: (applied: boolean) => void = () => {};
			const loadMeds = vi.fn().mockReturnValue(
				new Promise<boolean>((resolve) => {
					finishReload = resolve;
				})
			);
			const { result } = renderHook(() => useRefill());
			act(() => result.current.openRefillModal());
			let pending: Promise<void> = Promise.resolve();
			act(() => {
				pending = result.current.submitRefill(1, loadMeds);
			});
			await act(async () => {
				await Promise.resolve();
			});

			expect(loadMeds).toHaveBeenCalledTimes(1);
			expect(result.current.refillSaving).toBe(true);
			expect(result.current.refillError).toBeNull();

			await act(async () => {
				finishReload(true);
				await pending;
			});

			expect(result.current.refillSaving).toBe(false);
			expect(result.current.refillError).toBe("refill.errors.unknown");
		});

		it("leaves a reopened dialog untouched when the reload finishes after the dialog session ended", async () => {
			mockFetch().mockResolvedValueOnce({ ok: false, status: 502 });
			let finishReload: (applied: boolean) => void = () => {};
			const loadMeds = vi.fn().mockReturnValue(
				new Promise<boolean>((resolve) => {
					finishReload = resolve;
				})
			);
			const { result } = renderHook(() => useRefill());
			act(() => result.current.openRefillModal());
			let pending: Promise<void> = Promise.resolve();
			act(() => {
				pending = result.current.submitRefill(1, loadMeds);
			});
			await act(async () => {
				await Promise.resolve();
			});
			act(() => result.current.closeRefillModal());
			act(() => result.current.openRefillModal());

			await act(async () => {
				finishReload(false);
				await pending;
			});

			expect(result.current.refillError).toBeNull();
			expect(result.current.refillSaving).toBe(false);
			expect(result.current.showRefillModal).toBe(true);
		});

		it("keeps the history that was loaded before the failure", async () => {
			(global.fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
				ok: true,
				json: () => Promise.resolve([entry]),
			});
			const { result } = renderHook(() => useRefill());
			await act(async () => {
				await result.current.loadRefillHistory(1);
			});
			act(() => {
				result.current.openRefillModal();
			});
			(global.fetch as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error("offline"));

			await act(async () => {
				await result.current.submitRefill(1, reloadApplied());
			});

			expect(result.current.refillError).toBe("refill.errors.unknown");
			expect(result.current.refillHistory).toEqual([entry]);
			expect(authFetchMock).toHaveBeenCalledTimes(2);
		});

		it("keeps the warning when the remaining prescription refills are capped automatically", async () => {
			const { result } = await submitWithOutcome(() =>
				(global.fetch as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error("offline"))
			);

			act(() => result.current.capRefillPacks(1));

			expect(result.current.refillPacks).toBe(1);
			expect(result.current.refillError).toBe("refill.errors.unknown");

			act(() => result.current.setRefillPacks(2));

			expect(result.current.refillPacks).toBe(2);
			expect(result.current.refillError).toBeNull();
		});

		it.each([
			["400", 400, "refill.errors.failed"],
			["404", 404, "refill.errors.failed"],
			["409", 409, "refill.errors.conflict"],
		])("keeps the plain error and does not reload for an HTTP %s rejection", async (_name, status, message) => {
			(global.fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ ok: false, status });
			const loadMeds = vi.fn();
			const { result } = renderHook(() => useRefill());
			act(() => {
				result.current.openRefillModal();
			});

			await act(async () => {
				await result.current.submitRefill(1, loadMeds);
			});

			expect(result.current.refillError).toBe(message);
			expect(result.current.refillSaving).toBe(false);
			expect(loadMeds).not.toHaveBeenCalled();
			expect(authFetchMock).toHaveBeenCalledTimes(1);
		});
	});

	describe("refill error lifecycle", () => {
		async function openWithFailedRefill() {
			(global.fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ ok: false, status: 400 });
			const hook = renderHook(() => useRefill());
			act(() => {
				hook.result.current.openRefillModal();
			});
			await act(async () => {
				await hook.result.current.submitRefill(1, vi.fn());
			});
			expect(hook.result.current.refillError).toBe("refill.errors.failed");
			return hook;
		}

		it.each([
			["packs", (api: ReturnType<typeof useRefill>) => api.setRefillPacks(2)],
			["loose pills", (api: ReturnType<typeof useRefill>) => api.setRefillLoose(3)],
			["prescription toggle", (api: ReturnType<typeof useRefill>) => api.setUsePrescriptionRefill(true)],
		])("clears the error when the %s input is edited", async (_name, edit) => {
			const { result } = await openWithFailedRefill();

			act(() => edit(result.current));

			expect(result.current.refillError).toBeNull();
		});

		it("clears the error when the dialog is closed and reopened", async () => {
			const { result } = await openWithFailedRefill();

			act(() => result.current.closeRefillModal());
			expect(result.current.refillError).toBeNull();

			act(() => result.current.openRefillModal());
			expect(result.current.refillError).toBeNull();
		});

		it("clears the error when retrying and keeps it cleared after a successful refill", async () => {
			const { result } = await openWithFailedRefill();
			(global.fetch as ReturnType<typeof vi.fn>).mockResolvedValue({ ok: true, json: () => Promise.resolve([]) });

			await act(async () => {
				await result.current.submitRefill(1, vi.fn());
			});

			expect(result.current.refillError).toBeNull();
			expect(result.current.showRefillModal).toBe(false);
		});

		it("clears the error when a retry starts and reports the new failure", async () => {
			const { result } = await openWithFailedRefill();
			let resolveFetch: (value: { ok: boolean }) => void = () => {};
			(global.fetch as ReturnType<typeof vi.fn>).mockReturnValueOnce(
				new Promise((resolve) => {
					resolveFetch = resolve;
				})
			);

			let pending: Promise<void> = Promise.resolve();
			act(() => {
				pending = result.current.submitRefill(1, vi.fn());
			});
			expect(result.current.refillError).toBeNull();

			await act(async () => {
				resolveFetch({ ok: false });
				await pending;
			});
			expect(result.current.refillError).toBe("refill.errors.failed");
		});
	});

	describe("stale refill responses", () => {
		type FakeResponse = { ok: boolean; status?: number; json?: () => Promise<unknown> };

		function deferFetch() {
			let resolve: (value: FakeResponse) => void = () => {};
			let reject: (reason: Error) => void = () => {};
			const promise = new Promise<FakeResponse>((res, rej) => {
				resolve = res;
				reject = rej;
			});
			(global.fetch as ReturnType<typeof vi.fn>).mockReturnValueOnce(promise);
			return { resolve, reject };
		}

		// Submits for medication A, closes the dialog, and reopens it (for medication B) while A is pending.
		function submitThenReopen() {
			const request = deferFetch();
			const loadMeds = vi.fn();
			const hook = renderHook(() => useRefill());
			act(() => hook.result.current.openRefillModal());
			let pending: Promise<void> = Promise.resolve();
			act(() => {
				pending = hook.result.current.submitRefill(1, loadMeds);
			});
			expect(hook.result.current.refillSaving).toBe(true);
			act(() => hook.result.current.closeRefillModal());
			act(() => hook.result.current.openRefillModal());
			return { ...hook, request, loadMeds, pending: () => pending };
		}

		it.each([
			["a 400 response", (request: ReturnType<typeof deferFetch>) => request.resolve({ ok: false, status: 400 })],
			["a 409 response", (request: ReturnType<typeof deferFetch>) => request.resolve({ ok: false, status: 409 })],
		])("ignores %s that arrives after the dialog was reopened", async (_name, settle) => {
			const { result, request, loadMeds, pending } = submitThenReopen();

			await act(async () => {
				settle(request);
				await pending();
			});

			expect(result.current.refillError).toBeNull();
			expect(result.current.refillSaving).toBe(false);
			expect(result.current.showRefillModal).toBe(true);
			expect(loadMeds).not.toHaveBeenCalled();
			expect(authFetchMock).toHaveBeenCalledTimes(1);
		});

		it.each([
			["a network failure", (request: ReturnType<typeof deferFetch>) => request.reject(new Error("offline"))],
			["a 500 response", (request: ReturnType<typeof deferFetch>) => request.resolve({ ok: false, status: 500 })],
			["a 503 response", (request: ReturnType<typeof deferFetch>) => request.resolve({ ok: false, status: 503 })],
		])("still reloads the medications silently when an obsolete session gets %s", async (_name, settle) => {
			const { result, request, loadMeds, pending } = submitThenReopen();

			await act(async () => {
				settle(request);
				await pending();
			});

			// The outcome of the refill is unknown, so the stock is refreshed, but the reopened dialog is untouched.
			expect(loadMeds).toHaveBeenCalledTimes(1);
			expect(loadMeds).toHaveBeenCalledWith({ silent: true });
			expect(result.current.refillError).toBeNull();
			expect(result.current.refillSaving).toBe(false);
			expect(result.current.showRefillModal).toBe(true);
			expect(authFetchMock).toHaveBeenCalledTimes(1);
		});

		it("does not close or reset the reopened dialog when an obsolete refill succeeds", async () => {
			const { result, request, loadMeds, pending } = submitThenReopen();
			act(() => result.current.setRefillPacks(3));

			await act(async () => {
				request.resolve({ ok: true, json: () => Promise.resolve([]) });
				await pending();
			});

			expect(result.current.showRefillModal).toBe(true);
			expect(result.current.refillPacks).toBe(3);
			// The refill was recorded, so the medications are refreshed, but the history of another medication is not.
			expect(loadMeds).toHaveBeenCalledTimes(1);
			expect(authFetchMock).toHaveBeenCalledTimes(1);
			expect(window.history.back).toHaveBeenCalledTimes(1);
		});

		it("keeps a newer in-flight submit saving when an obsolete request settles", async () => {
			const { result, request: stale, pending } = submitThenReopen();
			const newer = deferFetch();
			let newerPending: Promise<void> = Promise.resolve();
			act(() => {
				newerPending = result.current.submitRefill(2, vi.fn());
			});

			await act(async () => {
				stale.resolve({ ok: false, status: 500 });
				await pending();
			});
			expect(result.current.refillSaving).toBe(true);
			expect(result.current.refillError).toBeNull();

			await act(async () => {
				newer.resolve({ ok: false, status: 409 });
				await newerPending;
			});
			expect(result.current.refillSaving).toBe(false);
			expect(result.current.refillError).toBe("refill.errors.conflict");
		});

		it("still reports a failure inline when the dialog stays open", async () => {
			const request = deferFetch();
			const { result } = renderHook(() => useRefill());
			act(() => result.current.openRefillModal());
			let pending: Promise<void> = Promise.resolve();
			act(() => {
				pending = result.current.submitRefill(1, vi.fn());
			});

			await act(async () => {
				request.resolve({ ok: false, status: 409 });
				await pending;
			});

			expect(result.current.refillError).toBe("refill.errors.conflict");
			expect(result.current.refillSaving).toBe(false);
			expect(result.current.showRefillModal).toBe(true);
		});

		it("ends a successful refill with the history loaded, saving cleared, and the dialog closed", async () => {
			const history = [{ id: 7, packsAdded: 1, loosePillsAdded: 0, quantityAdded: 10, createdAt: "2024-03-15" }];
			const post = deferFetch();
			const historyRequest = deferFetch();
			const loadMeds = vi.fn();
			const { result } = renderHook(() => useRefill());
			act(() => result.current.openRefillModal());
			let pending: Promise<void> = Promise.resolve();
			act(() => {
				pending = result.current.submitRefill(1, loadMeds);
			});

			await act(async () => {
				post.resolve({ ok: true });
			});
			expect(result.current.refillSaving).toBe(false);
			expect(result.current.showRefillModal).toBe(false);

			await act(async () => {
				historyRequest.resolve({ ok: true, json: () => Promise.resolve(history) });
				await pending;
			});
			expect(result.current.refillHistory).toEqual(history);
			expect(result.current.refillSaving).toBe(false);
			expect(result.current.showRefillModal).toBe(false);
			expect(loadMeds).toHaveBeenCalledTimes(1);
		});

		it("ignores an earlier refill's history once the newer refill's own history load has started", async () => {
			const olderHistory = [{ id: 1, packsAdded: 1, loosePillsAdded: 0, quantityAdded: 10, createdAt: "2024-03-15" }];
			const newerHistory = [{ id: 2, packsAdded: 2, loosePillsAdded: 0, quantityAdded: 20, createdAt: "2024-03-16" }];
			const olderPost = deferFetch();
			const olderHistoryRequest = deferFetch();
			const newerPost = deferFetch();
			const newerHistoryRequest = deferFetch();
			const { result } = renderHook(() => useRefill());
			act(() => result.current.openRefillModal());
			let olderPending: Promise<void> = Promise.resolve();
			act(() => {
				olderPending = result.current.submitRefill(1, vi.fn());
			});
			// The older refill succeeded and now waits for its history while the dialog is reopened.
			await act(async () => {
				olderPost.resolve({ ok: true });
			});
			expect(authFetchMock).toHaveBeenCalledTimes(2);
			act(() => result.current.openRefillModal());
			let newerPending: Promise<void> = Promise.resolve();
			act(() => {
				newerPending = result.current.submitRefill(1, vi.fn());
			});
			await act(async () => {
				newerPost.resolve({ ok: true });
			});
			expect(authFetchMock).toHaveBeenCalledTimes(4);

			await act(async () => {
				olderHistoryRequest.resolve({ ok: true, json: () => Promise.resolve(olderHistory) });
				await olderPending;
			});
			expect(result.current.refillHistory).toEqual([]);

			await act(async () => {
				newerHistoryRequest.resolve({ ok: true, json: () => Promise.resolve(newerHistory) });
				await newerPending;
			});
			expect(result.current.refillHistory).toEqual(newerHistory);
			expect(result.current.refillSaving).toBe(false);
		});

		it("keeps a newer in-flight submit saving when an earlier refill's history arrives", async () => {
			const olderHistory = [{ id: 1, packsAdded: 1, loosePillsAdded: 0, quantityAdded: 10, createdAt: "2024-03-15" }];
			const olderPost = deferFetch();
			const olderHistoryRequest = deferFetch();
			deferFetch();
			const { result } = renderHook(() => useRefill());
			act(() => result.current.openRefillModal());
			let olderPending: Promise<void> = Promise.resolve();
			act(() => {
				olderPending = result.current.submitRefill(1, vi.fn());
			});
			await act(async () => {
				olderPost.resolve({ ok: true });
			});
			act(() => result.current.openRefillModal());
			act(() => {
				void result.current.submitRefill(1, vi.fn());
			});
			expect(result.current.refillSaving).toBe(true);

			await act(async () => {
				olderHistoryRequest.resolve({ ok: true, json: () => Promise.resolve(olderHistory) });
				await olderPending;
			});

			// Submitting does not invalidate history requests, so the still-current history is applied.
			expect(result.current.refillHistory).toEqual(olderHistory);
			expect(result.current.refillSaving).toBe(true);
			expect(result.current.showRefillModal).toBe(true);
		});

		describe("history requested when the medication detail opened", () => {
			const entry = (id: number) => ({
				id,
				packsAdded: 1,
				loosePillsAdded: 0,
				quantityAdded: 10,
				createdAt: "2024-03-15",
			});

			// Opens the detail history (GET pending), opens the dialog, and starts a refill whose POST is pending.
			function submitWhileHistoryPending() {
				const history = deferFetch();
				const post = deferFetch();
				const hook = renderHook(() => useRefill());
				let load: Promise<void> = Promise.resolve();
				act(() => {
					load = hook.result.current.loadRefillHistory(1);
				});
				act(() => hook.result.current.openRefillModal());
				let pending: Promise<void> = Promise.resolve();
				act(() => {
					pending = hook.result.current.submitRefill(1, reloadApplied());
				});
				return { ...hook, history, post, load: () => load, pending: () => pending };
			}

			it.each([
				["a 409 response", { ok: false, status: 409 }],
				["a 500 response", { ok: false, status: 500 }],
			])("still applies it when the refill fails with %s while it is pending", async (_name, failure) => {
				const { result, history, post, load, pending } = submitWhileHistoryPending();

				await act(async () => {
					post.resolve(failure);
					await pending();
				});
				expect(result.current.refillError).not.toBeNull();

				await act(async () => {
					history.resolve({ ok: true, json: () => Promise.resolve([entry(1)]) });
					await load();
				});

				expect(result.current.refillHistory).toEqual([entry(1)]);
				expect(result.current.refillSaving).toBe(false);
				expect(result.current.showRefillModal).toBe(true);
			});

			it("drops it once the history of another medication is requested", async () => {
				const { result, history, post, load, pending } = submitWhileHistoryPending();
				const otherHistory = deferFetch();
				let loadOther: Promise<void> = Promise.resolve();
				act(() => {
					loadOther = result.current.loadRefillHistory(2);
				});

				await act(async () => {
					post.resolve({ ok: false, status: 500 });
					await pending();
				});
				await act(async () => {
					history.resolve({ ok: true, json: () => Promise.resolve([entry(1)]) });
					await load();
				});
				expect(result.current.refillHistory).toEqual([]);

				await act(async () => {
					otherHistory.resolve({ ok: true, json: () => Promise.resolve([entry(2)]) });
					await loadOther;
				});
				expect(result.current.refillHistory).toEqual([entry(2)]);
			});

			it("drops it when the state is cleared after a failed refill", async () => {
				const { result, history, post, load, pending } = submitWhileHistoryPending();

				await act(async () => {
					post.resolve({ ok: false, status: 500 });
					await pending();
				});
				act(() => result.current.clearRefillState());
				await act(async () => {
					history.resolve({ ok: true, json: () => Promise.resolve([entry(1)]) });
					await load();
				});

				expect(result.current.refillHistory).toEqual([]);
			});

			it("still applies it when the refill ends with an unknown outcome while it is pending", async () => {
				const { result, history, post, load, pending } = submitWhileHistoryPending();

				await act(async () => {
					post.reject(new Error("offline"));
					await pending();
				});
				expect(result.current.refillError).toBe("refill.errors.unknown");
				await act(async () => {
					history.resolve({ ok: true, json: () => Promise.resolve([entry(1)]) });
					await load();
				});

				expect(result.current.refillHistory).toEqual([entry(1)]);
				expect(authFetchMock).toHaveBeenCalledTimes(2);
			});
		});
	});

	describe("refill history loading", () => {
		type FakeResponse = { ok: boolean; json?: () => Promise<unknown> };

		function deferHistory() {
			let resolve: (value: FakeResponse) => void = () => {};
			let reject: (reason: Error) => void = () => {};
			const promise = new Promise<FakeResponse>((res, rej) => {
				resolve = res;
				reject = rej;
			});
			(global.fetch as ReturnType<typeof vi.fn>).mockReturnValueOnce(promise);
			return { resolve, reject };
		}

		const entry = (id: number) => ({
			id,
			packsAdded: 1,
			loosePillsAdded: 0,
			quantityAdded: 10,
			createdAt: "2024-03-15",
		});
		const ok = (history: unknown[]) => ({ ok: true, json: () => Promise.resolve(history) });

		// Medication A's history is requested first and medication B's second; A's request settles late.
		it.each([
			["a successful response", (a: ReturnType<typeof deferHistory>) => a.resolve(ok([entry(1)]))],
			["a failed response", (a: ReturnType<typeof deferHistory>) => a.resolve({ ok: false })],
			["a network failure", (a: ReturnType<typeof deferHistory>) => a.reject(new Error("offline"))],
		])("ignores %s for the previous medication that arrives after the switch", async (_name, settleA) => {
			const requestA = deferHistory();
			const requestB = deferHistory();
			const { result } = renderHook(() => useRefill());
			let loadA: Promise<void> = Promise.resolve();
			let loadB: Promise<void> = Promise.resolve();
			act(() => {
				loadA = result.current.loadRefillHistory(1);
				loadB = result.current.loadRefillHistory(2);
			});

			await act(async () => {
				requestB.resolve(ok([entry(2)]));
				await loadB;
			});
			expect(result.current.refillHistory).toEqual([entry(2)]);

			await act(async () => {
				settleA(requestA);
				await loadA;
			});
			expect(result.current.refillHistory).toEqual([entry(2)]);
		});

		it("ignores a history response that arrives after the state was cleared", async () => {
			const request = deferHistory();
			const { result } = renderHook(() => useRefill());
			let load: Promise<void> = Promise.resolve();
			act(() => {
				load = result.current.loadRefillHistory(1);
			});
			act(() => result.current.clearRefillState());

			await act(async () => {
				request.resolve(ok([entry(1)]));
				await load;
			});

			expect(result.current.refillHistory).toEqual([]);
		});
	});

	describe("stale stock correction responses", () => {
		function deferPatch() {
			let resolve: (value: { ok: boolean }) => void = () => {};
			let reject: (reason: Error) => void = () => {};
			const promise = new Promise<{ ok: boolean }>((res, rej) => {
				resolve = res;
				reject = rej;
			});
			(global.fetch as ReturnType<typeof vi.fn>).mockReturnValueOnce(promise);
			return { resolve, reject };
		}

		function submitThenDismiss() {
			const request = deferPatch();
			const loadMeds = reloadApplied();
			const med = createRefillMedication();
			const hook = renderHook(() => useRefill());
			act(() => hook.result.current.openEditStockModal(med, { all: [] }));
			let pending: Promise<void> = Promise.resolve();
			act(() => {
				pending = hook.result.current.submitStockCorrection(1, med, loadMeds);
			});
			expect(hook.result.current.editStockSaving).toBe(true);
			act(() => hook.result.current.closeEditStockModal());
			return { ...hook, request, loadMeds, pending: () => pending };
		}

		it("keeps saving while a dismissed correction is pending and leaves the dialog closed when it succeeds", async () => {
			const { result, request, loadMeds, pending } = submitThenDismiss();

			expect(result.current.editStockSaving).toBe(true);

			await act(async () => {
				request.resolve({ ok: true });
				await pending();
			});

			expect(result.current.showEditStockModal).toBe(false);
			expect(result.current.editStockSaving).toBe(false);
			// The correction was stored, so the medications are refreshed.
			expect(loadMeds).toHaveBeenCalledTimes(1);
			expect(window.history.back).toHaveBeenCalledTimes(1);
		});

		it("ignores a dismissed correction failure", async () => {
			const { result, request, loadMeds, pending } = submitThenDismiss();

			await act(async () => {
				request.reject(new Error("offline"));
				await pending();
			});

			expect(result.current.showEditStockModal).toBe(false);
			expect(result.current.editStockSaving).toBe(false);
			expect(loadMeds).not.toHaveBeenCalled();
		});
	});

	describe("stock correction in flight", () => {
		const bottleMed: Medication = {
			id: 5,
			name: "Bottle",
			packageType: "bottle",
			packCount: 1,
			blistersPerPack: 1,
			pillsPerBlister: 1,
			totalPills: 120,
			looseTablets: 120,
			takenBy: [],
			blisters: [],
			updatedAt: null,
		};
		const coverageFor = (stockFloor: number) => ({
			all: [{ name: bottleMed.name, medsLeft: stockFloor, stockFloor, daysLeft: 99 }] as Coverage[],
		});

		function deferred<T>() {
			let resolve: (value: T) => void = () => {};
			let reject: (reason: Error) => void = () => {};
			const promise = new Promise<T>((res, rej) => {
				resolve = res;
				reject = rej;
			});
			return { promise, resolve, reject };
		}

		function startCorrection(loadMeds: () => Promise<boolean>) {
			const patch = deferred<{ ok: boolean }>();
			(global.fetch as ReturnType<typeof vi.fn>).mockReturnValueOnce(patch.promise);
			const hook = renderHook(() => useRefill());
			act(() => hook.result.current.openEditStockModal(bottleMed, coverageFor(10)));
			act(() => hook.result.current.setEditStockPartialBlisterPills(5));
			let pending: Promise<void> = Promise.resolve();
			act(() => {
				pending = hook.result.current.submitStockCorrection(5, bottleMed, loadMeds);
			});
			return { ...hook, patch, pending: () => pending };
		}

		it("does not reopen the dialog or prefill stale stock until the request and the reload have finished", async () => {
			const reload = deferred<boolean>();
			const { result, patch, pending } = startCorrection(() => reload.promise);
			const patchCalls = () => authFetchMock.mock.calls.filter(([, init]) => init?.method === "PATCH").length;
			expect(patchCalls()).toBe(1);

			act(() => result.current.closeEditStockModal());
			vi.mocked(window.history.pushState).mockClear();
			act(() => result.current.openEditStockModal(bottleMed, coverageFor(10)));

			expect(result.current.showEditStockModal).toBe(false);
			expect(result.current.editStockPartialBlisterPills).toBe(5);
			expect(result.current.editStockSaving).toBe(true);
			expect(window.history.pushState).not.toHaveBeenCalled();

			await act(async () => {
				patch.resolve({ ok: true });
				await Promise.resolve();
			});

			// The PATCH has settled but the medications are not reloaded yet.
			act(() => result.current.openEditStockModal(bottleMed, coverageFor(10)));
			expect(result.current.showEditStockModal).toBe(false);
			expect(result.current.editStockSaving).toBe(true);

			await act(async () => {
				reload.resolve(true);
				await pending();
			});

			expect(result.current.editStockSaving).toBe(false);
			expect(patchCalls()).toBe(1);

			act(() => result.current.openEditStockModal(bottleMed, coverageFor(5)));
			expect(result.current.showEditStockModal).toBe(true);
			expect(result.current.editStockPartialBlisterPills).toBe(5);
		});

		it("does not send a second correction while one is in flight", async () => {
			const { result, patch, pending } = startCorrection(reloadApplied());

			await act(async () => {
				await result.current.submitStockCorrection(5, bottleMed, reloadApplied());
			});

			expect(authFetchMock.mock.calls.filter(([, init]) => init?.method === "PATCH")).toHaveLength(1);

			await act(async () => {
				patch.resolve({ ok: true });
				await pending();
			});
		});

		it("releases the lock when the request fails", async () => {
			const { result, patch, pending } = startCorrection(reloadApplied());

			await act(async () => {
				patch.reject(new Error("offline"));
				await pending();
			});

			expect(result.current.editStockSaving).toBe(false);
			expect(result.current.showEditStockModal).toBe(true);

			act(() => result.current.closeEditStockModal());
			act(() => result.current.openEditStockModal(bottleMed, coverageFor(10)));
			expect(result.current.showEditStockModal).toBe(true);
			expect(result.current.editStockPartialBlisterPills).toBe(10);
		});

		it("releases the lock when the server rejects the correction", async () => {
			const loadMeds = reloadApplied();
			const { result, patch, pending } = startCorrection(loadMeds);

			await act(async () => {
				patch.resolve({ ok: false });
				await pending();
			});

			expect(result.current.editStockSaving).toBe(false);
			expect(loadMeds).not.toHaveBeenCalled();

			act(() => result.current.closeEditStockModal());
			act(() => result.current.openEditStockModal(bottleMed, coverageFor(10)));
			expect(result.current.showEditStockModal).toBe(true);
		});
	});

	it("does not submit refill if both values are 0", async () => {
		const { result } = renderHook(() => useRefill());

		act(() => {
			result.current.setRefillPacks(0);
			result.current.setRefillLoose(0);
		});

		const mockLoadMeds = vi.fn();

		await act(async () => {
			await result.current.submitRefill(1, mockLoadMeds);
		});

		expect(authFetchMock).not.toHaveBeenCalled();
	});

	it("opens edit stock modal", () => {
		const { result } = renderHook(() => useRefill());

		const mockMed: Medication = {
			id: 1,
			name: "Test Med",
			packCount: 1,
			blistersPerPack: 2,
			pillsPerBlister: 10,
			looseTablets: 5,
			takenBy: [],
			packageType: "blister",
			blisters: [],
			updatedAt: null,
		};

		const mockCoverage = {
			all: [{ name: "Test Med", medsLeft: 20, stockFloor: 20, daysLeft: 10 }] as Coverage[],
		};

		act(() => {
			result.current.openEditStockModal(mockMed, mockCoverage);
		});

		expect(result.current.showEditStockModal).toBe(true);
		expect(window.history.pushState).toHaveBeenCalledWith({ modal: "editStock" }, "");
		expect(result.current.editStockFullBlisters).toBe(1); // (20 - 5 loose) / 10 = 1
		expect(result.current.editStockPartialBlisterPills).toBe(5); // (20 - 5 loose) % 10 = 5
		expect(result.current.editStockLoosePills).toBe(5); // loose pills are tracked separately
	});

	it("prefills the floored raw stock so an unchanged save does not raise it", async () => {
		(global.fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ ok: true });
		const { result } = renderHook(() => useRefill());
		const bottleMed: Medication = {
			id: 5,
			name: "Rounding Bottle",
			packageType: "bottle",
			packCount: 1,
			blistersPerPack: 1,
			pillsPerBlister: 1,
			totalPills: 120,
			looseTablets: 120,
			takenBy: [],
			blisters: [],
			updatedAt: null,
		};
		// Raw stock 99.96 displays as 100 (medsLeft) but the backend floors it to 99.
		const coverage = { name: bottleMed.name, medsLeft: 100, stockFloor: 99, daysLeft: 99 } as Coverage;

		act(() => {
			result.current.openEditStockModal(bottleMed, { all: [coverage] });
		});

		expect(result.current.editStockPartialBlisterPills).toBe(99);

		await act(async () => {
			await result.current.submitStockCorrection(5, bottleMed, vi.fn());
		});

		const [, requestInit] = authFetchMock.mock.calls[0] ?? [];
		// Desired total 99 against a 120 base; the rounded display value 100 would have produced -20.
		expect(parseRequestBody(requestInit)).toEqual({ stockAdjustment: -21 });
	});

	describe("stock below one whole unit", () => {
		const remainderMed = createRefillMedication({ id: 14, name: "Remainder Blister", packCount: 1, looseTablets: 0 });

		it("treats a 0.7 remainder as empty: floored prefill, normal zero-reset request on save", async () => {
			(global.fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ ok: true });
			const { result } = renderHook(() => useRefill());
			const coverage = { name: remainderMed.name, medsLeft: 0.7, stockFloor: 0, daysLeft: 1 } as Coverage;

			act(() => {
				result.current.openEditStockModal(remainderMed, { all: [coverage] });
			});
			expect(result.current.editStockFullBlisters).toBe(0);
			expect(result.current.editStockPartialBlisterPills).toBe(0);
			expect(result.current.editStockLoosePills).toBe(0);

			await act(async () => {
				await result.current.submitStockCorrection(remainderMed.id, remainderMed, vi.fn());
			});

			const [, requestInit] = authFetchMock.mock.calls[0] ?? [];
			expect(parseRequestBody(requestInit)).toEqual({ stockAdjustment: 0, packCount: 0, looseTablets: 0 });
		});

		it("resets the stock only when zero is entered explicitly over a non-zero prefill", async () => {
			const med = remainderMed;
			const coverage = { name: med.name, medsLeft: 1.7, stockFloor: 1, daysLeft: 1 } as Coverage;

			const body = await submitZeroedStockCorrection({ id: med.id, med, coverage });

			expect(body).toEqual({ stockAdjustment: 0, packCount: 0, looseTablets: 0 });
		});

		it("still resets an exactly empty stock when saved unchanged", async () => {
			const med = remainderMed;
			const coverage = { name: med.name, medsLeft: 0, stockFloor: 0, daysLeft: 0 } as Coverage;

			const body = await submitZeroedStockCorrection({ id: med.id, med, coverage });

			expect(body).toEqual({ stockAdjustment: 0, packCount: 0, looseTablets: 0 });
		});
	});

	it("prefills bottle correction with total pills in partial field", () => {
		const { result } = renderHook(() => useRefill());

		const bottleMed: Medication = {
			id: 4,
			name: "Bottle Test",
			packageType: "bottle",
			packCount: 1,
			blistersPerPack: 1,
			pillsPerBlister: 1,
			looseTablets: 150,
			stockAdjustment: -2,
			takenBy: [],
			blisters: [{ usage: 1, every: 1, start: "2026-01-31T20:27:00" }],
			updatedAt: null,
		};

		act(() => {
			result.current.openEditStockModal(bottleMed, {
				all: [{ name: "Bottle Test", medsLeft: 148, stockFloor: 148, daysLeft: 148 }] as Coverage[],
			});
		});

		expect(result.current.editStockFullBlisters).toBe(0);
		expect(result.current.editStockPartialBlisterPills).toBe(148);
	});

	it("closes edit stock modal using history back", () => {
		const { result } = renderHook(() => useRefill());

		const mockMed = createRefillMedication();

		act(() => {
			result.current.openEditStockModal(mockMed, { all: [] });
		});

		act(() => {
			result.current.closeEditStockModal();
		});

		expect(window.history.back).toHaveBeenCalled();
	});

	it("submits stock correction", async () => {
		(global.fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ ok: true });

		const mockMed = createRefillMedication();

		const mockLoadMeds = vi.fn();
		const { result } = renderHook(() => useRefill());

		act(() => {
			result.current.openEditStockModal(mockMed, { all: [] });
		});

		await act(async () => {
			await result.current.submitStockCorrection(1, mockMed, mockLoadMeds);
		});

		expect(authFetchMock).toHaveBeenCalledWith(
			"/api/medications/1/stock-adjustment",
			expect.objectContaining({ method: "PATCH" })
		);
		expect(mockLoadMeds).toHaveBeenCalled();
	});

	it("handles full blister conversion in stock correction", async () => {
		(global.fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ ok: true });

		const mockMed = createRefillMedication();

		const mockLoadMeds = vi.fn();
		const { result } = renderHook(() => useRefill());

		act(() => {
			result.current.openEditStockModal(mockMed, { all: [] });
			// Set partial pills to equal a full blister
			result.current.setEditStockPartialBlisterPills(10);
		});

		await act(async () => {
			await result.current.submitStockCorrection(1, mockMed, mockLoadMeds);
		});

		expect(authFetchMock).toHaveBeenCalled();
		expect(mockLoadMeds).toHaveBeenCalled();
	});

	it("resets blister stock correction payload to zero base fields", async () => {
		(global.fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ ok: true });

		const blisterMed: Medication = {
			id: 8,
			name: "Zero Reset Blister",
			packageType: "blister",
			packCount: 2,
			blistersPerPack: 3,
			pillsPerBlister: 10,
			looseTablets: 5,
			stockAdjustment: -4,
			takenBy: [],
			blisters: [{ usage: 1, every: 1, start: "2026-01-31T20:27:00" }],
			updatedAt: null,
		};

		const mockLoadMeds = vi.fn();
		const { result } = renderHook(() => useRefill());

		act(() => {
			result.current.openEditStockModal(blisterMed, {
				all: [{ name: "Zero Reset Blister", medsLeft: 31, stockFloor: 31, daysLeft: 31 }] as Coverage[],
			});
			result.current.setEditStockFullBlisters(0);
			result.current.setEditStockPartialBlisterPills(0);
			result.current.setEditStockLoosePills(0);
		});

		await act(async () => {
			await result.current.submitStockCorrection(8, blisterMed, mockLoadMeds);
		});

		const [, requestInit] = authFetchMock.mock.calls[0] ?? [];
		const body = parseRequestBody(requestInit);
		expect(body).toEqual({
			stockAdjustment: 0,
			packCount: 0,
			looseTablets: 0,
		});
	});

	it.each([
		{ id: 9, packageType: "bottle" as const, name: "Zero Reset Bottle", totalPills: 100, looseTablets: 20 },
		{ id: 10, packageType: "inhaler" as const, name: "Zero Reset Inhaler", totalPills: 200, looseTablets: 40 },
		{ id: 11, packageType: "injection" as const, name: "Zero Reset Injection", totalPills: 12, looseTablets: 4 },
	])(
		"resets $packageType stock correction payload to zero base fields",
		async ({ id, packageType, name, totalPills, looseTablets }) => {
			(global.fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ ok: true });

			const med: Medication = {
				id,
				name,
				packageType,
				packCount: 1,
				blistersPerPack: 1,
				pillsPerBlister: 1,
				totalPills,
				looseTablets,
				stockAdjustment: 5,
				takenBy: [],
				blisters: [{ usage: 1, every: 1, start: "2026-01-31T20:27:00" }],
				updatedAt: null,
			};

			const body = await submitZeroedStockCorrection({
				id,
				med,
				coverage: { name, medsLeft: 25, stockFloor: 25, daysLeft: 25 } as Coverage,
			});

			expect(body).toEqual({
				stockAdjustment: 0,
				packCount: 0,
				looseTablets: 0,
			});
		}
	);

	it.each([
		{
			label: "liquid container",
			id: 10,
			med: {
				id: 10,
				name: "Zero Reset Liquid",
				medicationForm: "liquid",
				packageType: "liquid_container",
				doseUnit: "ml",
				packCount: 1,
				packageAmountValue: 180,
				packageAmountUnit: "ml",
				blistersPerPack: 1,
				pillsPerBlister: 1,
				totalPills: 180,
				looseTablets: 180,
				stockAdjustment: 0,
				takenBy: [],
				blisters: [{ usage: 5, every: 1, start: "2026-01-31T20:27:00" }],
				updatedAt: null,
			} satisfies Medication,
			coverage: 180,
		},
		{
			label: "tube",
			id: 11,
			med: {
				id: 11,
				name: "Zero Reset Tube",
				medicationForm: "topical",
				packageType: "tube",
				doseUnit: "units",
				packCount: 2,
				packageAmountValue: 40,
				packageAmountUnit: "g",
				blistersPerPack: 1,
				pillsPerBlister: 1,
				totalPills: 80,
				looseTablets: 80,
				stockAdjustment: 0,
				takenBy: [],
				blisters: [{ usage: 2, every: 1, start: "2026-01-31T20:27:00" }],
				updatedAt: null,
			} satisfies Medication,
			coverage: 80,
		},
	])("resets $label stock correction payload to zero amount-base fields", async ({ id, med, coverage }) => {
		const body = await submitZeroedStockCorrection({
			id,
			med,
			coverage: { name: med.name, medsLeft: coverage, stockFloor: coverage, daysLeft: coverage } as Coverage,
		});

		expect(body).toEqual({
			stockAdjustment: 0,
			packCount: 0,
			looseTablets: 0,
			totalPills: 0,
		});
	});

	it("keeps tube amount per package stable when correcting current stock", async () => {
		(global.fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ ok: true });

		const tubeMed: Medication = {
			id: 13,
			name: "Tube Stable Package Size",
			medicationForm: "topical",
			packageType: "tube",
			doseUnit: "units",
			packCount: 1,
			packageAmountValue: 40,
			packageAmountUnit: "g",
			blistersPerPack: 1,
			pillsPerBlister: 1,
			totalPills: 40,
			looseTablets: 40,
			stockAdjustment: 0,
			takenBy: [],
			blisters: [{ usage: 2, every: 1, start: "2026-01-31T20:27:00" }],
			updatedAt: null,
		};

		const mockLoadMeds = vi.fn();
		const { result } = renderHook(() => useRefill());

		act(() => {
			result.current.openEditStockModal(tubeMed, {
				all: [{ name: tubeMed.name, medsLeft: 24, stockFloor: 24, daysLeft: 12 }] as Coverage[],
			});
			result.current.setEditStockPartialBlisterPills(24);
		});

		await act(async () => {
			await result.current.submitStockCorrection(13, tubeMed, mockLoadMeds);
		});

		const [, requestInit] = authFetchMock.mock.calls[0] ?? [];
		const body = parseRequestBody(requestInit);
		expect(body).toEqual({
			stockAdjustment: 0,
			packCount: 1,
			totalPills: 24,
			looseTablets: 24,
			packageAmountValue: 40,
		});
	});

	it("keeps liquid stock correction base fields aligned", async () => {
		(global.fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ ok: true });

		const liquidMed: Medication = {
			id: 12,
			name: "Aligned Liquid",
			medicationForm: "liquid",
			packageType: "liquid_container",
			doseUnit: "ml",
			packCount: 1,
			packageAmountValue: 180,
			packageAmountUnit: "ml",
			blistersPerPack: 1,
			pillsPerBlister: 1,
			totalPills: 180,
			looseTablets: 180,
			stockAdjustment: 0,
			takenBy: [],
			blisters: [{ usage: 5, every: 1, start: "2026-01-31T20:27:00" }],
			updatedAt: null,
		};

		const mockLoadMeds = vi.fn();
		const { result } = renderHook(() => useRefill());

		act(() => {
			result.current.openEditStockModal(liquidMed, {
				all: [{ name: liquidMed.name, medsLeft: 180, stockFloor: 180, daysLeft: 36 }] as Coverage[],
			});
			result.current.setEditStockFullBlisters(2);
			result.current.setEditStockPartialBlisterPills(300);
		});

		await act(async () => {
			await result.current.submitStockCorrection(12, liquidMed, mockLoadMeds);
		});

		const [, requestInit] = authFetchMock.mock.calls[0] ?? [];
		const body = parseRequestBody(requestInit);
		expect(body).toEqual({
			stockAdjustment: -60,
			packCount: 2,
			totalPills: 360,
			looseTablets: 360,
		});
	});

	it("stock correction uses loose tablets rather than bottle capacity as the base", async () => {
		(global.fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ ok: true });

		const bottleMed: Medication = {
			id: 4,
			name: "Capacity Bottle",
			packageType: "bottle",
			packCount: 0,
			blistersPerPack: 1,
			pillsPerBlister: 1,
			totalPills: 100,
			looseTablets: 20,
			stockAdjustment: 5,
			takenBy: [],
			blisters: [{ usage: 1, every: 1, start: "2026-01-31T20:27:00" }],
			updatedAt: null,
		};

		const mockLoadMeds = vi.fn();
		const { result } = renderHook(() => useRefill());

		act(() => {
			result.current.openEditStockModal(bottleMed, {
				all: [{ name: "Capacity Bottle", medsLeft: 25, stockFloor: 25, daysLeft: 25 }] as Coverage[],
			});
		});

		// User corrects current stock to 70 pills.
		act(() => {
			result.current.setEditStockPartialBlisterPills(70);
		});

		await act(async () => {
			await result.current.submitStockCorrection(4, bottleMed, mockLoadMeds);
		});

		// desiredTotal = 149
		// baseTotal (fixed) = getPackageSize(bottle) = looseTablets = 150
		// newStockAdjustment = 149 - 150 = -1
		// → getMedTotal = 150 + (-1) = 149 ✓
		const fetchCall = authFetchMock.mock.calls.find((call) => call[0] === "/api/medications/4/stock-adjustment");
		expect(fetchCall).toBeDefined();
		const body = parseRequestBody(fetchCall?.[1]);
		expect(body.stockAdjustment).toBe(50);
		expect(body.looseTablets).toBeUndefined();
	});

	it("stock correction clamps blister totals to package size", async () => {
		// Ensure blister correction enforces configured package max.
		(global.fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ ok: true });

		const blisterMed: Medication = {
			id: 2,
			name: "Blister Med",
			packageType: "blister",
			packCount: 1,
			blistersPerPack: 5,
			pillsPerBlister: 5,
			looseTablets: 0,
			stockAdjustment: 1,
			takenBy: [],
			blisters: [{ usage: 1, every: 1, start: "2026-01-30T21:07:00" }],
			updatedAt: null,
		};

		// getMedTotal for blister = 1*5*5 + 0 + 1 = 26
		// getPackageSize for blister = 1*5*5 + 0 = 25

		const mockLoadMeds = vi.fn();
		const { result } = renderHook(() => useRefill());

		// User sees 26 pills → 5 full blisters (5pills each) + 1 partial
		act(() => {
			result.current.openEditStockModal(blisterMed, {
				all: [{ name: "Blister Med", medsLeft: 26, stockFloor: 26, daysLeft: 26 }] as Coverage[],
			});
		});

		// User attempts to set 27 (+1): 5 full + 2 partial.
		act(() => {
			result.current.setEditStockFullBlisters(5);
			result.current.setEditStockPartialBlisterPills(2);
		});

		await act(async () => {
			await result.current.submitStockCorrection(2, blisterMed, mockLoadMeds);
		});

		// desiredTotal is capped to package max (25)
		// baseTotal = getPackageSize(blister) = 25
		// newStockAdjustment = 25 - 25 = 0
		const fetchCall = authFetchMock.mock.calls.find((call) => call[0] === "/api/medications/2/stock-adjustment");
		expect(fetchCall).toBeDefined();
		const body = parseRequestBody(fetchCall?.[1]);
		expect(body.stockAdjustment).toBe(0);
	});

	it("stock correction allows loose pills beyond package size", async () => {
		(global.fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ ok: true });

		const blisterMed: Medication = {
			id: 5,
			name: "Loose Friendly",
			packageType: "blister",
			packCount: 1,
			blistersPerPack: 2,
			pillsPerBlister: 10,
			looseTablets: 0,
			stockAdjustment: 0,
			takenBy: [],
			blisters: [{ usage: 1, every: 1, start: "2026-01-30T21:07:00" }],
			updatedAt: null,
		};

		const mockLoadMeds = vi.fn();
		const { result } = renderHook(() => useRefill());

		act(() => {
			result.current.openEditStockModal(blisterMed, {
				all: [{ name: "Loose Friendly", medsLeft: 0, stockFloor: 0, daysLeft: 0 }] as Coverage[],
			});
			// sealed package part at max (20), loose adds +7 beyond max
			result.current.setEditStockFullBlisters(2);
			result.current.setEditStockPartialBlisterPills(0);
			result.current.setEditStockLoosePills(7);
		});

		await act(async () => {
			await result.current.submitStockCorrection(5, blisterMed, mockLoadMeds);
		});

		const fetchCall = authFetchMock.mock.calls.find((call) => call[0] === "/api/medications/5/stock-adjustment");
		expect(fetchCall).toBeDefined();
		const body = parseRequestBody(fetchCall?.[1]);
		// NEW: baseTotal = structuralMax + finalLoosePills = 20 + 7 = 27; desiredTotal = 27 => stockAdjustment=0
		// looseTablets is sent separately so DB reflects the actual loose count after correction
		expect(body.stockAdjustment).toBe(0);
		expect(body.looseTablets).toBe(7);
	});

	it("stock correction carries partial overflow into full blisters", async () => {
		(global.fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce({ ok: true });

		const blisterMed: Medication = {
			id: 6,
			name: "Carry Partial",
			packageType: "blister",
			packCount: 11,
			blistersPerPack: 5,
			pillsPerBlister: 5,
			looseTablets: 2,
			stockAdjustment: -223,
			takenBy: [],
			blisters: [{ usage: 1, every: 1, start: "2026-01-30T21:07:00" }],
			updatedAt: null,
		};

		const mockLoadMeds = vi.fn();
		const { result } = renderHook(() => useRefill());

		act(() => {
			result.current.openEditStockModal(blisterMed, {
				all: [{ name: "Carry Partial", medsLeft: 54, stockFloor: 54, daysLeft: 54 }] as Coverage[],
			});
			// 10 full + 5 partial + 2 loose should canonicalize to 11 full + 0 partial + 2 loose => 57
			result.current.setEditStockFullBlisters(10);
			result.current.setEditStockPartialBlisterPills(5);
			result.current.setEditStockLoosePills(2);
		});

		await act(async () => {
			await result.current.submitStockCorrection(6, blisterMed, mockLoadMeds);
		});

		const fetchCall = authFetchMock.mock.calls.find((call) => call[0] === "/api/medications/6/stock-adjustment");
		expect(fetchCall).toBeDefined();
		const body = parseRequestBody(fetchCall?.[1]);
		// baseTotal = structuralMax + finalLoosePills = 275 + 2 = 277; desiredTotal = 57 => stockAdjustment = -220
		expect(body.stockAdjustment).toBe(-220);
		expect(body.looseTablets).toBe(2);
	});

	it("prefill keeps loose pills separate from partial blister pills", () => {
		const blisterMed: Medication = {
			id: 7,
			name: "Loose Separate",
			packageType: "blister",
			packCount: 11,
			blistersPerPack: 5,
			pillsPerBlister: 5,
			looseTablets: 2,
			stockAdjustment: -223,
			takenBy: [],
			blisters: [{ usage: 1, every: 1, start: "2026-01-30T21:07:00" }],
			updatedAt: null,
		};

		const { result } = renderHook(() => useRefill());

		act(() => {
			result.current.openEditStockModal(blisterMed, {
				all: [{ name: "Loose Separate", medsLeft: 54, stockFloor: 54, daysLeft: 54 }] as Coverage[],
			});
		});

		expect(result.current.editStockFullBlisters).toBe(10);
		expect(result.current.editStockPartialBlisterPills).toBe(2);
		expect(result.current.editStockLoosePills).toBe(2);
	});

	it("allows setting state directly", () => {
		const { result } = renderHook(() => useRefill());

		act(() => {
			result.current.setRefillPacks(5);
			result.current.setRefillLoose(3);
			result.current.setRefillHistoryExpanded(true);
			result.current.setShowRefillModal(true);
			result.current.setShowEditStockModal(true);
			result.current.setEditStockFullBlisters(10);
			result.current.setEditStockPartialBlisterPills(5);
		});

		expect(result.current.refillPacks).toBe(5);
		expect(result.current.refillLoose).toBe(3);
		expect(result.current.refillHistoryExpanded).toBe(true);
		expect(result.current.showRefillModal).toBe(true);
		expect(result.current.showEditStockModal).toBe(true);
		expect(result.current.editStockFullBlisters).toBe(10);
		expect(result.current.editStockPartialBlisterPills).toBe(5);
	});
});
