import { act, renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { useAppModals } from "../../context/useAppModals";
import { useRefill } from "../../hooks/useRefill";
import type { Medication } from "../../types";

vi.mock("../../components/Auth", () => ({
	useAuth: () => ({ authFetch: vi.fn() }),
}));

vi.mock("../../context/FeedbackContext", () => ({
	useFeedback: () => ({ showFeedback: vi.fn(), dismissFeedback: vi.fn(), clearFeedback: vi.fn() }),
}));

function createMedication(overrides: Partial<Medication> = {}): Medication {
	return {
		id: 1,
		name: "Test Med",
		packCount: 2,
		blistersPerPack: 1,
		pillsPerBlister: 20,
		looseTablets: 3,
		takenBy: [],
		packageType: "blister",
		blisters: [],
		updatedAt: "2024-01-15T10:00:00Z",
		...overrides,
	};
}

function renderModals(initialMeds: Medication[]) {
	return renderHook(
		({ meds }: { meds: Medication[] }) => {
			const refill = useRefill();
			const modals = useAppModals({ meds, refill });
			return { refill, modals };
		},
		{ initialProps: { meds: initialMeds } }
	);
}

describe("useAppModals selected medication sync", () => {
	it("follows a changed package size although stock fields and update time are equal, so a correction uses it", () => {
		const open = createMedication({ pillsPerBlister: 20 });
		const { result, rerender } = renderModals([open]);
		act(() => result.current.modals.openMedDetail(open));

		rerender({ meds: [createMedication({ pillsPerBlister: 40 })] });

		expect(result.current.modals.selectedMed?.pillsPerBlister).toBe(40);
		act(() => {
			result.current.refill.openEditStockModal(result.current.modals.selectedMed as Medication, { all: [] });
		});
		expect(result.current.refill.editStockMedication?.pillsPerBlister).toBe(40);
	});

	it("keeps the very same selected object when the applied entry has identical content", () => {
		const open = createMedication();
		const { result, rerender } = renderModals([open]);
		act(() => result.current.modals.openMedDetail(open));

		rerender({ meds: [createMedication()] });

		expect(result.current.modals.selectedMed).toBe(open);
	});

	it("keeps the selection when the medication is no longer in the list", () => {
		const open = createMedication();
		const { result, rerender } = renderModals([open]);
		act(() => result.current.modals.openMedDetail(open));

		rerender({ meds: [] });

		expect(result.current.modals.selectedMed).toBe(open);
	});
});
