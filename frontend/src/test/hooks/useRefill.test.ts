import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LoadMedications, MedicationLoadResult } from "../../hooks/useMedications";
import { LOAD_DEADLINE_MS, useMedications } from "../../hooks/useMedications";
import { useModalHistory } from "../../hooks/useModalHistory";
import { useRefill } from "../../hooks/useRefill";
import type { Coverage, Medication } from "../../types";

const feedbackMock = vi.hoisted(() => ({ showFeedback: vi.fn() }));
const loggerMock = vi.hoisted(() => ({ warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() }));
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

vi.mock("../../utils/logger", () => ({ log: loggerMock }));

// Translations are bare keys unless a test switches the "language" by setting a prefix.
const i18nMock = vi.hoisted(() => ({ prefix: "" }));
vi.mock("react-i18next", () => ({
	useTranslation: () => ({
		t: (key: string) => `${i18nMock.prefix}${key}`,
		i18n: { language: "en-US", changeLanguage: vi.fn() },
	}),
	I18nextProvider: ({ children }: { children: React.ReactNode }) => children,
	initReactI18next: { type: "3rdParty", init: vi.fn() },
}));

function parseRequestBody(requestInit: RequestInit | undefined) {
	expect(requestInit).toBeDefined();
	expect(typeof requestInit?.body).toBe("string");
	return JSON.parse(requestInit?.body as string) as Record<string, unknown>;
}

const reloadDone = () => vi.fn<LoadMedications>().mockResolvedValue("applied");

function deferred<T>() {
	let resolve: (value: T) => void = () => {};
	let reject: (reason: Error) => void = () => {};
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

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
		// Responses a failing test left queued must not leak into the next test.
		(global.fetch as ReturnType<typeof vi.fn>).mockReset();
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

	describe("refill history state", () => {
		const entry = (id: number) => ({
			id,
			packsAdded: 1,
			loosePillsAdded: 0,
			quantityAdded: 10,
			createdAt: "2024-03-15",
		});
		const respond = (body: unknown) => ({ ok: true, json: () => Promise.resolve(body) });
		const mockFetch = () => global.fetch as ReturnType<typeof vi.fn>;
		function deferHistory() {
			const request = deferred<ReturnType<typeof respond> | { ok: false; status: number }>();
			mockFetch().mockReturnValueOnce(request.promise);
			return request;
		}

		it.each([
			["a network failure", () => mockFetch().mockRejectedValueOnce(new Error("Network error"))],
			["an error response", () => mockFetch().mockResolvedValueOnce({ ok: false, status: 500 })],
			["a malformed payload", () => mockFetch().mockResolvedValueOnce(respond(null))],
			["an object without a refills list", () => mockFetch().mockResolvedValueOnce(respond({}))],
			["a refills value that is not a list", () => mockFetch().mockResolvedValueOnce(respond({ refills: "none" }))],
		])("reports a failed load after %s separately from an empty history", async (_name, settle) => {
			settle();
			const { result } = renderHook(() => useRefill());

			await act(async () => {
				await result.current.loadRefillHistory(1);
			});

			expect(result.current.refillHistory).toEqual([]);
			expect(result.current.refillHistoryFailed).toBe(true);
			expect(result.current.refillHistoryLoading).toBe(false);
			expect(loggerMock.warn).toHaveBeenCalledWith(
				"[useRefill] refill history request failed",
				expect.objectContaining({ medicationId: 1 })
			);
		});

		it("ends a request that never answers as a failure that can be retried", async () => {
			vi.useFakeTimers();
			try {
				mockFetch().mockReturnValueOnce(new Promise(() => {}));
				const { result } = renderHook(() => useRefill());
				let pending: Promise<void> = Promise.resolve();

				act(() => {
					pending = result.current.loadRefillHistory(1);
				});
				expect(result.current.refillHistoryLoading).toBe(true);

				await act(async () => {
					await vi.advanceTimersByTimeAsync(LOAD_DEADLINE_MS);
					await pending;
				});

				expect(result.current.refillHistoryLoading).toBe(false);
				expect(result.current.refillHistoryFailed).toBe(true);
			} finally {
				vi.useRealTimers();
			}
		});

		it("reports an empty history as loaded, not failed", async () => {
			mockFetch().mockResolvedValueOnce(respond([]));
			const { result } = renderHook(() => useRefill());

			await act(async () => {
				await result.current.loadRefillHistory(1);
			});

			expect(result.current.refillHistory).toEqual([]);
			expect(result.current.refillHistoryFailed).toBe(false);
			expect(result.current.refillHistoryLoading).toBe(false);
		});

		it("keeps the failure visible while a retry runs and ends it with the retry's result", async () => {
			mockFetch().mockRejectedValueOnce(new Error("offline"));
			const { result } = renderHook(() => useRefill());
			await act(async () => {
				await result.current.loadRefillHistory(1);
			});
			const retry = deferHistory();
			let pending: Promise<void> = Promise.resolve();

			act(() => {
				pending = result.current.loadRefillHistory(1);
			});
			expect(result.current.refillHistoryLoading).toBe(true);
			expect(result.current.refillHistoryFailed).toBe(true);

			await act(async () => {
				retry.resolve(respond([entry(7)]));
				await pending;
			});

			expect(result.current.refillHistory).toEqual([entry(7)]);
			expect(result.current.refillHistoryFailed).toBe(false);
			expect(result.current.refillHistoryLoading).toBe(false);
		});

		it("shows no entries of the previous medication while another medication's history loads", async () => {
			mockFetch().mockResolvedValueOnce(respond([entry(1)]));
			const { result } = renderHook(() => useRefill());
			await act(async () => {
				await result.current.loadRefillHistory(1);
			});
			const second = deferHistory();
			let pending: Promise<void> = Promise.resolve();

			act(() => {
				pending = result.current.loadRefillHistory(2);
			});

			expect(result.current.refillHistory).toEqual([]);
			expect(result.current.refillHistoryLoading).toBe(true);

			await act(async () => {
				second.resolve(respond([entry(2)]));
				await pending;
			});
			expect(result.current.refillHistory).toEqual([entry(2)]);
		});

		it("applies only the newest load when responses arrive out of order", async () => {
			const first = deferHistory();
			const second = deferHistory();
			const { result } = renderHook(() => useRefill());
			let pendingFirst: Promise<void> = Promise.resolve();
			let pendingSecond: Promise<void> = Promise.resolve();
			act(() => {
				pendingFirst = result.current.loadRefillHistory(1);
				pendingSecond = result.current.loadRefillHistory(2);
			});

			await act(async () => {
				second.resolve(respond([entry(2)]));
				await pendingSecond;
			});
			await act(async () => {
				first.resolve(respond([entry(1)]));
				await pendingFirst;
			});

			expect(result.current.refillHistory).toEqual([entry(2)]);
			expect(result.current.refillHistoryLoading).toBe(false);
		});

		it("ignores a failure of a superseded load", async () => {
			const first = deferHistory();
			const second = deferHistory();
			const { result } = renderHook(() => useRefill());
			let pendingFirst: Promise<void> = Promise.resolve();
			let pendingSecond: Promise<void> = Promise.resolve();
			act(() => {
				pendingFirst = result.current.loadRefillHistory(1);
				pendingSecond = result.current.loadRefillHistory(1);
			});

			await act(async () => {
				second.resolve(respond([entry(2)]));
				await pendingSecond;
			});
			await act(async () => {
				first.resolve({ ok: false, status: 500 });
				await pendingFirst;
			});

			expect(result.current.refillHistory).toEqual([entry(2)]);
			expect(result.current.refillHistoryFailed).toBe(false);
		});

		it("discards a response that arrives after the state was cleared", async () => {
			const request = deferHistory();
			const { result } = renderHook(() => useRefill());
			let pending: Promise<void> = Promise.resolve();
			act(() => {
				pending = result.current.loadRefillHistory(1);
			});

			act(() => result.current.clearRefillState());
			expect(result.current.refillHistoryLoading).toBe(false);
			await act(async () => {
				request.resolve(respond([entry(1)]));
				await pending;
			});

			expect(result.current.refillHistory).toEqual([]);
			expect(result.current.refillHistoryFailed).toBe(false);
		});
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
				json: () => Promise.resolve([]),
			})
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

		// The detail shows this medication's history before the refill dialog opens.
		await act(async () => {
			await result.current.loadRefillHistory(1);
		});
		act(() => {
			result.current.openRefillModal();
		});

		await act(async () => {
			await result.current.submitRefill(1, mockLoadMeds);
		});

		expect(authFetchMock).toHaveBeenNthCalledWith(
			2,
			"/api/medications/1/refill",
			expect.objectContaining({
				method: "POST",
				body: JSON.stringify({ packsAdded: 1, loosePillsAdded: 0, quantityAdded: 0, usePrescription: false }),
			})
		);
		expect(authFetchMock).toHaveBeenNthCalledWith(3, "/api/medications/1/refills");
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
		const mockFetch = () => global.fetch as ReturnType<typeof vi.fn>;

		async function submitWithOutcome(settle: () => void, loadMeds = reloadDone()) {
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
				// One refill POST only: the refill is never retried, and no history was shown that could be reloaded.
				expect(authFetchMock).toHaveBeenCalledTimes(1);
				expect(authFetchMock.mock.calls[0]?.[1]).toMatchObject({ method: "POST" });
			}
		);

		it("keeps the warning when the remaining prescription refills are capped automatically", async () => {
			const { result } = await submitWithOutcome(() => mockFetch().mockRejectedValueOnce(new Error("offline")));

			act(() => result.current.capRefillPacks(1));

			expect(result.current.refillPacks).toBe(1);
			expect(result.current.refillError).toBe("refill.errors.unknown");
		});

		it.each([
			["packs", (api: ReturnType<typeof useRefill>) => api.setRefillPacks(2)],
			["loose pills", (api: ReturnType<typeof useRefill>) => api.setRefillLoose(3)],
			["prescription toggle", (api: ReturnType<typeof useRefill>) => api.setUsePrescriptionRefill(true)],
		])("keeps the unknown-outcome warning when the %s input is edited", async (_name, edit) => {
			const { result } = await submitWithOutcome(() => mockFetch().mockRejectedValueOnce(new Error("offline")));

			act(() => edit(result.current));

			expect(result.current.refillError).toBe("refill.errors.unknown");
		});

		it.each([
			["400", 400, "refill.errors.failed"],
			["404", 404, "refill.errors.failed"],
			["409", 409, "refill.errors.conflict"],
		])("keeps the plain error and does not reload for an HTTP %s rejection", async (_name, status, message) => {
			const { result, loadMeds } = await submitWithOutcome(() =>
				mockFetch().mockResolvedValueOnce({ ok: false, status })
			);

			expect(result.current.refillError).toBe(message);
			expect(result.current.refillSaving).toBe(false);
			expect(loadMeds).not.toHaveBeenCalled();
			expect(authFetchMock).toHaveBeenCalledTimes(1);
		});
	});

	describe("refill idempotency key", () => {
		const mockFetch = () => global.fetch as ReturnType<typeof vi.fn>;
		const refillKeys = () =>
			authFetchMock.mock.calls
				.filter(([url]) => String(url).endsWith("/refill"))
				.map(([, init]) => new Headers(init?.headers).get("Idempotency-Key"));

		beforeEach(() => {
			let sequence = 0;
			vi.spyOn(crypto, "randomUUID").mockImplementation(
				() => `00000000-0000-4000-8000-${String(++sequence).padStart(12, "0")}`
			);
		});

		it("sends one generated key with the refill request", async () => {
			const { result } = renderHook(() => useRefill());
			act(() => result.current.openRefillModal());

			await act(async () => {
				await result.current.submitRefill(1, reloadDone());
			});

			expect(refillKeys()).toEqual(["00000000-0000-4000-8000-000000000001"]);
		});

		it("falls back to getRandomValues where crypto.randomUUID is unavailable (non-secure origin)", async () => {
			vi.stubGlobal("crypto", { getRandomValues: crypto.getRandomValues.bind(crypto) });
			try {
				const { result } = renderHook(() => useRefill());
				act(() => result.current.openRefillModal());
				await act(async () => {
					await result.current.submitRefill(1, reloadDone());
				});

				const [key] = refillKeys();
				expect(key).toMatch(/^[A-Za-z0-9_-]{16,128}$/);
			} finally {
				vi.unstubAllGlobals();
			}
		});

		it("reports a definite failure and releases the mutation lock when no key can be generated", async () => {
			const { result } = renderHook(() => useRefill());
			act(() => result.current.openRefillModal());
			vi.stubGlobal("crypto", {});
			try {
				await act(async () => {
					await result.current.submitRefill(1, reloadDone());
				});
			} finally {
				vi.unstubAllGlobals();
			}

			expect(result.current.refillSaving).toBe(false);
			expect(result.current.refillError).toBe("refill.errors.failed");
			expect(loggerMock.warn).toHaveBeenCalledWith(
				"[useRefill] refill key generation failed",
				expect.objectContaining({ medicationId: 1, error: expect.any(String) })
			);
			expect(refillKeys()).toEqual([]);
			await act(async () => {
				await result.current.submitRefill(1, reloadDone());
			});
			expect(refillKeys()).toHaveLength(1);
		});

		it("reuses the key when the same attempt is retried after an unknown outcome", async () => {
			mockFetch().mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce({ ok: false, status: 504 });
			const { result } = renderHook(() => useRefill());
			act(() => result.current.openRefillModal());

			for (let attempt = 0; attempt < 3; attempt += 1) {
				await act(async () => {
					await result.current.submitRefill(1, reloadDone());
				});
			}

			expect(refillKeys()).toEqual(Array(3).fill("00000000-0000-4000-8000-000000000001"));
			expect(result.current.refillError).toBeNull();
		});

		it("starts a new attempt with a new key after a successful refill", async () => {
			const { result } = renderHook(() => useRefill());
			act(() => result.current.openRefillModal());
			await act(async () => {
				await result.current.submitRefill(1, reloadDone());
			});
			act(() => result.current.openRefillModal());
			await act(async () => {
				await result.current.submitRefill(1, reloadDone());
			});

			expect(refillKeys()).toEqual(["00000000-0000-4000-8000-000000000001", "00000000-0000-4000-8000-000000000002"]);
		});

		it("starts a new attempt with a new key after an identity switch without reopening the dialog", async () => {
			mockFetch().mockRejectedValueOnce(new Error("offline"));
			const { result } = renderHook(() => useRefill());
			act(() => result.current.openRefillModal());
			await act(async () => {
				await result.current.submitRefill(1, reloadDone());
			});

			act(() => result.current.clearRefillState());
			await act(async () => {
				await result.current.submitRefill(1, reloadDone());
			});

			expect(refillKeys()).toEqual(["00000000-0000-4000-8000-000000000001", "00000000-0000-4000-8000-000000000002"]);
		});

		it.each([
			["the packs change", (api: ReturnType<typeof useRefill>) => api.setRefillPacks(2)],
			["the loose amount changes", (api: ReturnType<typeof useRefill>) => api.setRefillLoose(3)],
		])("uses a new key when %s after an unknown outcome", async (_name, edit) => {
			mockFetch().mockRejectedValueOnce(new Error("offline"));
			const { result } = renderHook(() => useRefill());
			act(() => result.current.openRefillModal());
			await act(async () => {
				await result.current.submitRefill(1, reloadDone());
			});

			act(() => edit(result.current));
			await act(async () => {
				await result.current.submitRefill(1, reloadDone());
			});

			expect(refillKeys()).toEqual(["00000000-0000-4000-8000-000000000001", "00000000-0000-4000-8000-000000000002"]);
		});

		it.each([
			[
				"packs",
				(api: ReturnType<typeof useRefill>) => api.setRefillPacks(2),
				(api: ReturnType<typeof useRefill>) => api.setRefillPacks(1),
			],
			[
				"loose amount",
				(api: ReturnType<typeof useRefill>) => api.setRefillLoose(3),
				(api: ReturnType<typeof useRefill>) => api.setRefillLoose(0),
			],
			[
				"prescription",
				(api: ReturnType<typeof useRefill>) => api.setUsePrescriptionRefill(true),
				(api: ReturnType<typeof useRefill>) => api.setUsePrescriptionRefill(false),
			],
		])("uses a new key after editing %s and changing it back", async (_name, edit, undo) => {
			mockFetch().mockRejectedValueOnce(new Error("offline"));
			const { result } = renderHook(() => useRefill());
			act(() => result.current.openRefillModal());
			await act(async () => {
				await result.current.submitRefill(1, reloadDone());
			});
			act(() => edit(result.current));
			act(() => undo(result.current));
			await act(async () => {
				await result.current.submitRefill(1, reloadDone());
			});
			expect(refillKeys()).toEqual(["00000000-0000-4000-8000-000000000001", "00000000-0000-4000-8000-000000000002"]);
		});

		it("uses a new key when the prescription option or the medication changes", async () => {
			mockFetch().mockRejectedValue(new Error("offline"));
			const { result } = renderHook(() => useRefill());
			act(() => result.current.openRefillModal());

			await act(async () => {
				await result.current.submitRefill(1, reloadDone(), false);
				await result.current.submitRefill(1, reloadDone(), true);
				await result.current.submitRefill(2, reloadDone(), true);
			});

			expect(new Set(refillKeys()).size).toBe(3);
		});

		it("uses a new key when the dialog is closed and opened again after an unknown outcome", async () => {
			mockFetch().mockRejectedValueOnce(new Error("offline"));
			const { result } = renderHook(() => useRefill());
			act(() => result.current.openRefillModal());
			await act(async () => {
				await result.current.submitRefill(1, reloadDone());
			});

			act(() => result.current.closeRefillModal());
			act(() => result.current.openRefillModal());
			await act(async () => {
				await result.current.submitRefill(1, reloadDone());
			});

			expect(refillKeys()).toEqual(["00000000-0000-4000-8000-000000000001", "00000000-0000-4000-8000-000000000002"]);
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

	describe("refill in flight", () => {
		type FakeResponse = { ok: boolean; status?: number };

		function deferFetch() {
			const request = deferred<FakeResponse>();
			(global.fetch as ReturnType<typeof vi.fn>).mockReturnValueOnce(request.promise);
			return request;
		}

		const postCalls = () => authFetchMock.mock.calls.filter(([, init]) => init?.method === "POST").length;

		function startRefill(loadMeds: ReturnType<typeof reloadDone> = reloadDone()) {
			const request = deferFetch();
			const hook = renderHook(() => useRefill());
			act(() => hook.result.current.openRefillModal());
			let pending: Promise<void> = Promise.resolve();
			act(() => {
				pending = hook.result.current.submitRefill(1, loadMeds);
			});
			return { ...hook, request, loadMeds, pending: () => pending };
		}

		// The detail shows `shownMedId`'s history before a refill for medication 1 is sent.
		async function startRefillWithShownHistory(
			shownMedId: number,
			shownHistory: unknown[],
			loadMeds: ReturnType<typeof reloadDone> = reloadDone()
		) {
			(global.fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
				ok: true,
				json: () => Promise.resolve(shownHistory),
			});
			const hook = renderHook(() => useRefill());
			await act(async () => {
				await hook.result.current.loadRefillHistory(shownMedId);
			});
			const request = deferFetch();
			act(() => hook.result.current.openRefillModal());
			let pending: Promise<void> = Promise.resolve();
			act(() => {
				pending = hook.result.current.submitRefill(1, loadMeds);
			});
			return { ...hook, request, loadMeds, pending: () => pending };
		}

		it("ignores a second submit while the first is pending", async () => {
			const { result, request, pending } = startRefill();
			expect(result.current.refillSaving).toBe(true);

			await act(async () => {
				await result.current.submitRefill(1, reloadDone());
			});
			expect(postCalls()).toBe(1);

			await act(async () => {
				request.resolve({ ok: false, status: 400 });
				await pending();
			});
			expect(result.current.refillSaving).toBe(false);
		});

		it.each<[string, (request: ReturnType<typeof deferFetch>) => void, unknown[] | null, string | null]>([
			["a 2xx response", (request) => request.resolve({ ok: true, status: 200 }), [], null],
			["a 400 response", (request) => request.resolve({ ok: false, status: 400 }), null, "refill.errors.failed"],
			["a 409 response", (request) => request.resolve({ ok: false, status: 409 }), null, "refill.errors.conflict"],
			[
				"a 500 response",
				(request) => request.resolve({ ok: false, status: 500 }),
				[{ silent: true }],
				"refill.errors.unknown",
			],
			[
				"a network failure",
				(request) => request.reject(new Error("offline")),
				[{ silent: true }],
				"refill.errors.unknown",
			],
		])(
			"keeps the dialog closed while pending, reports a failure globally, and releases the lock when it settles with %s",
			async (_name, settle, reloadArgs, feedbackMessage) => {
				const { result, request, loadMeds, pending } = startRefill();
				act(() => result.current.closeRefillModal());
				vi.mocked(window.history.pushState).mockClear();

				// Dismissing does not release the lock: the dialog cannot be reopened and nothing is sent twice.
				act(() => result.current.openRefillModal());
				await act(async () => {
					await result.current.submitRefill(1, reloadDone());
				});
				expect(result.current.showRefillModal).toBe(false);
				expect(result.current.refillSaving).toBe(true);
				expect(window.history.pushState).not.toHaveBeenCalled();
				expect(postCalls()).toBe(1);

				await act(async () => {
					settle(request);
					await pending();
				});

				// The dismissed dialog gets no inline error state; a failure is reported once through the global
				// feedback instead. The medications are still refreshed where useful; no history was shown, so none is reloaded.
				expect(result.current.refillSaving).toBe(false);
				expect(result.current.refillError).toBeNull();
				if (feedbackMessage === null) {
					expect(feedbackMock.showFeedback).not.toHaveBeenCalled();
				} else {
					expect(feedbackMock.showFeedback).toHaveBeenCalledTimes(1);
					expect(feedbackMock.showFeedback).toHaveBeenCalledWith({ message: feedbackMessage, tone: "error" });
				}
				expect(result.current.showRefillModal).toBe(false);
				if (reloadArgs === null) {
					expect(loadMeds).not.toHaveBeenCalled();
				} else {
					expect(loadMeds).toHaveBeenCalledTimes(1);
					expect(loadMeds).toHaveBeenCalledWith(...reloadArgs);
				}
				expect(authFetchMock).toHaveBeenCalledTimes(1);
				expect(window.history.back).toHaveBeenCalledTimes(1);

				act(() => result.current.openRefillModal());
				expect(result.current.showRefillModal).toBe(true);
				expect(window.history.pushState).toHaveBeenCalledTimes(1);
			}
		);

		it("reports the outcome inline and ends saving when the dialog stays open", async () => {
			const { result, request, pending } = startRefill();

			await act(async () => {
				request.resolve({ ok: false, status: 409 });
				await pending();
			});

			expect(result.current.refillError).toBe("refill.errors.conflict");
			expect(result.current.refillSaving).toBe(false);
			expect(result.current.showRefillModal).toBe(true);
		});

		it("ends a successful refill with the history loaded, saving cleared, and the dialog closed", async () => {
			const history = [{ id: 7, packsAdded: 1, loosePillsAdded: 0, quantityAdded: 10, createdAt: "2024-03-15" }];
			const { result, request, loadMeds, pending } = await startRefillWithShownHistory(1, []);
			(global.fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
				ok: true,
				json: () => Promise.resolve(history),
			});

			await act(async () => {
				request.resolve({ ok: true, status: 200 });
				await pending();
			});

			expect(result.current.refillSaving).toBe(false);
			expect(result.current.showRefillModal).toBe(false);
			expect(result.current.refillHistory).toEqual(history);
			expect(loadMeds).toHaveBeenCalledTimes(1);
			expect(authFetchMock).toHaveBeenNthCalledWith(3, "/api/medications/1/refills");
		});

		describe("refill history after a refill that may have been stored", () => {
			const stored = { id: 8, packsAdded: 1, loosePillsAdded: 0, quantityAdded: 10, createdAt: "2024-03-16" };
			const historyCalls = (medId: number) =>
				authFetchMock.mock.calls.filter(([url]) => url === `/api/medications/${medId}/refills`).length;
			const respondWith = (body: unknown) =>
				(global.fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
					ok: true,
					json: () => Promise.resolve(body),
				});

			it.each([false, true])(
				"reloads the shown history after a success, also when the dialog was dismissed (dismissed: %s)",
				async (dismissed) => {
					const { result, request, pending } = await startRefillWithShownHistory(1, []);
					if (dismissed) act(() => result.current.closeRefillModal());
					respondWith([stored]);

					await act(async () => {
						request.resolve({ ok: true, status: 200 });
						await pending();
					});

					expect(result.current.refillHistory).toEqual([stored]);
					expect(result.current.refillHistoryFailed).toBe(false);
					expect(result.current.refillSaving).toBe(false);
				}
			);

			it.each([
				["a 500 response", (request: ReturnType<typeof deferFetch>) => request.resolve({ ok: false, status: 500 })],
				["a network failure", (request: ReturnType<typeof deferFetch>) => request.reject(new Error("offline"))],
			])("reloads the shown history after %s so the check sees a stored refill", async (_name, settle) => {
				const { result, request, pending } = await startRefillWithShownHistory(1, []);
				respondWith([stored]);

				await act(async () => {
					settle(request);
					await pending();
				});

				expect(result.current.refillHistory).toEqual([stored]);
				expect(result.current.refillError).toBe("refill.errors.unknown");
			});

			it("reports a failed reload after an unknown outcome instead of an empty history", async () => {
				const { result, request, pending } = await startRefillWithShownHistory(1, []);
				(global.fetch as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error("offline"));

				await act(async () => {
					request.resolve({ ok: false, status: 503 });
					await pending();
				});

				expect(result.current.refillHistory).toEqual([]);
				expect(result.current.refillHistoryFailed).toBe(true);
			});

			it.each([
				["a definite 409 rejection", { ok: false, status: 409 }],
				["a definite 400 rejection", { ok: false, status: 400 }],
			])("does not reload the history after %s", async (_name, response) => {
				const { result, request, pending } = await startRefillWithShownHistory(1, []);

				await act(async () => {
					request.resolve(response);
					await pending();
				});

				expect(historyCalls(1)).toBe(1);
				expect(result.current.refillHistoryFailed).toBe(false);
			});

			it("leaves another medication's history untouched", async () => {
				const { result, request, pending } = await startRefillWithShownHistory(2, [stored]);
				// The refill is for medication 1 although the detail shows medication 2 by now.
				await act(async () => {
					request.resolve({ ok: true, status: 200 });
					await pending();
				});

				expect(historyCalls(1)).toBe(0);
				expect(historyCalls(2)).toBe(1);
				expect(result.current.refillHistory).toEqual([stored]);
			});

			it("does not wait for the history reload to release the lock", async () => {
				const { result, request } = await startRefillWithShownHistory(1, []);
				(global.fetch as ReturnType<typeof vi.fn>).mockReturnValueOnce(new Promise(() => {}));

				// The history request never answers, so the refill must settle without waiting for it.
				await act(async () => {
					request.resolve({ ok: true, status: 200 });
					await new Promise((resolve) => setTimeout(resolve, 0));
				});

				expect(result.current.refillSaving).toBe(false);
				expect(result.current.refillHistoryLoading).toBe(true);
			});

			it("requests no history for an identity that was cleared while the refill was pending", async () => {
				const { result, request, pending } = await startRefillWithShownHistory(1, []);

				act(() => result.current.clearRefillState());
				await act(async () => {
					request.resolve({ ok: true, status: 200 });
					await pending();
				});

				expect(historyCalls(1)).toBe(1);
				expect(result.current.refillHistory).toEqual([]);
			});
		});

		describe("stock reload after a successful refill", () => {
			const bottleMed = createRefillMedication({
				id: 5,
				packageType: "bottle",
				totalPills: 120,
				looseTablets: 120,
			});
			const coverage = { all: [] as Coverage[] };

			it.each([
				["the dialog is dismissed", true],
				["the history response has arrived", false],
			])("keeps the lock until the stock reload has finished when %s first", async (_name, dismissFirst) => {
				const reload = deferred<MedicationLoadResult>();
				const loadMeds = vi.fn(() => reload.promise);
				const { result, request, pending } = startRefill(loadMeds);
				if (dismissFirst) act(() => result.current.closeRefillModal());
				(global.fetch as ReturnType<typeof vi.fn>).mockResolvedValue({ ok: true, json: () => Promise.resolve([]) });
				let settled = false;

				await act(async () => {
					request.resolve({ ok: true, status: 200 });
					void pending().then(() => {
						settled = true;
					});
				});

				// The stock in the app is still the one from before the refill.
				expect(loadMeds).toHaveBeenCalledTimes(1);
				expect(settled).toBe(false);
				expect(result.current.refillSaving).toBe(true);
				act(() => result.current.openRefillModal());
				act(() => result.current.openEditStockModal(bottleMed, coverage));
				expect(result.current.showRefillModal).toBe(false);
				expect(result.current.showEditStockModal).toBe(false);
				const patchCalls = () => authFetchMock.mock.calls.filter(([, init]) => init?.method === "PATCH").length;
				await act(async () => {
					await result.current.submitStockCorrection(5, bottleMed, reloadDone());
				});
				expect(patchCalls()).toBe(0);

				await act(async () => {
					reload.resolve("applied");
					await pending();
				});

				expect(result.current.refillSaving).toBe(false);
				act(() => result.current.openEditStockModal(bottleMed, coverage));
				expect(result.current.showEditStockModal).toBe(true);
			});
		});

		describe("stock reload after an unknown outcome", () => {
			const bottleMed = createRefillMedication({
				id: 5,
				packageType: "bottle",
				totalPills: 120,
				looseTablets: 120,
			});
			const coverage = { all: [] as Coverage[] };
			const patchCalls = () => authFetchMock.mock.calls.filter(([, init]) => init?.method === "PATCH").length;

			const outcomes: [string, (request: ReturnType<typeof deferFetch>) => void][] = [
				["a 500 response", (request) => request.resolve({ ok: false, status: 500 })],
				["a 503 response", (request) => request.resolve({ ok: false, status: 503 })],
				["a network failure", (request) => request.reject(new Error("offline"))],
			];

			it.each(
				outcomes.flatMap(([name, settle]) =>
					[false, true].map((dismissed): [string, boolean, typeof settle] => [name, dismissed, settle])
				)
			)(
				"reports the outcome at once but keeps the lock until the silent reload has finished after %s (dialog dismissed: %s)",
				async (_name, dismissed, settle) => {
					const reload = deferred<MedicationLoadResult>();
					const loadMeds = vi.fn(() => reload.promise);
					const { result, request, pending } = startRefill(loadMeds);
					if (dismissed) act(() => result.current.closeRefillModal());
					let settled = false;

					await act(async () => {
						settle(request);
						void pending().then(() => {
							settled = true;
						});
					});

					// The user hears about the unknown outcome while the stock is still the one from before.
					expect(loadMeds).toHaveBeenCalledTimes(1);
					expect(loadMeds).toHaveBeenCalledWith({ silent: true });
					expect(settled).toBe(false);
					if (dismissed) {
						expect(feedbackMock.showFeedback).toHaveBeenCalledTimes(1);
						expect(feedbackMock.showFeedback).toHaveBeenCalledWith({ message: "refill.errors.unknown", tone: "error" });
						expect(result.current.refillError).toBeNull();
					} else {
						expect(result.current.refillError).toBe("refill.errors.unknown");
						expect(feedbackMock.showFeedback).not.toHaveBeenCalled();
					}
					expect(result.current.refillSaving).toBe(true);

					// Neither dialog can be opened and neither mutation can be sent from the old baseline.
					act(() => result.current.openEditStockModal(bottleMed, coverage));
					expect(result.current.showEditStockModal).toBe(false);
					if (dismissed) {
						act(() => result.current.openRefillModal());
						expect(result.current.showRefillModal).toBe(false);
					}
					await act(async () => {
						await result.current.submitStockCorrection(5, bottleMed, reloadDone());
						await result.current.submitRefill(1, reloadDone());
					});
					expect(patchCalls()).toBe(0);
					expect(postCalls()).toBe(1);

					await act(async () => {
						reload.resolve("applied");
						await pending();
					});

					expect(settled).toBe(true);
					expect(result.current.refillSaving).toBe(false);
					// No history was shown, so none is reloaded; the refill itself is never retried.
					expect(authFetchMock).toHaveBeenCalledTimes(1);
					act(() => result.current.openEditStockModal(bottleMed, coverage));
					expect(result.current.showEditStockModal).toBe(true);
				}
			);

			it("releases the lock when the silent reload fails", async () => {
				const reload = deferred<MedicationLoadResult>();
				const { result, request, pending } = startRefill(vi.fn(() => reload.promise));

				await act(async () => {
					request.resolve({ ok: false, status: 503 });
					await Promise.resolve();
				});
				expect(result.current.refillSaving).toBe(true);

				await act(async () => {
					reload.reject(new Error("reload failed"));
					await pending().catch(() => {});
				});

				expect(result.current.refillError).toBe("refill.errors.unknown");
				expect(result.current.refillSaving).toBe(false);
				act(() => result.current.openEditStockModal(bottleMed, coverage));
				expect(result.current.showEditStockModal).toBe(true);
			});
		});

		describe("unmount", () => {
			it.each<[string, (request: ReturnType<typeof deferFetch>) => void, string | null]>([
				["a 400 response", (request) => request.resolve({ ok: false, status: 400 }), null],
				["a 500 response", (request) => request.resolve({ ok: false, status: 500 }), "silent"],
				["a network failure", (request) => request.reject(new Error("offline")), "silent"],
			])("reports nothing and updates nothing when a pending refill settles with %s", async (_name, settle, reload) => {
				const { result, unmount, request, loadMeds, pending } = startRefill();
				act(() => result.current.closeRefillModal());

				unmount();
				await act(async () => {
					settle(request);
					await pending();
				});

				expect(feedbackMock.showFeedback).not.toHaveBeenCalled();
				expect(result.current.refillError).toBeNull();
				if (reload === null) {
					expect(loadMeds).not.toHaveBeenCalled();
				} else {
					expect(loadMeds).toHaveBeenCalledWith({ silent: true });
				}
			});

			it("reloads the stock without touching the history when a pending refill succeeds", async () => {
				const { result, unmount, request, loadMeds, pending } = startRefill();
				act(() => result.current.closeRefillModal());

				unmount();
				await act(async () => {
					request.resolve({ ok: true, status: 200 });
					await pending();
				});

				expect(loadMeds).toHaveBeenCalledTimes(1);
				expect(authFetchMock).toHaveBeenCalledTimes(1);
				expect(feedbackMock.showFeedback).not.toHaveBeenCalled();
			});
		});

		describe("identity switch", () => {
			it("releases the lock so the new identity is not blocked", async () => {
				const { result } = startRefill();

				act(() => result.current.clearRefillState());
				expect(result.current.refillSaving).toBe(false);

				const second = deferFetch();
				act(() => result.current.openRefillModal());
				expect(result.current.showRefillModal).toBe(true);
				act(() => {
					void result.current.submitRefill(2, reloadDone());
				});

				expect(postCalls()).toBe(2);
				expect(result.current.refillSaving).toBe(true);
				await act(async () => {
					second.resolve({ ok: false, status: 400 });
				});
			});

			it("does not let an old request's cleanup or result touch a newer submission", async () => {
				const { result, request: old, loadMeds: oldLoadMeds, pending: oldPending } = startRefill();
				act(() => result.current.clearRefillState());
				const next = deferFetch();
				act(() => result.current.openRefillModal());
				let nextPending: Promise<void> = Promise.resolve();
				act(() => {
					nextPending = result.current.submitRefill(2, reloadDone());
				});

				await act(async () => {
					old.resolve({ ok: false, status: 500 });
					await oldPending();
				});

				expect(oldLoadMeds).toHaveBeenCalledWith({ silent: true });
				// The previous identity's outcome must not surface for the new identity.
				expect(feedbackMock.showFeedback).not.toHaveBeenCalled();
				expect(result.current.refillSaving).toBe(true);
				expect(result.current.refillError).toBeNull();
				expect(postCalls()).toBe(2);

				await act(async () => {
					next.resolve({ ok: false, status: 409 });
					await nextPending;
				});
				expect(result.current.refillSaving).toBe(false);
				expect(result.current.refillError).toBe("refill.errors.conflict");
			});

			it("leaves the cleared state alone when an old refill succeeds", async () => {
				const { result, request, loadMeds, pending } = startRefill();
				act(() => result.current.clearRefillState());

				await act(async () => {
					request.resolve({ ok: true, status: 200 });
					await pending();
				});

				expect(loadMeds).toHaveBeenCalledTimes(1);
				expect(result.current.refillHistory).toEqual([]);
				expect(result.current.refillSaving).toBe(false);
				expect(authFetchMock).toHaveBeenCalledTimes(1);
				expect(window.history.back).not.toHaveBeenCalled();
			});
		});
	});

	describe("dismissed stock correction", () => {
		function deferPatch() {
			const request = deferred<{ ok: boolean }>();
			(global.fetch as ReturnType<typeof vi.fn>).mockReturnValueOnce(request.promise);
			return request;
		}

		function submitThenDismiss() {
			const request = deferPatch();
			const loadMeds = reloadDone();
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

		function startCorrection(loadMeds: LoadMedications) {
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
			const reload = deferred<MedicationLoadResult>();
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
				reload.resolve("applied");
				await pending();
			});

			expect(result.current.editStockSaving).toBe(false);
			expect(patchCalls()).toBe(1);

			act(() => result.current.openEditStockModal(bottleMed, coverageFor(5)));
			expect(result.current.showEditStockModal).toBe(true);
			expect(result.current.editStockPartialBlisterPills).toBe(5);
		});

		it("does not send a second correction while one is in flight", async () => {
			const { result, patch, pending } = startCorrection(reloadDone());

			await act(async () => {
				await result.current.submitStockCorrection(5, bottleMed, reloadDone());
			});

			expect(authFetchMock.mock.calls.filter(([, init]) => init?.method === "PATCH")).toHaveLength(1);

			await act(async () => {
				patch.resolve({ ok: true });
				await pending();
			});
		});

		it("releases the lock when the request fails", async () => {
			const { result, patch, pending } = startCorrection(reloadDone());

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
			const loadMeds = reloadDone();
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

		describe("identity switch", () => {
			it("releases the lock so the new identity is not blocked", () => {
				const { result } = startCorrection(reloadDone());

				act(() => result.current.clearRefillState());
				expect(result.current.editStockSaving).toBe(false);

				act(() => result.current.openEditStockModal(bottleMed, coverageFor(10)));
				expect(result.current.showEditStockModal).toBe(true);
			});

			it("does not let an old request's cleanup or result touch a newer correction", async () => {
				const oldLoadMeds = reloadDone();
				const { result, patch: oldPatch, pending: oldPending } = startCorrection(oldLoadMeds);
				act(() => result.current.clearRefillState());
				const nextPatch = deferred<{ ok: boolean }>();
				(global.fetch as ReturnType<typeof vi.fn>).mockReturnValueOnce(nextPatch.promise);
				act(() => result.current.openEditStockModal(bottleMed, coverageFor(10)));
				let nextPending: Promise<void> = Promise.resolve();
				act(() => {
					nextPending = result.current.submitStockCorrection(5, bottleMed, reloadDone());
				});

				await act(async () => {
					oldPatch.resolve({ ok: true });
					await oldPending();
				});

				expect(oldLoadMeds).toHaveBeenCalledTimes(1);
				expect(result.current.editStockSaving).toBe(true);
				expect(result.current.showEditStockModal).toBe(true);

				await act(async () => {
					nextPatch.resolve({ ok: true });
					await nextPending;
				});
				expect(result.current.editStockSaving).toBe(false);
				expect(result.current.showEditStockModal).toBe(false);
			});
		});
	});

	describe("shared stock mutation lock", () => {
		type FakeResponse = { ok: boolean; status?: number };
		const med = createRefillMedication();
		const callsWith = (method: string) => authFetchMock.mock.calls.filter(([, init]) => init?.method === method);

		function deferFetch() {
			const request = deferred<FakeResponse>();
			(global.fetch as ReturnType<typeof vi.fn>).mockReturnValueOnce(request.promise);
			return request;
		}

		function startRefill(medId = 1) {
			const request = deferFetch();
			const hook = renderHook(() => useRefill());
			act(() => hook.result.current.openRefillModal());
			let pending: Promise<void> = Promise.resolve();
			act(() => {
				pending = hook.result.current.submitRefill(medId, reloadDone());
			});
			return { ...hook, request, pending: () => pending };
		}

		function startCorrection() {
			const request = deferFetch();
			const hook = renderHook(() => useRefill());
			act(() => hook.result.current.openEditStockModal(med, { all: [] }));
			let pending: Promise<void> = Promise.resolve();
			act(() => {
				pending = hook.result.current.submitStockCorrection(med.id, med, reloadDone());
			});
			return { ...hook, request, pending: () => pending };
		}

		it("blocks a correction while a dismissed refill is pending and allows it once the refill settled", async () => {
			const { result, request, pending } = startRefill();
			act(() => result.current.closeRefillModal());
			vi.mocked(window.history.pushState).mockClear();

			act(() => result.current.openEditStockModal(med, { all: [] }));
			expect(result.current.showEditStockModal).toBe(false);
			await act(async () => {
				await result.current.submitStockCorrection(med.id, med, reloadDone());
			});
			expect(callsWith("PATCH")).toHaveLength(0);
			expect(result.current.editStockSaving).toBe(false);
			expect(window.history.pushState).not.toHaveBeenCalled();

			await act(async () => {
				request.resolve({ ok: true, status: 200 });
				await pending();
			});

			act(() => result.current.openEditStockModal(med, { all: [] }));
			expect(result.current.showEditStockModal).toBe(true);
			deferFetch();
			act(() => {
				void result.current.submitStockCorrection(med.id, med, reloadDone());
			});
			expect(callsWith("PATCH")).toHaveLength(1);
		});

		it("blocks a refill for any medication while a dismissed correction is pending", async () => {
			const { result, request, pending } = startCorrection();
			act(() => result.current.closeEditStockModal());
			vi.mocked(window.history.pushState).mockClear();

			act(() => result.current.openRefillModal());
			expect(result.current.showRefillModal).toBe(false);
			await act(async () => {
				await result.current.submitRefill(2, reloadDone());
			});
			expect(callsWith("POST")).toHaveLength(0);
			expect(result.current.refillSaving).toBe(false);
			expect(window.history.pushState).not.toHaveBeenCalled();

			await act(async () => {
				request.resolve({ ok: true });
				await pending();
			});

			act(() => result.current.openRefillModal());
			expect(result.current.showRefillModal).toBe(true);
			deferFetch();
			act(() => {
				void result.current.submitRefill(2, reloadDone());
			});
			expect(callsWith("POST")).toHaveLength(1);
		});

		it.each<[string, (request: ReturnType<typeof deferFetch>) => void]>([
			["a server rejection", (request) => request.resolve({ ok: false, status: 400 })],
			["a network failure", (request) => request.reject(new Error("offline"))],
		])("releases the lock for a correction when a refill fails with %s", async (_name, settle) => {
			const { result, request, pending } = startRefill();
			await act(async () => {
				settle(request);
				await pending();
			});

			act(() => result.current.closeRefillModal());
			act(() => result.current.openEditStockModal(med, { all: [] }));
			expect(result.current.showEditStockModal).toBe(true);
		});

		it.each<[string, (request: ReturnType<typeof deferFetch>) => void]>([
			["a server rejection", (request) => request.resolve({ ok: false })],
			["a network failure", (request) => request.reject(new Error("offline"))],
		])("releases the lock for a refill when a correction fails with %s", async (_name, settle) => {
			const { result, request, pending } = startCorrection();
			await act(async () => {
				settle(request);
				await pending();
			});

			act(() => result.current.closeEditStockModal());
			act(() => result.current.openRefillModal());
			expect(result.current.showRefillModal).toBe(true);
		});

		it("releases the lock for the other mutation when the identity switches", async () => {
			const { result, request, pending } = startRefill();
			act(() => result.current.clearRefillState());

			act(() => result.current.openEditStockModal(med, { all: [] }));
			expect(result.current.showEditStockModal).toBe(true);
			deferFetch();
			act(() => {
				void result.current.submitStockCorrection(med.id, med, reloadDone());
			});
			expect(callsWith("PATCH")).toHaveLength(1);

			await act(async () => {
				request.resolve({ ok: true, status: 200 });
				await pending();
			});
		});

		it("does not let a request of the previous identity release a newer lock of the other mutation", async () => {
			const { result, request: oldRefill, pending: oldPending } = startRefill();
			act(() => result.current.clearRefillState());
			const correction = deferFetch();
			act(() => result.current.openEditStockModal(med, { all: [] }));
			let correctionPending: Promise<void> = Promise.resolve();
			act(() => {
				correctionPending = result.current.submitStockCorrection(med.id, med, reloadDone());
			});

			await act(async () => {
				oldRefill.resolve({ ok: false, status: 400 });
				await oldPending();
			});

			expect(result.current.editStockSaving).toBe(true);
			act(() => result.current.closeEditStockModal());
			act(() => result.current.openRefillModal());
			expect(result.current.showRefillModal).toBe(false);
			await act(async () => {
				await result.current.submitRefill(1, reloadDone());
			});
			expect(callsWith("POST")).toHaveLength(1);

			await act(async () => {
				correction.resolve({ ok: true });
				await correctionPending;
			});
			act(() => result.current.openRefillModal());
			expect(result.current.showRefillModal).toBe(true);
		});
	});

	describe("stale stock after a failed medication reload", () => {
		const staleMed = createRefillMedication({ id: 5, packageType: "bottle", totalPills: 120, looseTablets: 100 });
		const freshMed = { ...staleMed, looseTablets: 40 };
		const coverage = { all: [] as Coverage[] };
		const json = (body: unknown, status = 200) => ({ ok: status < 400, status, json: () => Promise.resolve(body) });

		// Routes the requests of both hooks; `stockMutationStatus` answers the PATCH and the POST.
		function mockServer(options: { stockMutationStatus: number; medications: () => unknown }) {
			(global.fetch as ReturnType<typeof vi.fn>).mockImplementation((url: string, init?: RequestInit) => {
				if (url.startsWith("/api/medications?")) return Promise.resolve(options.medications());
				if (url.endsWith("/refills")) return Promise.resolve(json([]));
				if (init?.method === "PATCH" || init?.method === "POST") {
					return Promise.resolve(json({}, options.stockMutationStatus));
				}
				return Promise.resolve(json({}));
			});
		}

		async function renderLoaded() {
			let medications: () => unknown = () => json([staleMed]);
			mockServer({ stockMutationStatus: 200, medications: () => medications() });
			const hook = renderHook(() => {
				const meds = useMedications();
				const refill = useRefill({ refreshFailed: meds.refreshFailed });
				return { meds, refill };
			});
			await act(async () => {
				await hook.result.current.meds.loadMeds();
			});
			expect(hook.result.current.meds.meds).toEqual([staleMed]);
			return {
				...hook,
				setServer: (stockMutationStatus: number, nextMedications: () => unknown) => {
					medications = nextMedications;
					mockServer({ stockMutationStatus, medications: () => medications() });
				},
			};
		}

		function expectDialogsBlocked(result: { current: { refill: ReturnType<typeof useRefill> } }) {
			act(() => result.current.refill.openEditStockModal(staleMed, coverage));
			expect(result.current.refill.showEditStockModal).toBe(false);
			act(() => result.current.refill.openRefillModal());
			expect(result.current.refill.showRefillModal).toBe(false);
		}

		it("blocks both dialogs after a successful correction whose reload failed, until a retry applies the stock", async () => {
			const { result, setServer } = await renderLoaded();
			act(() => result.current.refill.openEditStockModal(staleMed, coverage));
			expect(result.current.refill.showEditStockModal).toBe(true);
			setServer(200, () => json({}, 503));

			await act(async () => {
				await result.current.refill.submitStockCorrection(5, staleMed, result.current.meds.loadMeds);
			});

			expect(result.current.refill.showEditStockModal).toBe(false);
			expect(result.current.refill.editStockSaving).toBe(false);
			expect(result.current.meds.refreshFailed).toBe(true);
			expect(result.current.meds.meds).toEqual([staleMed]);
			expectDialogsBlocked(result);

			setServer(200, () => json([freshMed]));
			await act(async () => {
				await result.current.meds.loadMeds({ silent: true });
			});
			expect(result.current.meds.refreshFailed).toBe(false);
			act(() => result.current.refill.openEditStockModal(result.current.meds.meds[0], coverage));
			expect(result.current.refill.showEditStockModal).toBe(true);
			expect(result.current.meds.meds).toEqual([freshMed]);
		});

		it("opens the dialogs with the fresh stock when the reload after a correction succeeds", async () => {
			const { result, setServer } = await renderLoaded();
			act(() => result.current.refill.openEditStockModal(staleMed, coverage));
			setServer(200, () => json([freshMed]));

			await act(async () => {
				await result.current.refill.submitStockCorrection(5, staleMed, result.current.meds.loadMeds);
			});

			expect(result.current.meds.refreshFailed).toBe(false);
			expect(result.current.meds.meds).toEqual([freshMed]);
			act(() => result.current.refill.openEditStockModal(result.current.meds.meds[0], coverage));
			expect(result.current.refill.showEditStockModal).toBe(true);
			act(() => result.current.refill.closeEditStockModal());
			act(() => result.current.refill.openRefillModal());
			expect(result.current.refill.showRefillModal).toBe(true);
		});

		it("blocks both dialogs after a successful refill whose reload failed", async () => {
			const { result, setServer } = await renderLoaded();
			act(() => result.current.refill.openRefillModal());
			setServer(200, () => json({}, 500));

			await act(async () => {
				await result.current.refill.submitRefill(5, result.current.meds.loadMeds);
			});

			expect(result.current.refill.showRefillModal).toBe(false);
			expect(result.current.refill.refillSaving).toBe(false);
			expect(result.current.meds.refreshFailed).toBe(true);
			expectDialogsBlocked(result);
		});

		it("keeps the unknown-outcome message and blocks the dialogs when the silent reload fails as well", async () => {
			const { result, setServer } = await renderLoaded();
			act(() => result.current.refill.openRefillModal());
			setServer(502, () => json({}, 503));

			await act(async () => {
				await result.current.refill.submitRefill(5, result.current.meds.loadMeds);
			});

			expect(result.current.refill.refillError).toBe("refill.errors.unknown");
			expect(result.current.meds.refreshFailed).toBe(true);
			act(() => result.current.refill.closeRefillModal());
			expectDialogsBlocked(result);
		});

		const requestsWithMethod = (method: string) =>
			(global.fetch as ReturnType<typeof vi.fn>).mock.calls.filter(([, init]) => init?.method === method);

		it("does not send a second refill from the still-open dialog while the recovery reload has failed", async () => {
			const { result, setServer } = await renderLoaded();
			act(() => result.current.refill.openRefillModal());
			setServer(502, () => json({}, 503));
			await act(async () => {
				await result.current.refill.submitRefill(5, result.current.meds.loadMeds);
			});
			expect(requestsWithMethod("POST")).toHaveLength(1);
			expect(result.current.refill.showRefillModal).toBe(true);
			expect(result.current.refill.refillSaving).toBe(false);
			expect(result.current.meds.refreshFailed).toBe(true);

			await act(async () => {
				await result.current.refill.submitRefill(5, result.current.meds.loadMeds);
			});

			expect(requestsWithMethod("POST")).toHaveLength(1);
			expect(result.current.refill.showRefillModal).toBe(true);
		});

		it("does not send a stock correction from an already-open dialog while the list is outdated", async () => {
			const { result, setServer } = await renderLoaded();
			act(() => result.current.refill.openEditStockModal(staleMed, coverage));
			setServer(200, () => json({}, 503));
			await act(async () => {
				await result.current.meds.loadMeds({ silent: true });
			});
			expect(result.current.meds.refreshFailed).toBe(true);

			await act(async () => {
				await result.current.refill.submitStockCorrection(5, staleMed, result.current.meds.loadMeds);
			});

			expect(requestsWithMethod("PATCH")).toHaveLength(0);
			expect(result.current.refill.showEditStockModal).toBe(true);

			setServer(200, () => json([freshMed]));
			await act(async () => {
				await result.current.meds.loadMeds({ silent: true });
			});
			await act(async () => {
				await result.current.refill.submitStockCorrection(5, staleMed, result.current.meds.loadMeds);
			});
			expect(requestsWithMethod("PATCH")).toHaveLength(1);
		});

		it("closes an open correction dialog when the recovery applies fresh stock, and the reopened dialog shows it", async () => {
			const { result, setServer } = await renderLoaded();
			act(() => result.current.refill.openEditStockModal(staleMed, coverage));
			const staleStock = result.current.refill.editStockPartialBlisterPills;
			setServer(200, () => json({}, 503));
			await act(async () => {
				await result.current.meds.loadMeds({ silent: true });
			});
			expect(result.current.meds.refreshFailed).toBe(true);
			expect(result.current.refill.showEditStockModal).toBe(true);

			setServer(200, () => json([freshMed]));
			await act(async () => {
				await result.current.meds.loadMeds({ silent: true });
			});
			expect(result.current.meds.refreshFailed).toBe(false);
			expect(result.current.refill.showEditStockModal).toBe(false);

			act(() => result.current.refill.openEditStockModal(result.current.meds.meds[0], coverage));
			expect(result.current.refill.showEditStockModal).toBe(true);
			expect(result.current.refill.editStockPartialBlisterPills).not.toBe(staleStock);
		});

		it("closes an open refill dialog when the recovery applies fresh stock", async () => {
			const { result, setServer } = await renderLoaded();
			act(() => result.current.refill.openRefillModal());
			setServer(200, () => json({}, 503));
			await act(async () => {
				await result.current.meds.loadMeds({ silent: true });
			});
			expect(result.current.refill.showRefillModal).toBe(true);

			setServer(200, () => json([freshMed]));
			await act(async () => {
				await result.current.meds.loadMeds({ silent: true });
			});

			expect(result.current.refill.showRefillModal).toBe(false);
			act(() => result.current.refill.openRefillModal());
			expect(result.current.refill.showRefillModal).toBe(true);
		});

		it("moves the unknown-outcome warning to the global feedback once when the recovery closes the refill dialog", async () => {
			const { result, setServer } = await renderLoaded();
			act(() => result.current.refill.openRefillModal());
			setServer(502, () => json({}, 503));
			await act(async () => {
				await result.current.refill.submitRefill(5, result.current.meds.loadMeds);
			});
			expect(result.current.refill.refillError).toBe("refill.errors.unknown");
			expect(result.current.meds.refreshFailed).toBe(true);
			expect(feedbackMock.showFeedback).not.toHaveBeenCalled();

			setServer(200, () => json([freshMed]));
			await act(async () => {
				await result.current.meds.loadMeds({ silent: true });
			});

			expect(result.current.refill.showRefillModal).toBe(false);
			expect(feedbackMock.showFeedback).toHaveBeenCalledTimes(1);
			expect(feedbackMock.showFeedback).toHaveBeenCalledWith({ message: "refill.errors.unknown", tone: "error" });
		});

		it("shows the refill error and its forwarded feedback in the current language after a language switch", async () => {
			i18nMock.prefix = "";
			try {
				const { result, setServer, rerender } = await renderLoaded();
				act(() => result.current.refill.openRefillModal());
				setServer(502, () => json({}, 503));
				await act(async () => {
					await result.current.refill.submitRefill(5, result.current.meds.loadMeds);
				});
				expect(result.current.refill.refillError).toBe("refill.errors.unknown");

				// A settings load changes the language before the recovery.
				i18nMock.prefix = "de:";
				rerender();
				expect(result.current.refill.refillError).toBe("de:refill.errors.unknown");

				setServer(200, () => json([freshMed]));
				await act(async () => {
					await result.current.meds.loadMeds({ silent: true });
				});

				expect(result.current.refill.showRefillModal).toBe(false);
				expect(feedbackMock.showFeedback).toHaveBeenCalledTimes(1);
				expect(feedbackMock.showFeedback).toHaveBeenCalledWith({ message: "de:refill.errors.unknown", tone: "error" });
			} finally {
				i18nMock.prefix = "";
			}
		});

		it("still forwards the unknown-outcome warning once when the form was edited before the recovery", async () => {
			const { result, setServer } = await renderLoaded();
			act(() => result.current.refill.openRefillModal());
			setServer(502, () => json({}, 503));
			await act(async () => {
				await result.current.refill.submitRefill(5, result.current.meds.loadMeds);
			});
			expect(result.current.meds.refreshFailed).toBe(true);

			act(() => result.current.refill.setRefillPacks(3));
			act(() => result.current.refill.setRefillLoose(2));
			act(() => result.current.refill.setUsePrescriptionRefill(true));
			expect(result.current.refill.refillError).toBe("refill.errors.unknown");
			// Submitting stays blocked by the failed reload.
			await act(async () => {
				await result.current.refill.submitRefill(5, result.current.meds.loadMeds);
			});
			expect(requestsWithMethod("POST")).toHaveLength(1);

			setServer(200, () => json([freshMed]));
			await act(async () => {
				await result.current.meds.loadMeds({ silent: true });
			});

			expect(result.current.refill.showRefillModal).toBe(false);
			expect(feedbackMock.showFeedback).toHaveBeenCalledTimes(1);
			expect(feedbackMock.showFeedback).toHaveBeenCalledWith({ message: "refill.errors.unknown", tone: "error" });
		});

		it("sends no feedback when the recovery closes a refill dialog that holds a different or no error", async () => {
			const { result, setServer } = await renderLoaded();
			act(() => result.current.refill.openRefillModal());
			setServer(400, () => json({}, 503));
			await act(async () => {
				await result.current.refill.submitRefill(5, result.current.meds.loadMeds);
			});
			expect(result.current.refill.refillError).toBe("refill.errors.failed");
			await act(async () => {
				await result.current.meds.loadMeds({ silent: true });
			});
			expect(result.current.meds.refreshFailed).toBe(true);

			setServer(200, () => json([freshMed]));
			await act(async () => {
				await result.current.meds.loadMeds({ silent: true });
			});

			expect(result.current.refill.showRefillModal).toBe(false);
			expect(feedbackMock.showFeedback).not.toHaveBeenCalled();
		});

		it("leaves open dialogs alone when no reload failed before", async () => {
			const { result, setServer } = await renderLoaded();
			act(() => result.current.refill.openEditStockModal(staleMed, coverage));
			setServer(200, () => json([freshMed]));
			await act(async () => {
				await result.current.meds.loadMeds({ silent: true });
			});

			expect(result.current.refill.showEditStockModal).toBe(true);
		});

		it("does not block the dialogs when the refill is rejected without a reload", async () => {
			const { result, setServer } = await renderLoaded();
			setServer(409, () => json([staleMed]));
			act(() => result.current.refill.openRefillModal());

			await act(async () => {
				await result.current.refill.submitRefill(5, result.current.meds.loadMeds);
			});

			expect(result.current.meds.refreshFailed).toBe(false);
			expect(result.current.refill.showRefillModal).toBe(true);
		});
	});

	describe("failure logging", () => {
		const mockFetch = () => global.fetch as ReturnType<typeof vi.fn>;
		const bottle = createRefillMedication({ id: 7 });

		async function refillOnce(settle: () => void) {
			settle();
			const { result } = renderHook(() => useRefill());
			act(() => result.current.openRefillModal());
			await act(async () => {
				await result.current.submitRefill(7, reloadDone());
			});
		}

		async function correctOnce(settle: () => void, loadMeds: LoadMedications = reloadDone()) {
			settle();
			const { result } = renderHook(() => useRefill());
			act(() => result.current.openEditStockModal(bottle, { all: [] }));
			await act(async () => {
				await result.current.submitStockCorrection(7, bottle, loadMeds);
			});
		}

		it("logs a rejected refill request with the medication and the error message only", async () => {
			await refillOnce(() => mockFetch().mockRejectedValueOnce(new Error("offline")));

			expect(loggerMock.warn).toHaveBeenCalledTimes(1);
			expect(loggerMock.warn).toHaveBeenCalledWith("[useRefill] refill request failed", {
				medicationId: 7,
				error: "offline",
			});
		});

		it("logs a 5xx refill response as an unknown outcome with the status", async () => {
			await refillOnce(() => mockFetch().mockResolvedValueOnce({ ok: false, status: 503 }));

			expect(loggerMock.warn).toHaveBeenCalledTimes(1);
			expect(loggerMock.warn).toHaveBeenCalledWith("[useRefill] refill request ended with an unknown outcome", {
				medicationId: 7,
				status: 503,
			});
		});

		it("logs a definitely rejected refill with the status", async () => {
			await refillOnce(() => mockFetch().mockResolvedValueOnce({ ok: false, status: 409 }));

			expect(loggerMock.warn).toHaveBeenCalledTimes(1);
			expect(loggerMock.warn).toHaveBeenCalledWith("[useRefill] refill request rejected", {
				medicationId: 7,
				status: 409,
			});
		});

		it("does not log a successful refill", async () => {
			await refillOnce(() => mockFetch().mockResolvedValueOnce({ ok: true, status: 200 }));

			expect(loggerMock.warn).not.toHaveBeenCalled();
		});

		it("logs a rejected stock correction request", async () => {
			await correctOnce(() => mockFetch().mockRejectedValueOnce(new Error("offline")));

			expect(loggerMock.warn).toHaveBeenCalledTimes(1);
			expect(loggerMock.warn).toHaveBeenCalledWith("[useRefill] stock correction request failed", {
				medicationId: 7,
				error: "offline",
			});
		});

		it("logs a stock correction that the server did not accept with the status", async () => {
			await correctOnce(() => mockFetch().mockResolvedValueOnce({ ok: false, status: 404 }));

			expect(loggerMock.warn).toHaveBeenCalledTimes(1);
			expect(loggerMock.warn).toHaveBeenCalledWith("[useRefill] stock correction request rejected", {
				medicationId: 7,
				status: 404,
			});
		});

		it("logs a failed reload after a stored stock correction separately", async () => {
			await correctOnce(
				() => mockFetch().mockResolvedValueOnce({ ok: true }),
				() => Promise.reject(new Error("reload down"))
			);

			expect(loggerMock.warn).toHaveBeenCalledTimes(1);
			expect(loggerMock.warn).toHaveBeenCalledWith("[useRefill] reload after stock correction failed", {
				medicationId: 7,
				error: "reload down",
			});
		});

		it("does not log a successful stock correction", async () => {
			await correctOnce(() => mockFetch().mockResolvedValueOnce({ ok: true }));

			expect(loggerMock.warn).not.toHaveBeenCalled();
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
