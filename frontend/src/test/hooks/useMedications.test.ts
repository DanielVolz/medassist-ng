import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useMedications } from "../../hooks/useMedications";
import type { Medication } from "../../types";

const loggerMock = vi.hoisted(() => ({
	warn: vi.fn(),
	error: vi.fn(),
	info: vi.fn(),
	debug: vi.fn(),
}));
const authFetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => fetch(input, init));

vi.mock("../../components/Auth", () => ({ useAuth: () => ({ authFetch: authFetchMock }) }));

vi.mock("../../utils/logger", () => ({ log: loggerMock }));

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
			expect(authFetchMock).toHaveBeenCalledWith("/api/medications?includeObsolete=true");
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

		expect(authFetchMock).toHaveBeenCalledWith("/api/medications?includeObsolete=true");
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
		let refresh: Promise<boolean> | undefined;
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

	it("handles non-array response", async () => {
		(global.fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
			ok: true,
			json: () => Promise.resolve({ not: "array" }),
		});

		const { result } = renderHook(() => useMedications());

		act(() => {
			result.current.loadMeds();
		});

		await waitFor(() => {
			expect(result.current.loading).toBe(false);
		});

		expect(result.current.meds).toEqual([]);
	});

	describe("overlapping loads", () => {
		type FakeResponse = { ok: boolean; json: () => Promise<unknown> };

		function deferLoad() {
			let resolve: (response: FakeResponse) => void = () => {};
			(global.fetch as ReturnType<typeof vi.fn>).mockReturnValueOnce(
				new Promise<FakeResponse>((res) => {
					resolve = res;
				})
			);
			return (meds: unknown[]) => resolve({ ok: true, json: () => Promise.resolve(meds) });
		}

		const olderMeds = [{ id: 1, name: "Older snapshot" }];
		const newerMeds = [{ id: 1, name: "Newer snapshot" }];

		it.each([
			["silent", { silent: true }],
			["visible", {}],
		])("keeps the newer stock when an older %s response arrives last", async (_name, options) => {
			const resolveOlder = deferLoad();
			const resolveNewer = deferLoad();
			const { result } = renderHook(() => useMedications());
			let older: Promise<boolean> = Promise.resolve(false);
			let newer: Promise<boolean> = Promise.resolve(false);
			act(() => {
				older = result.current.loadMeds(options);
				newer = result.current.loadMeds(options);
			});

			await act(async () => {
				resolveNewer(newerMeds);
				await newer;
			});
			expect(result.current.meds).toEqual(newerMeds);
			await act(async () => {
				resolveOlder(olderMeds);
				await older;
			});

			expect(result.current.meds).toEqual(newerMeds);
			expect(result.current.loading).toBe(false);
			await expect(newer).resolves.toBe(true);
			await expect(older).resolves.toBe(false);
		});

		it("does not end the loading flag when an older visible load is replaced by a pending one", async () => {
			const resolveOlder = deferLoad();
			const resolveNewer = deferLoad();
			const { result } = renderHook(() => useMedications());
			let older: Promise<boolean> = Promise.resolve(false);
			let newer: Promise<boolean> = Promise.resolve(false);
			act(() => {
				older = result.current.loadMeds();
				newer = result.current.loadMeds();
			});

			await act(async () => {
				resolveOlder(olderMeds);
				await older;
			});
			expect(result.current.loading).toBe(true);
			expect(result.current.meds).toEqual([]);

			await act(async () => {
				resolveNewer(newerMeds);
				await newer;
			});
			expect(result.current.loading).toBe(false);
			expect(result.current.meds).toEqual(newerMeds);
		});

		it("drops a response that arrives after the medications state was cleared", async () => {
			const resolveLoad = deferLoad();
			const { result } = renderHook(() => useMedications());
			let load: Promise<boolean> = Promise.resolve(false);
			act(() => {
				load = result.current.loadMeds();
			});
			act(() => result.current.clearMedicationsState());

			await act(async () => {
				resolveLoad(olderMeds);
				await load;
			});

			expect(result.current.meds).toEqual([]);
			await expect(load).resolves.toBe(false);
		});
	});

	describe("load result", () => {
		it.each([
			["a successful response", () => ({ ok: true, json: () => Promise.resolve([]) }), true],
			["an HTTP error", () => ({ ok: false, status: 500 }), false],
		])("resolves with whether %s was applied", async (_name, response, expected) => {
			(global.fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce(response());
			const { result } = renderHook(() => useMedications());
			let applied: boolean | undefined;

			await act(async () => {
				applied = await result.current.loadMeds({ silent: true });
			});

			expect(applied).toBe(expected);
		});

		it("resolves false when the request fails", async () => {
			(global.fetch as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error("offline"));
			const { result } = renderHook(() => useMedications());
			let applied: boolean | undefined;

			await act(async () => {
				applied = await result.current.loadMeds({ silent: true });
			});

			expect(applied).toBe(false);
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
		expect(authFetchMock).toHaveBeenCalledWith("/api/medications?includeObsolete=true");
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
