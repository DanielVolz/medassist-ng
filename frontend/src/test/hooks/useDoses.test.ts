import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useDoses } from "../../hooks/useDoses";

const feedbackMock = vi.hoisted(() => ({ showFeedback: vi.fn() }));
const loggerMock = vi.hoisted(() => ({
	debug: vi.fn(),
	error: vi.fn(),
	info: vi.fn(),
	warn: vi.fn(),
}));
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

vi.mock("../../utils/logger", () => ({
	log: loggerMock,
}));

function mockMarkDoseTakenFailure() {
	(global.fetch as ReturnType<typeof vi.fn>)
		.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ doses: [] }) })
		.mockRejectedValueOnce(new Error("Network error"))
		.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ doses: [] }) });
}

async function renderAndMarkDoseTaken(doseId: string) {
	const { result } = renderHook(() => useDoses());

	await waitFor(() => {
		expect(result.current.takenDoses.size).toBe(0);
	});

	await act(async () => {
		await result.current.markDoseTaken(doseId);
	});

	return result;
}

describe("useDoses", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		authFetchMock.mockImplementation((input: RequestInfo | URL, init?: RequestInit) => fetch(input, init));
		(global.fetch as ReturnType<typeof vi.fn>).mockResolvedValue({
			ok: true,
			json: () => Promise.resolve({ doses: [] }),
		});
	});

	afterEach(() => {
		vi.clearAllMocks();
	});

	it("loads taken doses through authFetch", async () => {
		(global.fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
			ok: true,
			json: () => Promise.resolve({ doses: [] }),
		});

		renderHook(() => useDoses());

		await waitFor(() => {
			expect(authFetchMock).toHaveBeenCalledWith("/api/doses/taken");
		});
	});

	it("initializes with empty state", () => {
		const { result } = renderHook(() => useDoses());

		expect(result.current.takenDoses.size).toBe(0);
		expect(result.current.dismissedDoses.size).toBe(0);
	});

	it("loads taken doses from API on mount", async () => {
		const mockDoses = {
			doses: [
				{ doseId: "dose-1", dismissed: false },
				{ doseId: "dose-2", dismissed: true },
			],
		};

		(global.fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
			ok: true,
			json: () => Promise.resolve(mockDoses),
		});

		const { result } = renderHook(() => useDoses());

		await waitFor(() => {
			expect(result.current.takenDoses.has("dose-1")).toBe(true);
			expect(result.current.dismissedDoses.has("dose-2")).toBe(true);
		});
	});

	it("getDoseId returns correct ID format", () => {
		const { result } = renderHook(() => useDoses());

		expect(result.current.getDoseId("dose-1", null)).toBe("dose-1");
		expect(result.current.getDoseId("dose-1", "John")).toBe("dose-1-John");
	});

	it("countTakenDoses calculates correctly", async () => {
		const mockDoses = {
			doses: [{ doseId: "dose-1", dismissed: false }],
		};

		(global.fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
			ok: true,
			json: () => Promise.resolve(mockDoses),
		});

		const { result } = renderHook(() => useDoses());

		await waitFor(() => {
			expect(result.current.takenDoses.has("dose-1")).toBe(true);
		});

		const doses = [
			{ id: "dose-1", takenBy: [] },
			{ id: "dose-2", takenBy: [] },
		];

		const count = result.current.countTakenDoses(doses);
		expect(count.total).toBe(2);
		expect(count.taken).toBe(1);
	});

	it("countTakenDoses handles multiple people", async () => {
		const mockDoses = {
			doses: [
				{ doseId: "dose-1-Alice", dismissed: false },
				{ doseId: "dose-1-Bob", dismissed: false },
			],
		};

		(global.fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
			ok: true,
			json: () => Promise.resolve(mockDoses),
		});

		const { result } = renderHook(() => useDoses());

		await waitFor(() => {
			expect(result.current.takenDoses.size).toBe(2);
		});

		const doses = [{ id: "dose-1", takenBy: ["Alice", "Bob", "Charlie"] }];
		const count = result.current.countTakenDoses(doses);
		expect(count.total).toBe(3);
		expect(count.taken).toBe(2);
	});

	it("marks dose as taken optimistically", async () => {
		// First call for initial load, second for marking dose, third for re-sync
		(global.fetch as ReturnType<typeof vi.fn>)
			.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ doses: [] }) })
			.mockResolvedValueOnce({ ok: true })
			.mockResolvedValueOnce({
				ok: true,
				json: () => Promise.resolve({ doses: [{ doseId: "new-dose", takenAt: Date.now(), dismissed: false }] }),
			});

		const { result } = renderHook(() => useDoses());

		// Wait for initial load to complete
		await waitFor(() => {
			expect(result.current.takenDoses.size).toBe(0);
		});

		await act(async () => {
			await result.current.markDoseTaken("new-dose");
		});

		await waitFor(() => {
			expect(result.current.takenDoses.has("new-dose")).toBe(true);
		});
		expect(fetch).toHaveBeenCalledWith(
			"/api/doses/taken",
			expect.objectContaining({
				method: "POST",
				body: JSON.stringify({ doseId: "new-dose" }),
			})
		);
	});

	it("reverts optimistic update on error", async () => {
		mockMarkDoseTakenFailure();
		const result = await renderAndMarkDoseTaken("new-dose");

		// After error, the dose should be removed
		await waitFor(() => {
			expect(result.current.takenDoses.has("new-dose")).toBe(false);
		});
	});

	it("logs a warning when marking a dose as taken fails", async () => {
		mockMarkDoseTakenFailure();
		await renderAndMarkDoseTaken("new-dose");

		expect(loggerMock.warn).toHaveBeenCalledWith(
			"[useDoses] mark dose taken failed",
			expect.objectContaining({ error: "Network error" })
		);
	});

	it("undoes dose taken optimistically", async () => {
		const mockDoses = {
			doses: [{ doseId: "taken-dose", takenAt: Date.now(), dismissed: false }],
		};

		(global.fetch as ReturnType<typeof vi.fn>)
			.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve(mockDoses) })
			.mockResolvedValueOnce({ ok: true })
			.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ doses: [] }) });

		const { result } = renderHook(() => useDoses());

		await waitFor(() => {
			expect(result.current.takenDoses.has("taken-dose")).toBe(true);
		});

		await act(async () => {
			await result.current.undoDoseTaken("taken-dose");
		});

		await waitFor(() => {
			expect(result.current.takenDoses.has("taken-dose")).toBe(false);
		});
		expect(fetch).toHaveBeenCalledWith("/api/doses/taken/taken-dose", expect.objectContaining({ method: "DELETE" }));
	});

	it("reverts undo on error by re-adding the dose", async () => {
		const mockDoses = {
			doses: [{ doseId: "taken-dose", takenAt: 1710500000000, dismissed: false }],
		};

		// Initial load returns taken-dose, DELETE fails, re-sync returns taken-dose still there
		(global.fetch as ReturnType<typeof vi.fn>)
			.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve(mockDoses) })
			.mockRejectedValueOnce(new Error("Network error"))
			.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve(mockDoses) });

		const { result } = renderHook(() => useDoses());

		await waitFor(() => {
			expect(result.current.takenDoses.has("taken-dose")).toBe(true);
		});

		await act(async () => {
			await result.current.undoDoseTaken("taken-dose");
		});

		// After error, the dose should be re-added (reverted)
		await waitFor(() => {
			expect(result.current.takenDoses.has("taken-dose")).toBe(true);
		});
	});

	it("populates takenDoseTimestamps from API response", async () => {
		const takenAt = 1710500000000;
		const mockDoses = {
			doses: [{ doseId: "dose-1", takenAt, dismissed: false }],
		};

		(global.fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
			ok: true,
			json: () => Promise.resolve(mockDoses),
		});

		const { result } = renderHook(() => useDoses());

		await waitFor(() => {
			expect(result.current.takenDoseTimestamps.get("dose-1")).toBe(takenAt);
		});
	});

	it("markDoseTaken sets takenDoseTimestamp optimistically", async () => {
		const now = Date.now();
		vi.setSystemTime(now);

		// Initial load, POST success, re-sync
		(global.fetch as ReturnType<typeof vi.fn>)
			.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ doses: [] }) })
			.mockResolvedValueOnce({ ok: true })
			.mockResolvedValueOnce({
				ok: true,
				json: () => Promise.resolve({ doses: [{ doseId: "new-dose", takenAt: now, dismissed: false }] }),
			});

		const { result } = renderHook(() => useDoses());

		await waitFor(() => {
			expect(result.current.takenDoses.size).toBe(0);
		});

		await act(async () => {
			await result.current.markDoseTaken("new-dose");
		});

		await waitFor(() => {
			expect(result.current.takenDoseTimestamps.has("new-dose")).toBe(true);
			expect(result.current.takenDoseTimestamps.get("new-dose")).toBe(now);
		});

		vi.useRealTimers();
	});

	it("keeps state on fetch error during initial load", async () => {
		// Initial load fails
		(global.fetch as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error("Network error"));

		const { result } = renderHook(() => useDoses());

		// Should keep empty state, not crash
		await waitFor(() => {
			expect(result.current.takenDoses.size).toBe(0);
			expect(result.current.dismissedDoses.size).toBe(0);
		});
	});

	it("shows an out-of-stock alert and reverts the optimistic mark", async () => {
		(global.fetch as ReturnType<typeof vi.fn>)
			.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ doses: [] }) })
			.mockResolvedValueOnce({
				ok: false,
				json: () => Promise.resolve({ code: "OUT_OF_STOCK" }),
			})
			.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ doses: [] }) });

		const { result } = renderHook(() => useDoses());

		await waitFor(() => {
			expect(result.current.takenDoses.size).toBe(0);
		});

		await act(async () => {
			await result.current.markDoseTaken("blocked-dose");
		});

		await waitFor(() => {
			expect(result.current.takenDoses.has("blocked-dose")).toBe(false);
		});
		expect(feedbackMock.showFeedback).toHaveBeenCalledWith({
			message: "common.outOfStockTakeBlocked",
			tone: "error",
		});
	});

	it("shows a future-dose alert and reverts the optimistic take", async () => {
		(global.fetch as ReturnType<typeof vi.fn>)
			.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ doses: [] }) })
			.mockResolvedValueOnce({
				ok: false,
				status: 409,
				json: () => Promise.resolve({ code: "FUTURE_DOSE" }),
			})
			.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ doses: [] }) });

		const { result } = renderHook(() => useDoses());

		await waitFor(() => {
			expect(result.current.takenDoses.size).toBe(0);
		});

		await act(async () => {
			await result.current.markDoseTaken("future-dose");
		});

		await waitFor(() => {
			expect(result.current.takenDoses.has("future-dose")).toBe(false);
		});
		expect(feedbackMock.showFeedback).toHaveBeenCalledWith({
			message: "dose.actionBlocked.futureTake",
			tone: "error",
		});
	});

	it("shows a future-dose alert and reverts the optimistic skip", async () => {
		(global.fetch as ReturnType<typeof vi.fn>)
			.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ doses: [] }) })
			.mockResolvedValueOnce({
				ok: false,
				status: 409,
				json: () => Promise.resolve({ code: "FUTURE_DOSE" }),
			})
			.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ doses: [] }) });

		const { result } = renderHook(() => useDoses());

		await waitFor(() => {
			expect(result.current.dismissedDoses.size).toBe(0);
		});

		await act(async () => {
			await result.current.markDoseSkipped("future-dose");
		});

		await waitFor(() => {
			expect(result.current.dismissedDoses.has("future-dose")).toBe(false);
		});
		expect(feedbackMock.showFeedback).toHaveBeenCalledWith({
			message: "dose.actionBlocked.futureSkip",
			tone: "error",
		});
	});

	it("undoDoseTaken encodes special characters in dose ID", async () => {
		(global.fetch as ReturnType<typeof vi.fn>)
			.mockResolvedValueOnce({
				ok: true,
				json: () => Promise.resolve({ doses: [{ doseId: "dose 1/a", takenAt: Date.now(), dismissed: false }] }),
			})
			.mockResolvedValueOnce({ ok: true })
			.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ doses: [] }) });

		const { result } = renderHook(() => useDoses());

		await waitFor(() => {
			expect(result.current.takenDoses.has("dose 1/a")).toBe(true);
		});

		await act(async () => {
			await result.current.undoDoseTaken("dose 1/a");
		});

		expect(fetch).toHaveBeenCalledWith("/api/doses/taken/dose%201%2Fa", expect.objectContaining({ method: "DELETE" }));
	});

	it("treats doses recorded with a legacy local-midnight ID as taken and undoes them by their stored ID", async () => {
		const originalTimezone = process.env.TZ;
		process.env.TZ = "Europe/Berlin";
		try {
			const legacyDoseId = `7-0-${new Date(2026, 11, 19).getTime()}`;
			const canonicalDoseId = `7-0-${Date.UTC(2026, 11, 19)}`;
			(global.fetch as ReturnType<typeof vi.fn>)
				.mockResolvedValueOnce({
					ok: true,
					json: () => Promise.resolve({ doses: [{ doseId: legacyDoseId, takenAt: Date.now(), dismissed: false }] }),
				})
				.mockResolvedValueOnce({ ok: true })
				.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ doses: [] }) });

			const { result } = renderHook(() => useDoses());

			await waitFor(() => {
				expect(result.current.takenDoses.has(canonicalDoseId)).toBe(true);
			});

			await act(async () => {
				await result.current.undoDoseTaken(canonicalDoseId);
			});

			expect(fetch).toHaveBeenCalledWith(
				`/api/doses/taken/${encodeURIComponent(legacyDoseId)}`,
				expect.objectContaining({ method: "DELETE" })
			);
		} finally {
			if (originalTimezone === undefined) delete process.env.TZ;
			else process.env.TZ = originalTimezone;
		}
	});

	it("undoes the visible canonical row when a legacy duplicate exists for the same dose", async () => {
		const originalTimezone = process.env.TZ;
		process.env.TZ = "Europe/Berlin";
		try {
			const legacyDoseId = `7-0-${new Date(2026, 11, 19).getTime()}`;
			const canonicalDoseId = `7-0-${Date.UTC(2026, 11, 19)}`;
			(global.fetch as ReturnType<typeof vi.fn>)
				.mockResolvedValueOnce({
					ok: true,
					json: () =>
						Promise.resolve({
							doses: [
								{ doseId: legacyDoseId, takenAt: Date.now(), dismissed: false },
								{ doseId: canonicalDoseId, takenAt: Date.now(), dismissed: false },
							],
						}),
				})
				.mockResolvedValueOnce({ ok: true })
				.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ doses: [] }) });

			const { result } = renderHook(() => useDoses());

			await waitFor(() => {
				expect(result.current.takenDoses.has(canonicalDoseId)).toBe(true);
			});

			await act(async () => {
				await result.current.undoDoseTaken(canonicalDoseId);
			});

			expect(fetch).toHaveBeenCalledWith(
				`/api/doses/taken/${encodeURIComponent(canonicalDoseId)}`,
				expect.objectContaining({ method: "DELETE" })
			);
		} finally {
			if (originalTimezone === undefined) delete process.env.TZ;
			else process.env.TZ = originalTimezone;
		}
	});

	it.each([
		["a taken legacy row before a skipped canonical row", [false, true]],
		["a skipped legacy row before a taken canonical row", [true, false]],
	])("resolves %s of the same dose to the taken state only", async (_title, [legacySkipped, canonicalSkipped]) => {
		const originalTimezone = process.env.TZ;
		process.env.TZ = "Europe/Berlin";
		try {
			const legacyDoseId = `7-0-${new Date(2026, 11, 19).getTime()}`;
			const canonicalDoseId = `7-0-${Date.UTC(2026, 11, 19)}`;
			(global.fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
				ok: true,
				json: () =>
					Promise.resolve({
						doses: [
							{ doseId: legacyDoseId, takenAt: Date.now(), dismissed: legacySkipped },
							{ doseId: canonicalDoseId, takenAt: Date.now(), dismissed: canonicalSkipped },
						],
					}),
			});

			const { result } = renderHook(() => useDoses());

			await waitFor(() => {
				expect(result.current.takenDoses.has(canonicalDoseId)).toBe(true);
			});
			expect(result.current.dismissedDoses.has(canonicalDoseId)).toBe(false);
			expect(result.current.skippedDoses.has(canonicalDoseId)).toBe(false);
		} finally {
			if (originalTimezone === undefined) delete process.env.TZ;
			else process.env.TZ = originalTimezone;
		}
	});

	it.each([
		["a legacy automatic row before a canonical manual row", true],
		["a canonical manual row before a legacy automatic row", false],
	])("takes source and time of the canonical row when both forms are taken: %s", async (_title, legacyFirst) => {
		const originalTimezone = process.env.TZ;
		process.env.TZ = "Europe/Berlin";
		try {
			const legacyDoseId = `7-0-${new Date(2026, 11, 19).getTime()}`;
			const canonicalDoseId = `7-0-${Date.UTC(2026, 11, 19)}`;
			const legacyRow = { doseId: legacyDoseId, takenAt: 1_000, dismissed: false, takenSource: "automatic" };
			const canonicalRow = { doseId: canonicalDoseId, takenAt: 2_000, dismissed: false, takenSource: "manual" };
			(global.fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
				ok: true,
				json: () => Promise.resolve({ doses: legacyFirst ? [legacyRow, canonicalRow] : [canonicalRow, legacyRow] }),
			});

			const { result } = renderHook(() => useDoses());

			await waitFor(() => {
				expect(result.current.takenDoses.has(canonicalDoseId)).toBe(true);
			});
			expect(result.current.takenDoseSources.get(canonicalDoseId)).toBe("manual");
			expect(result.current.takenDoseTimestamps.get(canonicalDoseId)).toBe(2_000);
		} finally {
			if (originalTimezone === undefined) delete process.env.TZ;
			else process.env.TZ = originalTimezone;
		}
	});

	it("clears dose state when API returns 401", async () => {
		const mockDoses = {
			doses: [{ doseId: "dose-1", takenAt: Date.now(), dismissed: false }],
		};

		(global.fetch as ReturnType<typeof vi.fn>)
			.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve(mockDoses) })
			.mockResolvedValueOnce({ ok: false, status: 401, json: () => Promise.resolve({}) });

		const { result } = renderHook(() => useDoses());

		await waitFor(() => {
			expect(result.current.takenDoses.has("dose-1")).toBe(true);
		});

		await act(async () => {
			await result.current.loadTakenDoses();
		});

		await waitFor(() => {
			expect(result.current.takenDoses.size).toBe(0);
			expect(result.current.dismissedDoses.size).toBe(0);
			expect(result.current.takenDoseTimestamps.size).toBe(0);
		});
	});
});
