import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { MedDetailModal } from "../../components/MedDetailModal";
import type { MedicationLoadResult } from "../../hooks/useMedications";
import { useRefill } from "../../hooks/useRefill";
import type { Coverage, Medication, RefillEntry, StockThresholds } from "../../types";
import * as utils from "../../utils";

// The shared i18n mock returns bare keys. This file also needs the interpolated composition values, so it
// renders them next to the key and mirrors the shared mock for the count interpolation it already relies on.
vi.mock("react-i18next", () => ({
	useTranslation: () => ({
		t: (key: string, options?: Record<string, unknown>) => {
			if (key === "editStock.currentComposition") {
				return `${key}|${options?.fullBlisters}|${options?.partialPills}|${options?.loosePills}|${options?.total}`;
			}
			return options?.count === undefined ? key : `${key}_${options.count}`;
		},
		i18n: { language: "en-US", changeLanguage: vi.fn() },
	}),
	I18nextProvider: ({ children }: { children: React.ReactNode }) => children,
	initReactI18next: { type: "3rdParty", init: vi.fn() },
}));

vi.mock("../../components/Auth", () => ({
	useAuth: () => ({ authFetch: (input: RequestInfo | URL, init?: RequestInit) => fetch(input, init) }),
}));

const defaultSettings: StockThresholds = {
	lowStockDays: 7,
	normalStockDays: 30,
	highStockDays: 90,
	criticalStockDays: 3,
	expiryWarningDays: 30,
};

const mockMedication: Medication = {
	id: 1,
	name: "Test Med",
	genericName: "Generic Name",
	packageType: "blister",
	packCount: 1,
	blistersPerPack: 1,
	pillsPerBlister: 30,
	looseTablets: 0,
	takenBy: ["John"],
	blisters: [{ usage: 1, every: 1, start: "2024-01-01T09:00:00" }],
	updatedAt: null,
	expiryDate: "2025-12-31",
	notes: "Test notes",
};

const mockCoverage: Coverage = {
	name: "Test Med",
	medsLeft: 25,
	stockFloor: 25,
	daysLeft: 25,
	depletionDate: "2024-04-01",
	depletionTime: Date.now() + 25 * 86400000,
	nextDose: null,
};

const defaultProps = {
	selectedMed: mockMedication,
	coverage: { all: [mockCoverage] },
	settings: defaultSettings,
	showImageLightbox: false,
	showRefillModal: false,
	showEditStockModal: false,
	onClose: vi.fn(),
	onOpenImageLightbox: vi.fn(),
	onCloseImageLightbox: vi.fn(),
	onRetryRefresh: vi.fn(async (): Promise<MedicationLoadResult> => "applied"),
	onOpenRefillModal: vi.fn(),
	onCloseRefillModal: vi.fn(),
	onOpenEditStockModal: vi.fn(),
	onCloseEditStockModal: vi.fn(),
	refillPacks: 0,
	onRefillPacksChange: vi.fn(),
	onRefillPacksCap: vi.fn(),
	refillLoose: 0,
	onRefillLooseChange: vi.fn(),
	usePrescriptionRefill: false,
	onUsePrescriptionRefillChange: vi.fn(),
	refillSaving: false,
	refillError: null,
	refillHistory: [] as RefillEntry[],
	refillHistoryLoading: false,
	refillHistoryFailed: false,
	onRetryRefillHistory: vi.fn().mockResolvedValue(undefined),
	refillHistoryExpanded: false,
	onRefillHistoryExpandedChange: vi.fn(),
	onSubmitRefill: vi.fn(),
	editStockFullBlisters: 0,
	onEditStockFullBlistersChange: vi.fn(),
	editStockPartialBlisterPills: 0,
	onEditStockPartialBlisterPillsChange: vi.fn(),
	editStockLoosePills: 0,
	onEditStockLoosePillsChange: vi.fn(),
	editStockSaving: false,
	onSubmitStockCorrection: vi.fn(),
};

function getDialogByHeading(name: string | RegExp): HTMLElement {
	const heading = screen.getByRole("heading", { name });
	const dialog = heading.closest('[role="dialog"]');
	expect(dialog).toBeInTheDocument();
	return dialog as HTMLElement;
}

function getRefillDialog(): HTMLElement {
	return getDialogByHeading("refill.title");
}

function getEditStockDialog(): HTMLElement {
	return getDialogByHeading("editStock.title");
}

function getDetailValue(label: string | RegExp): HTMLElement {
	const labelElement = screen.getByText(label);
	const valueElement = labelElement.nextElementSibling;
	expect(valueElement).toBeInTheDocument();
	return valueElement as HTMLElement;
}

function getRefillNumberInputs(): HTMLInputElement[] {
	return within(getRefillDialog()).getAllByRole("spinbutton") as HTMLInputElement[];
}

describe("MedDetailModal", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it("renders nothing when selectedMed is null", () => {
		render(<MedDetailModal {...defaultProps} selectedMed={null} />);

		expect(screen.queryByText("Test Med")).not.toBeInTheDocument();
	});

	it("renders modal when medication is selected", () => {
		render(<MedDetailModal {...defaultProps} />);

		expect(screen.getByText("Test Med")).toBeInTheDocument();
	});

	it("shows schedule and coverage as unavailable for an explicit no-schedule medication", () => {
		const unscheduled = {
			...mockMedication,
			intakes: [],
			blisters: [{ usage: 1, every: 1, start: "2024-01-01T09:00:00" }],
		};
		render(<MedDetailModal {...defaultProps} selectedMed={unscheduled} />);

		expect(screen.getByText("form.blisters.noRegularSchedule")).toBeInTheDocument();
		expect(getDetailValue("modal.daysLeft")).toHaveTextContent("common.notAvailable");
		expect(getDetailValue("modal.runsOut")).toHaveTextContent("common.notAvailable");
	});

	it("opens the user filter from medication-level person names", () => {
		const onOpenUserFilter = vi.fn();
		render(<MedDetailModal {...defaultProps} onOpenUserFilter={onOpenUserFilter} />);

		const person = screen.getByRole("button", { name: "John" });
		fireEvent.click(person);

		expect(person.tagName).toBe("BUTTON");
		expect(onOpenUserFilter).toHaveBeenCalledTimes(1);
		expect(onOpenUserFilter).toHaveBeenCalledWith("John");
	});

	it("displays medication name", () => {
		render(<MedDetailModal {...defaultProps} />);

		expect(screen.getByText("Test Med")).toBeInTheDocument();
	});

	it("displays generic name", () => {
		render(<MedDetailModal {...defaultProps} />);

		expect(screen.getByText("Generic Name")).toBeInTheDocument();
	});

	it("renders close button", () => {
		render(<MedDetailModal {...defaultProps} />);

		const closeButtons = screen.getAllByRole("button", { name: /common\.close/i });
		const closeBtn = closeButtons[0];
		expect(closeBtn).toBeInTheDocument();
	});

	it("calls onClose when close button clicked", () => {
		const onClose = vi.fn();
		render(<MedDetailModal {...defaultProps} onClose={onClose} />);

		const closeButtons = screen.getAllByRole("button", { name: /common\.close/i });
		const closeBtn = closeButtons[0];
		fireEvent.click(closeBtn);

		expect(onClose).toHaveBeenCalledTimes(1);
	});

	it("calls onClose when overlay clicked", () => {
		const onClose = vi.fn();
		render(<MedDetailModal {...defaultProps} onClose={onClose} />);

		const overlay = document.querySelector(".mantine-Modal-overlay");
		if (overlay) {
			fireEvent.click(overlay);
		}

		expect(onClose).toHaveBeenCalledTimes(1);
	});

	it("does not call onClose when modal content clicked", () => {
		const onClose = vi.fn();
		render(<MedDetailModal {...defaultProps} onClose={onClose} />);

		fireEvent.click(screen.getByRole("dialog"));

		expect(onClose).not.toHaveBeenCalled();
	});

	it("displays notes when available", () => {
		render(<MedDetailModal {...defaultProps} />);

		expect(screen.getByText("Test notes")).toBeInTheDocument();
	});

	it("shows loose pills in stock details for blister medications", () => {
		const medWithLoose: Medication = {
			...mockMedication,
			pillsPerBlister: 5,
			looseTablets: 2,
		};

		const coverageWithLoose: Coverage = {
			...mockCoverage,
			medsLeft: 50,
		};

		render(<MedDetailModal {...defaultProps} selectedMed={medWithLoose} coverage={{ all: [coverageWithLoose] }} />);

		expect(screen.getByText("+ 2 modal.loosePills", { exact: false })).toBeInTheDocument();
	});

	it("shows prescription details section when prescription is enabled", () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date(2026, 6, 1, 12, 0, 0));

		try {
			const med: Medication = {
				...mockMedication,
				expiryDate: "2026-07-14",
				prescriptionEnabled: true,
				prescriptionAuthorizedRefills: 5,
				prescriptionRemainingRefills: 2,
				prescriptionLowRefillThreshold: 1,
				prescriptionExpiryDate: "2027-05-01",
			};

			render(<MedDetailModal {...defaultProps} selectedMed={med} />);

			expect(screen.getByText(/form\.sections\.prescription/i)).toBeInTheDocument();
			expect(screen.getByText(/prescription\.authorizedRefills/i)).toBeInTheDocument();
			expect(screen.getByText(/prescription\.remainingRefills/i)).toBeInTheDocument();
			expect(screen.getByText(/prescription\.lowThreshold/i)).toBeInTheDocument();
			expect(screen.getByText(/prescription\.expiryDate/i)).toBeInTheDocument();

			const medicationExpiry = getDetailValue(/modal\.expiryDate/i);
			expect(medicationExpiry).toHaveTextContent(/Jul/i);
			expect(medicationExpiry).toHaveTextContent(/26/);
			expect(medicationExpiry).not.toHaveTextContent(/Tue/i);
			expect(medicationExpiry).not.toHaveTextContent(/14/);
			expect(medicationExpiry).not.toHaveTextContent(/2026/);

			const prescriptionExpiry = getDetailValue(/prescription\.expiryDate/i);
			expect(prescriptionExpiry).toHaveTextContent(/May/i);
			expect(prescriptionExpiry).toHaveTextContent(/27/);
			expect(prescriptionExpiry).not.toHaveTextContent(/Sat/i);
			expect(prescriptionExpiry).not.toHaveTextContent(/01/);
			expect(prescriptionExpiry).not.toHaveTextContent(/2027/);
		} finally {
			vi.useRealTimers();
		}
	});

	it("does not show prescription details section when prescription is disabled", () => {
		const med: Medication = {
			...mockMedication,
			prescriptionEnabled: false,
		};

		render(<MedDetailModal {...defaultProps} selectedMed={med} />);

		expect(screen.queryByText(/form\.sections\.prescription/i)).not.toBeInTheDocument();
	});

	it("displays schedule information", () => {
		render(<MedDetailModal {...defaultProps} />);

		expect(screen.getByRole("heading", { name: "modal.intakeSchedule" })).toBeInTheDocument();
		expect(screen.getByText("1 common.pill")).toBeInTheDocument();
	});

	it("renders med detail header", () => {
		render(<MedDetailModal {...defaultProps} />);

		expect(screen.getByRole("heading", { name: "Test Med" })).toBeInTheDocument();
		expect(screen.getByText("Generic Name")).toBeInTheDocument();
	});

	it("renders med detail body", () => {
		render(<MedDetailModal {...defaultProps} />);

		expect(screen.getByRole("heading", { name: "modal.stockInfo" })).toBeInTheDocument();
		expect(screen.getByRole("heading", { name: /modal\.packageDetails/i })).toBeInTheDocument();
	});

	it("shows configured pack count in package details, independent from current stock", () => {
		const medWithConfiguredPacks: Medication = {
			...mockMedication,
			packCount: 11,
			blistersPerPack: 5,
			pillsPerBlister: 5,
		};

		const lowCurrentStockCoverage: Coverage = {
			...mockCoverage,
			medsLeft: 47,
		};

		render(
			<MedDetailModal
				{...defaultProps}
				selectedMed={medWithConfiguredPacks}
				coverage={{ all: [lowCurrentStockCoverage] }}
			/>
		);

		expect(getDetailValue(/modal\.packs/i)).toHaveTextContent("11");
	});
});

describe("MedDetailModal without coverage", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it("works without coverage data", () => {
		render(<MedDetailModal {...defaultProps} coverage={{ all: [] }} />);

		// Should still render the medication name
		expect(screen.getByText("Test Med")).toBeInTheDocument();
	});
});

describe("MedDetailModal without optional fields", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it("works without generic name", () => {
		const med = { ...mockMedication, genericName: null };
		render(<MedDetailModal {...defaultProps} selectedMed={med} />);

		expect(screen.getByText("Test Med")).toBeInTheDocument();
	});

	it("works without notes", () => {
		const med = { ...mockMedication, notes: null };
		render(<MedDetailModal {...defaultProps} selectedMed={med} />);

		expect(screen.getByText("Test Med")).toBeInTheDocument();
	});

	it("works without takenBy", () => {
		const med = { ...mockMedication, takenBy: [] };
		render(<MedDetailModal {...defaultProps} selectedMed={med} />);

		expect(screen.getByText("Test Med")).toBeInTheDocument();
	});

	it("works without expiryDate", () => {
		const med = { ...mockMedication, expiryDate: null };
		render(<MedDetailModal {...defaultProps} selectedMed={med} />);

		expect(screen.getByText("Test Med")).toBeInTheDocument();
	});
});

describe("MedDetailModal with refill modal", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it("shows refill modal when open", () => {
		render(<MedDetailModal {...defaultProps} showRefillModal={true} />);

		expect(getRefillDialog()).toBeInTheDocument();
	});

	it.each(["refill.errors.failed", "refill.errors.conflict", "refill.errors.unknown"])(
		"shows the refill error %s inside the refill dialog",
		(message) => {
			render(<MedDetailModal {...defaultProps} showRefillModal={true} refillError={message} />);

			expect(within(getRefillDialog()).getByRole("alert")).toHaveTextContent(message);
		}
	);

	it("shows no refill alert without a refill error", () => {
		render(<MedDetailModal {...defaultProps} showRefillModal={true} refillError={null} />);

		expect(within(getRefillDialog()).queryByRole("alert")).not.toBeInTheDocument();
	});

	it("calls onCloseRefillModal when refill modal closed", () => {
		const onCloseRefillModal = vi.fn();
		render(<MedDetailModal {...defaultProps} showRefillModal={true} onCloseRefillModal={onCloseRefillModal} />);

		const closeButtons = within(getRefillDialog()).getAllByRole("button", { name: "common.close" });
		fireEvent.click(closeButtons.at(-1)!);

		expect(onCloseRefillModal).toHaveBeenCalledTimes(1);
	});

	it("calls onSubmitRefill when refill submitted", () => {
		const onSubmitRefill = vi.fn();
		render(<MedDetailModal {...defaultProps} showRefillModal={true} onSubmitRefill={onSubmitRefill} refillLoose={1} />);

		const submitBtn = within(getRefillDialog()).getByRole("button", { name: "refill.button" });
		fireEvent.click(submitBtn);
		expect(onSubmitRefill).toHaveBeenCalledWith(mockMedication.id, false);
	});

	it("disables refill submit button when no pills are entered", () => {
		render(<MedDetailModal {...defaultProps} showRefillModal={true} refillPacks={0} refillLoose={0} />);

		const submitBtn = within(getRefillDialog()).getByRole("button", { name: "refill.button" });
		expect(submitBtn).toBeDisabled();
	});

	it("shows singular refill preview text when total refill is one pill", () => {
		const bottleMed: Medication = {
			...mockMedication,
			packageType: "bottle",
			packCount: 0,
			blistersPerPack: 1,
			pillsPerBlister: 1,
			looseTablets: 10,
		};

		render(<MedDetailModal {...defaultProps} selectedMed={bottleMed} showRefillModal={true} refillLoose={1} />);

		expect(screen.getByText(/\+1 common\.pill/i)).toBeInTheDocument();
	});

	it("parses refill packs and loose pills inputs", () => {
		const onRefillPacksChange = vi.fn();
		const onRefillLooseChange = vi.fn();
		render(
			<MedDetailModal
				{...defaultProps}
				showRefillModal={true}
				onRefillPacksChange={onRefillPacksChange}
				onRefillLooseChange={onRefillLooseChange}
			/>
		);

		const numberInputs = getRefillNumberInputs();
		fireEvent.change(numberInputs[0], { target: { value: "3" } });
		fireEvent.change(numberInputs[1], { target: { value: "5" } });

		expect(onRefillPacksChange).toHaveBeenCalledWith(3);
		expect(onRefillLooseChange).toHaveBeenCalledWith(5);
	});

	it("uses zero fallback for invalid refill input values", () => {
		const onRefillPacksChange = vi.fn();
		const onRefillLooseChange = vi.fn();
		render(
			<MedDetailModal
				{...defaultProps}
				showRefillModal={true}
				onRefillPacksChange={onRefillPacksChange}
				onRefillLooseChange={onRefillLooseChange}
			/>
		);

		const numberInputs = getRefillNumberInputs();
		fireEvent.change(numberInputs[0], { target: { value: "NaN" } });
		fireEvent.change(numberInputs[1], { target: { value: "" } });

		expect(onRefillPacksChange).toHaveBeenCalledWith(0);
		expect(onRefillLooseChange).toHaveBeenCalledWith(0);
	});

	it("shows package size breakdown key for blister stock correction", () => {
		render(<MedDetailModal {...defaultProps} showEditStockModal={true} />);

		expect(screen.queryByText("editStock.packageSizeBreakdown")).not.toBeInTheDocument();
		expect(screen.getByText(/^editStock\.currentComposition\|/)).toBeInTheDocument();
	});

	it("shows numeric package size text for bottle stock correction", () => {
		const bottleMed: Medication = {
			...mockMedication,
			packageType: "bottle",
			totalPills: 150,
			looseTablets: 130,
		};

		render(<MedDetailModal {...defaultProps} selectedMed={bottleMed} showEditStockModal={true} />);

		expect(screen.getByText("editStock.packageSize_150")).toBeInTheDocument();
	});

	it("shows bottles-based refill input for liquid container and preview in ml package amount", () => {
		const liquidMed: Medication = {
			...mockMedication,
			name: "Liquid Med",
			packageType: "liquid_container",
			packCount: 1,
			packageAmountValue: 150,
			packageAmountUnit: "ml",
			totalPills: 150,
			looseTablets: 150,
		};

		render(<MedDetailModal {...defaultProps} selectedMed={liquidMed} showRefillModal={true} refillLoose={150} />);

		const refillModal = getRefillDialog();
		expect(within(refillModal).getByText(/form\.bottles/i)).toBeInTheDocument();
		expect(screen.queryByText(/refill\.pillsToAdd/i)).not.toBeInTheDocument();
		expect(screen.getByText(/\+150 form\.packageAmountUnitMl/i)).toBeInTheDocument();
	});

	it("maps liquid refill bottle input to package amount in ml", () => {
		const liquidMed: Medication = {
			...mockMedication,
			name: "Liquid Med",
			packageType: "liquid_container",
			packCount: 1,
			packageAmountValue: 150,
			packageAmountUnit: "ml",
			totalPills: 150,
			looseTablets: 150,
		};
		const onRefillLooseChange = vi.fn();
		const onRefillPacksChange = vi.fn();

		render(
			<MedDetailModal
				{...defaultProps}
				selectedMed={liquidMed}
				showRefillModal={true}
				onRefillLooseChange={onRefillLooseChange}
				onRefillPacksChange={onRefillPacksChange}
				refillLoose={0}
			/>
		);

		const input = getRefillNumberInputs()[0];
		fireEvent.change(input, { target: { value: "2" } });

		expect(onRefillPacksChange).toHaveBeenCalledWith(2);
		expect(onRefillLooseChange).toHaveBeenCalledWith(300);
	});

	it("shows tubes-based refill input for tube package and preview in g package amount", () => {
		const tubeMed: Medication = {
			...mockMedication,
			name: "Tube Med",
			packageType: "tube",
			packCount: 4,
			packageAmountValue: 150,
			packageAmountUnit: "g",
			totalPills: 600,
			looseTablets: 600,
		};

		render(<MedDetailModal {...defaultProps} selectedMed={tubeMed} showRefillModal={true} refillLoose={150} />);

		const refillModal = getRefillDialog();
		expect(within(refillModal).getByText(/form\.tubes/i)).toBeInTheDocument();
		expect(screen.queryByText(/refill\.pillsToAdd/i)).not.toBeInTheDocument();
		expect(screen.getByText(/\+150 form\.packageAmountUnitG/i)).toBeInTheDocument();
	});

	it("maps tube refill count input to package amount in g", () => {
		const tubeMed: Medication = {
			...mockMedication,
			name: "Tube Med",
			packageType: "tube",
			packCount: 4,
			packageAmountValue: 150,
			packageAmountUnit: "g",
			totalPills: 600,
			looseTablets: 600,
		};
		const onRefillLooseChange = vi.fn();
		const onRefillPacksChange = vi.fn();

		render(
			<MedDetailModal
				{...defaultProps}
				selectedMed={tubeMed}
				showRefillModal={true}
				onRefillLooseChange={onRefillLooseChange}
				onRefillPacksChange={onRefillPacksChange}
				refillLoose={0}
			/>
		);

		const input = getRefillNumberInputs()[0];
		fireEvent.change(input, { target: { value: "2" } });

		expect(onRefillPacksChange).toHaveBeenCalledWith(2);
		expect(onRefillLooseChange).toHaveBeenCalledWith(300);
	});
});

describe("MedDetailModal actions", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it("renders action buttons", () => {
		render(<MedDetailModal {...defaultProps} />);

		const buttons = document.querySelectorAll("button");
		expect(buttons.length).toBeGreaterThan(0);
	});

	it("calls onOpenRefillModal when refill clicked", () => {
		const onOpenRefillModal = vi.fn();
		render(<MedDetailModal {...defaultProps} onOpenRefillModal={onOpenRefillModal} />);

		const buttons = document.querySelectorAll("button");
		const refillBtn = Array.from(buttons).find(
			(btn) => btn.textContent?.includes("refill") || btn.textContent?.includes("Refill")
		);
		if (refillBtn) {
			fireEvent.click(refillBtn);
			expect(onOpenRefillModal).toHaveBeenCalled();
		}
	});

	it("calls generateICS when export calendar button is clicked", () => {
		const generateICSSpy = vi.spyOn(utils, "generateICS").mockImplementation(() => "BEGIN:VCALENDAR");
		render(<MedDetailModal {...defaultProps} />);

		fireEvent.click(screen.getByRole("button", { name: /modal\.exportTooltip/i }));
		expect(generateICSSpy).toHaveBeenCalledWith(mockMedication);
	});

	it("calls onOpenEditStockModal when stock correction icon is clicked", () => {
		const onOpenEditStockModal = vi.fn();
		render(<MedDetailModal {...defaultProps} onOpenEditStockModal={onOpenEditStockModal} />);

		fireEvent.click(screen.getByRole("button", { name: /editStock\.buttonLabel/i }));
		expect(onOpenEditStockModal).toHaveBeenCalledTimes(1);
	});

	it("shows no refresh notice and keeps the stock openers enabled while the stock is current", () => {
		render(<MedDetailModal {...defaultProps} />);

		expect(screen.queryByText("refill.stockRefreshFailed.title")).not.toBeInTheDocument();
		expect(screen.getByRole("button", { name: "refill.button" })).toBeEnabled();
		expect(screen.getByRole("button", { name: /editStock\.buttonLabel/i })).toBeEnabled();
	});

	it("shows the refresh notice, disables both stock openers and retries the refresh", async () => {
		let finishRetry: () => void = () => {};
		const onRetryRefresh = vi.fn(
			() =>
				new Promise<MedicationLoadResult>((resolve) => {
					finishRetry = () => resolve("failed");
				})
		);
		render(<MedDetailModal {...defaultProps} refreshFailed={true} onRetryRefresh={onRetryRefresh} />);

		expect(screen.getByRole("alert")).toHaveTextContent("refill.stockRefreshFailed.title");
		expect(screen.getByRole("alert")).toHaveTextContent("refill.stockRefreshFailed.message");
		expect(screen.getByRole("button", { name: "refill.button" })).toBeDisabled();
		expect(screen.getByRole("button", { name: /editStock\.buttonLabel/i })).toBeDisabled();

		fireEvent.click(screen.getByRole("button", { name: "common.retry" }));
		expect(onRetryRefresh).toHaveBeenCalledTimes(1);
		expect(screen.getByRole("button", { name: "common.retry" })).toHaveAttribute("aria-disabled", "true");

		await act(async () => finishRetry());
		expect(screen.getByRole("button", { name: "common.retry" })).toHaveAttribute("aria-disabled", "false");
	});

	it("keeps the Retry button focused and ignores repeated activation while a retry is pending", async () => {
		let finishRetry: () => void = () => {};
		const onRetryRefresh = vi.fn(
			() =>
				new Promise<MedicationLoadResult>((resolve) => {
					finishRetry = () => resolve("failed");
				})
		);
		render(<MedDetailModal {...defaultProps} refreshFailed={true} onRetryRefresh={onRetryRefresh} />);

		// The dialog moves its own focus to the detail container on mount; let that settle first.
		await act(async () => {
			await new Promise((resolve) => window.requestAnimationFrame(resolve));
		});
		const retry = screen.getByRole("button", { name: "common.retry" });
		retry.focus();
		fireEvent.click(retry);
		fireEvent.click(retry);

		expect(onRetryRefresh).toHaveBeenCalledTimes(1);
		expect(retry).toHaveFocus();
		expect(retry).not.toBeDisabled();

		await act(async () => finishRetry());
		expect(retry).toHaveFocus();
	});

	it("shows the refresh notice message and its retry action on separate lines", () => {
		render(<MedDetailModal {...defaultProps} refreshFailed={true} />);

		const message = screen.getByText("refill.stockRefreshFailed.message");
		const retry = screen.getByRole("button", { name: "common.retry" });

		expect(message).not.toContainElement(retry);
		expect(message.parentElement).toContainElement(retry);
	});

	it("marks the blocked stock correction opener as disabled with its disabled style hook", () => {
		render(<MedDetailModal {...defaultProps} refreshFailed={true} />);

		const stockCorrection = screen.getByRole("button", { name: /editStock\.buttonLabel/i });

		expect(stockCorrection).toBeDisabled();
		expect(stockCorrection).toHaveAttribute("data-disabled", "true");
		expect(stockCorrection.className).toContain("icon-stock-correction");
	});

	it("disables the edit entry while the stock is outdated, because the form would save the old stock fields", () => {
		const onOpenMedicationEdit = vi.fn();
		const { rerender } = render(
			<MedDetailModal {...defaultProps} onOpenMedicationEdit={onOpenMedicationEdit} refreshFailed={true} />
		);

		const edit = screen.getByRole("button", { name: "common.edit" });
		expect(edit).toBeDisabled();
		fireEvent.click(edit);
		expect(onOpenMedicationEdit).not.toHaveBeenCalled();

		rerender(<MedDetailModal {...defaultProps} onOpenMedicationEdit={onOpenMedicationEdit} refreshFailed={false} />);
		expect(screen.getByRole("button", { name: "common.edit" })).toBeEnabled();
	});

	it("keeps an open refill dialog but disables its submit while the stock is outdated", () => {
		const onSubmitRefill = vi.fn();
		const onRetryRefresh = vi.fn(async (): Promise<MedicationLoadResult> => "failed");
		render(
			<MedDetailModal
				{...defaultProps}
				showRefillModal={true}
				refillPacks={1}
				onRetryRefresh={onRetryRefresh}
				onSubmitRefill={onSubmitRefill}
				refreshFailed={true}
			/>
		);

		const dialog = screen.getByRole("dialog", { name: /refill\.title/i });
		const submit = within(dialog).getByRole("button", { name: "refill.button" });
		expect(submit).toBeDisabled();
		expect(within(dialog).getByText("refill.stockRefreshFailed.message")).toBeInTheDocument();
		fireEvent.click(within(dialog).getByRole("button", { name: "common.retry" }));
		expect(onRetryRefresh).toHaveBeenCalledTimes(1);
		fireEvent.click(submit);
		expect(onSubmitRefill).not.toHaveBeenCalled();
	});

	it("keeps an open stock correction dialog but disables its submit while the stock is outdated", () => {
		const onSubmitStockCorrection = vi.fn();
		const onRetryRefresh = vi.fn(async (): Promise<MedicationLoadResult> => "failed");
		render(
			<MedDetailModal
				{...defaultProps}
				showEditStockModal={true}
				onRetryRefresh={onRetryRefresh}
				onSubmitStockCorrection={onSubmitStockCorrection}
				refreshFailed={true}
			/>
		);

		const submit = screen.getByRole("button", { name: "editStock.save" });
		expect(submit).toBeDisabled();
		fireEvent.click(submit);
		expect(onSubmitStockCorrection).not.toHaveBeenCalled();
		// The notice behind the dialog is out of reach, so the dialog carries its own retry.
		const dialog = submit.closest<HTMLElement>('[role="dialog"]');
		expect(dialog).not.toBeNull();
		fireEvent.click(within(dialog as HTMLElement).getByRole("button", { name: "common.retry" }));
		expect(onRetryRefresh).toHaveBeenCalledTimes(1);
	});

	describe("focus after a successful retry", () => {
		const getFocusScope = () => document.querySelector<HTMLElement>('[class*="med-detail-focus-scope"]');
		// The dialog and its focus trap move focus on mount; let that settle before a test moves focus itself.
		const settleInitialFocus = () =>
			act(async () => {
				await new Promise((resolve) => window.setTimeout(resolve, 100));
			});

		it("moves focus to the detail dialog when the retry button owned it", async () => {
			const { rerender } = render(<MedDetailModal {...defaultProps} refreshFailed={true} />);
			await settleInitialFocus();

			const retry = screen.getByRole("button", { name: "common.retry" });
			retry.focus();
			await act(async () => {
				fireEvent.click(retry);
			});
			// The parent clears the failure and the notice goes away together with the focused button.
			rerender(<MedDetailModal {...defaultProps} refreshFailed={false} />);

			expect(getFocusScope()).not.toBeNull();
			expect(document.activeElement).toBe(getFocusScope());
		});

		it("leaves focus alone while an applied retry has not removed the notice yet", async () => {
			render(<MedDetailModal {...defaultProps} refreshFailed={true} />);
			await settleInitialFocus();

			const retry = screen.getByRole("button", { name: "common.retry" });
			retry.focus();
			await act(async () => {
				fireEvent.click(retry);
			});

			// refreshFailed stays set, e.g. because a newer load is still waiting.
			expect(screen.getByRole("button", { name: "common.retry" })).toBeInTheDocument();
			expect(document.activeElement).not.toBe(getFocusScope());
		});

		it("restores focus when another load removed the notice while a failed retry held the focus", async () => {
			const onRetryRefresh = vi.fn(async (): Promise<MedicationLoadResult> => "failed");
			const { rerender } = render(
				<MedDetailModal {...defaultProps} refreshFailed={true} onRetryRefresh={onRetryRefresh} />
			);
			await settleInitialFocus();

			const retry = screen.getByRole("button", { name: "common.retry" });
			retry.focus();
			await act(async () => {
				fireEvent.click(retry);
			});
			// A background reload heals the state although this retry itself failed.
			rerender(<MedDetailModal {...defaultProps} refreshFailed={false} onRetryRefresh={onRetryRefresh} />);

			expect(document.activeElement).toBe(getFocusScope());
		});

		it("restores focus when a background reload removed the notice while the retry button only had focus", async () => {
			const { rerender } = render(<MedDetailModal {...defaultProps} refreshFailed={true} />);
			await settleInitialFocus();

			screen.getByRole("button", { name: "common.retry" }).focus();
			rerender(<MedDetailModal {...defaultProps} refreshFailed={false} />);

			expect(document.activeElement).toBe(getFocusScope());
		});

		it("does not move focus when the notice is removed while the retry button never had it", async () => {
			const { rerender } = render(<MedDetailModal {...defaultProps} refreshFailed={true} />);
			await settleInitialFocus();
			const close = screen.getAllByRole("button", { name: "common.close" })[0];
			close.focus();

			rerender(<MedDetailModal {...defaultProps} refreshFailed={false} />);

			expect(document.activeElement).toBe(close);
		});

		it("does not steal focus that moved to another control meanwhile", async () => {
			let finishRetry: () => void = () => {};
			const onRetryRefresh = vi.fn(
				() =>
					new Promise<MedicationLoadResult>((resolve) => {
						finishRetry = () => resolve("applied");
					})
			);
			const { rerender } = render(
				<MedDetailModal {...defaultProps} refreshFailed={true} onRetryRefresh={onRetryRefresh} />
			);
			await settleInitialFocus();

			const retry = screen.getByRole("button", { name: "common.retry" });
			retry.focus();
			fireEvent.click(retry);
			const close = screen.getAllByRole("button", { name: "common.close" })[0];
			close.focus();
			await act(async () => finishRetry());
			rerender(<MedDetailModal {...defaultProps} refreshFailed={false} onRetryRefresh={onRetryRefresh} />);

			expect(document.activeElement).toBe(close);
		});

		it("leaves focus alone when the retry did not apply fresh data", async () => {
			const onRetryRefresh = vi.fn(async (): Promise<MedicationLoadResult> => "failed");
			render(<MedDetailModal {...defaultProps} refreshFailed={true} onRetryRefresh={onRetryRefresh} />);
			await settleInitialFocus();

			const retry = screen.getByRole("button", { name: "common.retry" });
			retry.focus();
			await act(async () => {
				fireEvent.click(retry);
			});

			expect(document.activeElement).not.toBe(getFocusScope());
		});
	});

	it("disables both stock openers while a refill is saving", () => {
		render(<MedDetailModal {...defaultProps} refillSaving={true} />);

		expect(screen.getByRole("button", { name: "refill.button" })).toBeDisabled();
		expect(screen.getByRole("button", { name: /editStock\.buttonLabel/i })).toBeDisabled();
	});

	it("disables both stock openers while a stock correction is saving", () => {
		render(<MedDetailModal {...defaultProps} editStockSaving={true} />);

		expect(screen.getByRole("button", { name: /editStock\.buttonLabel/i })).toBeDisabled();
		expect(screen.getByRole("button", { name: "refill.button" })).toBeDisabled();
	});

	it("does not render export calendar button when no blisters exist", () => {
		const medWithoutBlisters: Medication = {
			...mockMedication,
			blisters: [],
		};

		render(<MedDetailModal {...defaultProps} selectedMed={medWithoutBlisters} />);
		expect(screen.queryByRole("button", { name: /modal\.exportTooltip/i })).not.toBeInTheDocument();
	});
});

describe("MedDetailModal with multiple blisters", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it("renders multiple schedule entries", () => {
		const med = {
			...mockMedication,
			blisters: [
				{ usage: 1, every: 1, start: "2024-01-01T09:00:00" },
				{ usage: 2, every: 7, start: "2024-01-01T20:00:00" },
			],
		};
		render(<MedDetailModal {...defaultProps} selectedMed={med} />);

		expect(screen.getAllByText("1 common.pill")).toHaveLength(1);
		expect(screen.getAllByText("2 common.pills")).toHaveLength(1);
		expect(screen.getByText("common.daily")).toBeInTheDocument();
		expect(screen.getByText("common.everyNDays_7")).toBeInTheDocument();
	});
});

describe("MedDetailModal with image", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it("renders medication avatar", () => {
		render(<MedDetailModal {...defaultProps} />);

		const avatar = document.querySelector(".med-avatar");
		expect(avatar).toBeInTheDocument();
	});

	it("shows lightbox when image clicked", () => {
		const onOpenImageLightbox = vi.fn();
		const med = { ...mockMedication, imageUrl: "test-image.jpg" };
		render(<MedDetailModal {...defaultProps} selectedMed={med} onOpenImageLightbox={onOpenImageLightbox} />);

		const avatar = document.querySelector(".med-avatar");
		if (avatar) {
			fireEvent.click(avatar);
		}

		expect(onOpenImageLightbox).toHaveBeenCalledTimes(1);
	});

	it("renders lightbox when enabled and image is present", () => {
		const med = { ...mockMedication, imageUrl: "test-image.jpg" };
		render(<MedDetailModal {...defaultProps} selectedMed={med} showImageLightbox={true} />);

		expect(screen.getAllByAltText("Test Med")).toHaveLength(2);
	});
});

describe("MedDetailModal nested modal overlays", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it("closes refill modal when clicking refill overlay", () => {
		const onCloseRefillModal = vi.fn();
		render(<MedDetailModal {...defaultProps} showRefillModal={true} onCloseRefillModal={onCloseRefillModal} />);

		const overlays = document.querySelectorAll(".mantine-Modal-overlay");
		fireEvent.click(overlays[overlays.length - 1]);
		expect(onCloseRefillModal).toHaveBeenCalledTimes(1);
	});

	it("closes edit stock modal when clicking edit-stock overlay", () => {
		const onCloseEditStockModal = vi.fn();
		render(
			<MedDetailModal {...defaultProps} showEditStockModal={true} onCloseEditStockModal={onCloseEditStockModal} />
		);

		const overlays = document.querySelectorAll(".mantine-Modal-overlay");
		fireEvent.click(overlays[overlays.length - 1]);
		expect(onCloseEditStockModal).toHaveBeenCalledTimes(1);
	});

	it("renders only edit stock modal in editStockOnly mode", () => {
		render(<MedDetailModal {...defaultProps} showEditStockModal={true} editStockOnly={true} />);

		expect(screen.getByText("editStock.title")).toBeInTheDocument();
		expect(screen.queryByText("form.sections.schedule")).not.toBeInTheDocument();
	});

	it("closes edit stock modal on Escape", () => {
		const onCloseEditStockModal = vi.fn();
		render(
			<MedDetailModal {...defaultProps} showEditStockModal={true} onCloseEditStockModal={onCloseEditStockModal} />
		);

		fireEvent.keyDown(document, { key: "Escape" });
		expect(onCloseEditStockModal).toHaveBeenCalled();
	});
});

describe("MedDetailModal with low stock", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it("shows stock status for low stock", () => {
		const lowCoverage: Coverage = {
			name: "Test Med",
			medsLeft: 3,
			daysLeft: 3,
			depletionDate: "2024-01-05",
			depletionTime: Date.now() + 3 * 86400000,
			nextDose: null,
		};

		render(<MedDetailModal {...defaultProps} coverage={{ all: [lowCoverage] }} />);

		expect(screen.getByRole("heading", { name: /modal\.coverageStatus/ })).toBeInTheDocument();
		expect(screen.getByText("modal.daysLeft")).toBeInTheDocument();
		expect(screen.getByText("modal.runsOut")).toBeInTheDocument();
	});
});

describe("MedDetailModal with refill history", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it("shows refill history when expanded", () => {
		const refillHistory: RefillEntry[] = [
			{ id: 1, refillDate: new Date().toISOString(), packsAdded: 1, loosePillsAdded: 0, quantityAdded: 30 },
		];

		render(<MedDetailModal {...defaultProps} refillHistory={refillHistory} refillHistoryExpanded={true} />);

		expect(screen.getByText("+30 common.pills")).toBeInTheDocument();
	});

	it("calls onRefillHistoryExpandedChange when toggle clicked", () => {
		const onRefillHistoryExpandedChange = vi.fn();
		const refillHistory: RefillEntry[] = [
			{ id: 1, refillDate: new Date().toISOString(), packsAdded: 1, loosePillsAdded: 0, quantityAdded: 30 },
		];

		render(
			<MedDetailModal
				{...defaultProps}
				refillHistory={refillHistory}
				onRefillHistoryExpandedChange={onRefillHistoryExpandedChange}
			/>
		);

		fireEvent.click(screen.getByRole("button", { name: /refill\.history \(1\)/i }));

		expect(onRefillHistoryExpandedChange).toHaveBeenCalledWith(true);
	});
});

describe("MedDetailModal refill history check", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it("offers a retry when the history could not be loaded and shows no history section", async () => {
		const onRetryRefillHistory = vi.fn().mockResolvedValue(undefined);

		render(<MedDetailModal {...defaultProps} refillHistoryFailed={true} onRetryRefillHistory={onRetryRefillHistory} />);

		const alert = screen.getByRole("alert");
		expect(within(alert).getByText("refill.historyLoadFailed.title")).toBeInTheDocument();
		expect(within(alert).getByText("refill.historyLoadFailed.message")).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: /refill\.history/i })).not.toBeInTheDocument();
		fireEvent.click(within(alert).getByRole("button", { name: "common.retry" }));
		await waitFor(() => expect(onRetryRefillHistory).toHaveBeenCalledTimes(1));
	});

	it("keeps the failure visible while the retry runs", () => {
		render(<MedDetailModal {...defaultProps} refillHistoryFailed={true} refillHistoryLoading={true} />);

		expect(screen.getByRole("alert")).toBeInTheDocument();
		expect(screen.queryByText("refill.historyLoading")).not.toBeInTheDocument();
	});

	it("says that the history is loading instead of showing nothing", () => {
		render(<MedDetailModal {...defaultProps} refillHistoryLoading={true} />);

		expect(screen.getByRole("status")).toHaveTextContent("refill.historyLoading");
		expect(screen.getByRole("status")).toHaveAttribute("aria-live", "polite");
		expect(screen.queryByRole("alert")).not.toBeInTheDocument();
	});

	it("keeps the entries visible and says that a reload runs", () => {
		const refillHistory: RefillEntry[] = [
			{ id: 1, refillDate: new Date().toISOString(), packsAdded: 1, loosePillsAdded: 0, quantityAdded: 30 },
		];

		render(<MedDetailModal {...defaultProps} refillHistory={refillHistory} refillHistoryLoading={true} />);

		expect(screen.getByRole("button", { name: /refill\.history \(1\)/i })).toBeInTheDocument();
		expect(screen.getByRole("status")).toHaveTextContent("refill.historyLoading");
	});

	it("shows neither a notice nor a loading text for a loaded empty history", () => {
		render(<MedDetailModal {...defaultProps} />);

		expect(screen.queryByRole("alert")).not.toBeInTheDocument();
		expect(screen.queryByText("refill.historyLoading")).not.toBeInTheDocument();
	});
});

describe("MedDetailModal intake schedule usage display", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it("shows the assigned person for every per-intake schedule row", () => {
		// Two people at medication level, but each intake has its own takenBy
		const med: Medication = {
			...mockMedication,
			takenBy: ["Alice", "Bob"],
			blisters: [
				{ usage: 1, every: 1, start: "2024-01-01T07:00:00" },
				{ usage: 1, every: 1, start: "2024-01-01T20:00:00" },
			],
			intakes: [
				{ usage: 1, every: 1, start: "2024-01-01T07:00:00", takenBy: "Alice", intakeRemindersEnabled: false },
				{ usage: 1, every: 1, start: "2024-01-01T20:00:00", takenBy: "Bob", intakeRemindersEnabled: false },
			],
		};
		render(<MedDetailModal {...defaultProps} selectedMed={med} />);

		expect(screen.getAllByText("1 common.pill")).toHaveLength(2);
		expect(screen.queryByText(/^2 common\.pills$/)).not.toBeInTheDocument();
		const scheduleRows = document.querySelectorAll<HTMLElement>('[class*="med-schedule-row"]');
		expect(scheduleRows).toHaveLength(2);
		expect(within(scheduleRows[0]).getByText("Alice")).toBeInTheDocument();
		expect(within(scheduleRows[1]).getByText("Bob")).toBeInTheDocument();
	});

	it("opens the user filter from per-intake person names", () => {
		const onOpenUserFilter = vi.fn();
		const med: Medication = {
			...mockMedication,
			takenBy: ["Alice", "Bob"],
			blisters: [{ usage: 1, every: 1, start: "2024-01-01T09:00:00" }],
			intakes: [{ usage: 1, every: 1, start: "2024-01-01T09:00:00", takenBy: "Alice", intakeRemindersEnabled: false }],
		};
		render(<MedDetailModal {...defaultProps} selectedMed={med} onOpenUserFilter={onOpenUserFilter} />);

		const aliceButtons = screen.getAllByRole("button", { name: "Alice" });
		expect(aliceButtons.length).toBeGreaterThan(1);
		const person = aliceButtons[1];

		fireEvent.click(person);

		expect(person.tagName).toBe("BUTTON");
		expect(onOpenUserFilter).toHaveBeenCalledTimes(1);
		expect(onOpenUserFilter).toHaveBeenCalledWith("Alice");
	});

	it("multiplies usage by personCount for legacy blisters without per-intake takenBy", () => {
		// Two people at medication level, legacy blisters without intakes
		const med: Medication = {
			...mockMedication,
			takenBy: ["Alice", "Bob"],
			blisters: [{ usage: 1, every: 1, start: "2024-01-01T09:00:00" }],
			// No intakes array - legacy format
		};
		render(<MedDetailModal {...defaultProps} selectedMed={med} />);

		expect(screen.getByText(/^2 common\.pills$/)).toBeInTheDocument();
	});

	it("shows correct usage for single person with per-intake takenBy", () => {
		const med: Medication = {
			...mockMedication,
			takenBy: ["Alice"],
			pillWeightMg: 500,
			blisters: [{ usage: 2, every: 1, start: "2024-01-01T09:00:00" }],
			intakes: [{ usage: 2, every: 1, start: "2024-01-01T09:00:00", takenBy: "Alice", intakeRemindersEnabled: false }],
		};
		render(<MedDetailModal {...defaultProps} selectedMed={med} />);

		expect(screen.getByText("2 common.pills (1000 mg)")).toBeInTheDocument();
	});
});

describe("MedDetailModal partial blister normalization", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it("carries partial pills into full blisters when partial reaches pillsPerBlister", () => {
		const onEditStockFullBlistersChange = vi.fn();
		const onEditStockPartialBlisterPillsChange = vi.fn();
		const blisterMed: Medication = {
			...mockMedication,
			packCount: 10,
			blistersPerPack: 5,
			pillsPerBlister: 5,
			looseTablets: 0,
		};

		// full=12, partial=4 (one below pillsPerBlister)
		render(
			<MedDetailModal
				{...defaultProps}
				selectedMed={blisterMed}
				showEditStockModal={true}
				editStockFullBlisters={12}
				editStockPartialBlisterPills={4}
				editStockLoosePills={0}
				onEditStockFullBlistersChange={onEditStockFullBlistersChange}
				onEditStockPartialBlisterPillsChange={onEditStockPartialBlisterPillsChange}
			/>
		);

		// Find the increment button for the partial blister pills stepper
		// The partial stepper is the second stepper in the modal
		const incrementButtons = within(getEditStockDialog()).getAllByRole("button", { name: "editStock.increaseValue" });
		const partialIncrementBtn = incrementButtons[1]; // full[0], partial[1], loose[2]
		expect(partialIncrementBtn).not.toBeDisabled();

		// Press + on partial: 4 → 5 = pillsPerBlister → normalization carries to full
		fireEvent.click(partialIncrementBtn);

		// full should have been called with 13 (12 + 1 carry)
		expect(onEditStockFullBlistersChange).toHaveBeenCalledWith(13);
		// partial should have been called with 0 (5 % 5 = 0)
		expect(onEditStockPartialBlisterPillsChange).toHaveBeenCalledWith(0);
	});

	it("does not carry partial pills into full when below pillsPerBlister", () => {
		const onEditStockFullBlistersChange = vi.fn();
		const onEditStockPartialBlisterPillsChange = vi.fn();
		const blisterMed: Medication = {
			...mockMedication,
			packCount: 10,
			blistersPerPack: 5,
			pillsPerBlister: 5,
			looseTablets: 0,
		};

		// full=12, partial=0
		render(
			<MedDetailModal
				{...defaultProps}
				selectedMed={blisterMed}
				showEditStockModal={true}
				editStockFullBlisters={12}
				editStockPartialBlisterPills={0}
				editStockLoosePills={0}
				onEditStockFullBlistersChange={onEditStockFullBlistersChange}
				onEditStockPartialBlisterPillsChange={onEditStockPartialBlisterPillsChange}
			/>
		);

		const incrementButtons = within(getEditStockDialog()).getAllByRole("button", { name: "editStock.increaseValue" });
		const partialIncrementBtn = incrementButtons[1];
		fireEvent.click(partialIncrementBtn);

		// full should not change (1 partial pill with pbb=5 is NOT a carry)
		expect(onEditStockFullBlistersChange).toHaveBeenCalledWith(12);
		// partial should go to 1
		expect(onEditStockPartialBlisterPillsChange).toHaveBeenCalledWith(1);
	});
});

describe("MedDetailModal stock correction baseline", () => {
	const bottleMed: Medication = {
		...mockMedication,
		packageType: "bottle",
		packCount: 0,
		blistersPerPack: 1,
		pillsPerBlister: 1,
		looseTablets: 100,
		totalPills: 100,
	};

	function renderPrefilledCorrection(medsLeft: number, stockFloor: number, prefill: number) {
		const coverage: Coverage = {
			name: "Test Med",
			medsLeft,
			stockFloor,
			daysLeft: 20,
			depletionDate: "2024-04-01",
			depletionTime: Date.now() + 20 * 86400000,
			nextDose: null,
		};

		render(
			<MedDetailModal
				{...defaultProps}
				selectedMed={bottleMed}
				coverage={{ all: [coverage] }}
				showEditStockModal={true}
				editStockPartialBlisterPills={prefill}
			/>
		);

		const differenceLabel = within(getEditStockDialog()).getByText("editStock.difference:");
		return differenceLabel.parentElement as HTMLElement;
	}

	it("shows no difference for the floored prefill of a fractional stock", () => {
		const differenceRow = renderPrefilledCorrection(20.7, 20, 20);

		expect(differenceRow).toHaveTextContent(/^editStock\.difference:\s*0\b/);
		expect(differenceRow).not.toHaveTextContent("-1");
	});

	it("builds the composition from the floored stock like the inputs and the current total", () => {
		const blisterMed: Medication = {
			...mockMedication,
			packCount: 2,
			blistersPerPack: 5,
			pillsPerBlister: 10,
			looseTablets: 0,
		};
		// Raw stock 99.96 displays as 100 (medsLeft) but the backend floors it to 99.
		const coverage: Coverage = { ...mockCoverage, medsLeft: 100, stockFloor: 99 };

		render(
			<MedDetailModal
				{...defaultProps}
				selectedMed={blisterMed}
				coverage={{ all: [coverage] }}
				showEditStockModal={true}
			/>
		);

		// 9 full blisters + 9 partial pills = 99; the rounded 100 would show 10 full blisters + 0.
		expect(screen.getByText("editStock.currentComposition|9|9|0|99")).toBeInTheDocument();
	});

	it("shows no difference when display rounding reaches the next whole unit", () => {
		const differenceRow = renderPrefilledCorrection(100, 99, 99);

		expect(differenceRow).toHaveTextContent(/^editStock\.difference:\s*0\b/);
		expect(differenceRow).not.toHaveTextContent("-1");
	});
});

describe("MedDetailModal stock overflow warning", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it("shows overflow warning icon when stock exceeds blister package capacity", () => {
		const overflowCoverage: Coverage = {
			name: "Test Med",
			medsLeft: 49,
			daysLeft: 49,
			depletionDate: "2024-03-01",
			depletionTime: Date.now() + 49 * 86400000,
			nextDose: null,
		};

		render(<MedDetailModal {...defaultProps} coverage={{ all: [overflowCoverage] }} />);

		// For blister meds, denominator is package capacity (not current stock), so overflow is shown.
		expect(screen.getByText("49 / 30").querySelector("svg")).toBeInTheDocument();
	});

	it("does not show warning icon when stock is within package capacity", () => {
		render(<MedDetailModal {...defaultProps} />);

		// packageSize = 30, currentStock = 25 < 30
		expect(screen.getByText("25 / 30").querySelector("svg")).not.toBeInTheDocument();
	});

	it("does not show warning icon when stock equals package capacity", () => {
		const exactCoverage: Coverage = {
			name: "Test Med",
			medsLeft: 30,
			daysLeft: 30,
			depletionDate: "2024-02-01",
			depletionTime: Date.now() + 30 * 86400000,
			nextDose: null,
		};

		render(<MedDetailModal {...defaultProps} coverage={{ all: [exactCoverage] }} />);

		// packageSize = 30, currentStock = 30 — equal, no warning
		expect(screen.getByText("30 / 30").querySelector("svg")).not.toBeInTheDocument();
	});
});

describe("MedDetailModal blister stock with loose pills", () => {
	it("counts loose pills toward the displayed total instead of warning about overflow", () => {
		const coverage: Coverage = {
			name: "Test Med",
			medsLeft: 40,
			daysLeft: 40,
			depletionDate: "2024-03-01",
			depletionTime: Date.now() + 40 * 86400000,
			nextDose: null,
		};

		render(
			<MedDetailModal
				{...defaultProps}
				selectedMed={{ ...mockMedication, looseTablets: 10 }}
				coverage={{ all: [coverage] }}
			/>
		);

		expect(screen.getByText("40 / 40").querySelector("svg")).not.toBeInTheDocument();
	});
});

describe("MedDetailModal amount-based stock display", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it("shows current liquid stock against configured structural capacity", () => {
		const liquidMed: Medication = {
			...mockMedication,
			id: 20,
			name: "Liquid Multi",
			packageType: "liquid_container",
			packCount: 4,
			packageAmountValue: 150,
			packageAmountUnit: "ml",
			totalPills: 450,
			looseTablets: 450,
		};
		const liquidCoverage: Coverage = {
			name: "Liquid Multi",
			medsLeft: 450,
			daysLeft: 45,
			depletionDate: "2024-04-01",
			depletionTime: Date.now() + 45 * 86400000,
			nextDose: null,
		};

		render(<MedDetailModal {...defaultProps} selectedMed={liquidMed} coverage={{ all: [liquidCoverage] }} />);

		expect(screen.getByText("450 / 600 form.packageAmountUnitMl")).toBeInTheDocument();
		expect(screen.queryByText("450 / 450 form.packageAmountUnitMl")).not.toBeInTheDocument();
	});
});

describe("MedDetailModal bottle package type", () => {
	const bottleMed: Medication = {
		id: 2,
		name: "Bottle Med",
		genericName: null,
		packageType: "bottle",
		packCount: 0,
		blistersPerPack: 1,
		pillsPerBlister: 1,
		looseTablets: 80,
		totalPills: 100,
		takenBy: [],
		blisters: [{ usage: 1, every: 1, start: "2024-01-01T09:00:00" }],
		updatedAt: null,
		expiryDate: null,
		notes: null,
	};

	const bottleCoverage: Coverage = {
		name: "Bottle Med",
		medsLeft: 80,
		stockFloor: 80,
		daysLeft: 80,
		depletionDate: "2024-06-01",
		depletionTime: Date.now() + 80 * 86400000,
		nextDose: null,
	};

	const bottleProps = {
		...defaultProps,
		selectedMed: bottleMed,
		coverage: { all: [bottleCoverage] },
	};

	beforeEach(() => {
		vi.clearAllMocks();
	});

	it("does not show blister fields in stock info section", () => {
		render(<MedDetailModal {...bottleProps} />);

		// Should show current stock
		expect(screen.getByText(/modal\.currentStock/i)).toBeInTheDocument();

		// Should NOT show full blisters or open blister labels
		expect(screen.queryByText(/table\.fullBlisters/i)).not.toBeInTheDocument();
		expect(screen.queryByText(/table\.openBlister/i)).not.toBeInTheDocument();
	});

	it("shows bottle type in package details section", () => {
		render(<MedDetailModal {...bottleProps} />);

		// Should show package type as bottle
		expect(screen.getByText(/form\.packageTypeBottle/i)).toBeInTheDocument();

		// Should show total capacity
		expect(screen.getByText(/form\.totalCapacity/i)).toBeInTheDocument();
	});

	it.each([
		{ packageType: "inhaler", label: "refill.puffsToAdd" },
		{ packageType: "injection", label: "refill.injectionsToAdd" },
	] as const)("labels the refill quantity by unit for $packageType", ({ packageType, label }) => {
		render(
			<MedDetailModal
				{...bottleProps}
				selectedMed={{ ...bottleProps.selectedMed, packageType }}
				showRefillModal={true}
			/>
		);

		expect(screen.getByText(label)).toBeInTheDocument();
		expect(screen.queryByText("refill.pillsToAdd")).not.toBeInTheDocument();
	});

	it("shows pills-only refill modal for bottle type", () => {
		render(<MedDetailModal {...bottleProps} showRefillModal={true} />);

		// Should show pills to add label
		expect(screen.getByText(/refill\.pillsToAdd/i)).toBeInTheDocument();

		// Should NOT show packs label in refill
		expect(within(getRefillDialog()).queryByText("refill.packs")).not.toBeInTheDocument();
	});

	it("parses bottle refill pills input", () => {
		const onRefillLooseChange = vi.fn();
		render(<MedDetailModal {...bottleProps} showRefillModal={true} onRefillLooseChange={onRefillLooseChange} />);

		const input = getRefillNumberInputs()[0];
		fireEvent.change(input, { target: { value: "7" } });
		expect(onRefillLooseChange).toHaveBeenCalledWith(7);
	});

	it("uses zero fallback for invalid bottle refill input", () => {
		const onRefillLooseChange = vi.fn();
		render(<MedDetailModal {...bottleProps} showRefillModal={true} onRefillLooseChange={onRefillLooseChange} />);

		const input = getRefillNumberInputs()[0];
		fireEvent.change(input, { target: { value: "" } });
		expect(onRefillLooseChange).toHaveBeenCalledWith(0);
	});

	it("shows looseTablets as total capacity fallback when totalPills is null (backward compat)", () => {
		// Old medications created before totalPills column existed
		const oldBottleMed: Medication = {
			...bottleMed,
			totalPills: null,
			looseTablets: 180,
		};
		const oldCoverage: Coverage = {
			name: "Bottle Med",
			medsLeft: 138,
			daysLeft: 138,
			depletionDate: "2024-06-01",
			depletionTime: Date.now() + 138 * 86400000,
			nextDose: null,
		};
		render(<MedDetailModal {...bottleProps} selectedMed={oldBottleMed} coverage={{ all: [oldCoverage] }} />);

		// Total Capacity should show 180 (looseTablets), not "—"
		expect(getDetailValue(/form\.totalCapacity/i)).toHaveTextContent("180");
	});

	it("shows total pills input in edit stock modal for bottle type", () => {
		render(<MedDetailModal {...bottleProps} showEditStockModal={true} />);

		// Should show total pills label
		expect(screen.getByText(/editStock\.totalPills/i)).toBeInTheDocument();

		// Should NOT show full blisters or partial blister labels
		expect(screen.queryByText(/editStock\.fullBlisters/i)).not.toBeInTheDocument();
		expect(screen.queryByText(/editStock\.partialBlisterPills/i)).not.toBeInTheDocument();
	});
});

type RefillApi = ReturnType<typeof useRefill>;

function RefillHarness({ med, apiRef }: { med: Medication; apiRef: { current: RefillApi | null } }) {
	const refill = useRefill();
	apiRef.current = refill;
	return (
		<MedDetailModal
			{...defaultProps}
			selectedMed={med}
			showRefillModal={refill.showRefillModal}
			usePrescriptionRefill={refill.usePrescriptionRefill}
			onUsePrescriptionRefillChange={refill.setUsePrescriptionRefill}
			refillPacks={refill.refillPacks}
			onRefillPacksChange={refill.setRefillPacks}
			onRefillPacksCap={refill.capRefillPacks}
			refillError={refill.refillError}
		/>
	);
}

describe("MedDetailModal prescription refill cap", () => {
	const prescriptionMed = (remaining: number): Medication => ({
		...mockMedication,
		prescriptionEnabled: true,
		prescriptionAuthorizedRefills: 5,
		prescriptionRemainingRefills: remaining,
	});

	beforeEach(() => {
		vi.clearAllMocks();
		vi.spyOn(window.history, "pushState").mockImplementation(() => {});
		vi.spyOn(window.history, "back").mockImplementation(() => {});
	});

	it("caps the packs through the automatic setter instead of the user edit handler", () => {
		const onRefillPacksChange = vi.fn();
		const onRefillPacksCap = vi.fn();

		render(
			<MedDetailModal
				{...defaultProps}
				selectedMed={prescriptionMed(2)}
				showRefillModal={true}
				usePrescriptionRefill={true}
				refillPacks={4}
				onRefillPacksChange={onRefillPacksChange}
				onRefillPacksCap={onRefillPacksCap}
			/>
		);

		expect(onRefillPacksCap).toHaveBeenCalledWith(2);
		expect(onRefillPacksChange).not.toHaveBeenCalled();
	});

	it("keeps the unknown-outcome warning when the refreshed refills lower the cap", async () => {
		const apiRef: { current: RefillApi | null } = { current: null };
		const current = () => {
			if (!apiRef.current) throw new Error("hook not rendered");
			return apiRef.current;
		};
		(global.fetch as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error("offline"));

		const { rerender } = render(<RefillHarness med={prescriptionMed(3)} apiRef={apiRef} />);
		act(() => current().openRefillModal());
		act(() => current().setUsePrescriptionRefill(true));
		act(() => current().setRefillPacks(3));
		await act(async () => {
			await current().submitRefill(1, vi.fn().mockResolvedValue(true), true);
		});
		expect(screen.getByText("refill.errors.unknown")).toBeInTheDocument();

		// The recovery reload reports fewer remaining refills than the pending pack count.
		rerender(<RefillHarness med={prescriptionMed(1)} apiRef={apiRef} />);

		expect(current().refillPacks).toBe(1);
		expect(screen.getByText("refill.errors.unknown")).toBeInTheDocument();
	});
});
