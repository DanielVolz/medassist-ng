import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { FormEvent } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { MedicationEnrichmentViewModel } from "../../components/MedicationEnrichmentSection";
import { MobileEditModal } from "../../components/MobileEditModal";
import { MEDICATION_FORM_FIELD_LIMITS } from "../../hooks/medicationFormModel";
import type { FormState, WeekdayCode } from "../../types";

const defaultForm: FormState = {
	name: "",
	genericName: "",
	takenBy: [],
	medicationForm: "tablet",
	pillForm: "tablet",
	lifecycleCategory: "refill_when_empty",
	packageType: "blister",
	packCount: "1",
	blistersPerPack: "1",
	pillsPerBlister: "1",
	packageAmountValue: "0",
	packageAmountUnit: "ml",
	looseTablets: "0",
	totalPills: "",
	pillWeightMg: "",
	doseUnit: "mg",
	medicationStartDate: "",
	medicationEndDate: "",
	autoMarkObsoleteAfterEndDate: true,
	expiryDate: "",
	notes: "",
	intakeRemindersEnabled: false,
	prescriptionEnabled: false,
	prescriptionAuthorizedRefills: "",
	prescriptionRemainingRefills: "",
	prescriptionLowRefillThreshold: "1",
	prescriptionExpiryDate: "",
	blisters: [
		{
			usage: "1",
			every: "1",
			startDate: "2024-01-01",
			startTime: "09:00",
		},
	],
	intakes: [
		{
			usage: "1",
			every: "1",
			startDate: "2024-01-01",
			startTime: "09:00",
			takenBy: "",
			intakeRemindersEnabled: false,
		},
	],
};

const defaultProps = {
	show: true,
	editingId: null,
	form: defaultForm,
	onFormChange: vi.fn(),
	fieldErrors: {},
	saving: false,
	saveBlocked: false,
	onRetryRefresh: vi.fn(async () => "applied" as const),
	formSaved: false,
	formChanged: false,
	hasValidationErrors: false,
	dateConsistencyError: null,
	readOnlyMode: false,
	takenByInput: "",
	onTakenByInputChange: vi.fn(),
	existingPeople: [],
	onAddTakenByPerson: vi.fn(),
	onRemoveTakenByPerson: vi.fn(),
	onTakenByKeyDown: vi.fn(),
	onSetBlisterValue: vi.fn(),
	onAddBlister: vi.fn(),
	onRemoveBlister: vi.fn(),
	onSetIntakeValue: vi.fn(),
	onAddIntake: vi.fn(),
	onRemoveIntake: vi.fn(),
	onNoRegularScheduleChange: vi.fn(),
	onHandleValueChange: vi.fn(),
	refillPacks: 0,
	onRefillPacksChange: vi.fn(),
	refillLoose: 0,
	onRefillLooseChange: vi.fn(),
	refillSaving: false,
	onSubmitRefill: vi.fn(),
	meds: [],
	onUploadMedImage: vi.fn(),
	onDeleteMedImage: vi.fn(),
	imageUploadError: null,
	onClose: vi.fn(),
	onResetForm: vi.fn(),
	onSaveMedication: vi.fn(),
};

function dispatchTouchEvent(
	element: HTMLElement,
	type: "touchstart" | "touchmove" | "touchend",
	point: { clientX: number; clientY: number }
) {
	const event = new Event(type, { bubbles: true, cancelable: true });
	const touches = type === "touchend" ? [] : [point];
	const changedTouches = [point];
	Object.defineProperty(event, "touches", { value: touches });
	Object.defineProperty(event, "changedTouches", { value: changedTouches });
	fireEvent(element, event);
}

function createMedicationEnrichmentState(
	overrides: Partial<MedicationEnrichmentViewModel> = {}
): MedicationEnrichmentViewModel {
	return {
		query: "",
		results: [],
		hasMoreResults: false,
		isSearching: false,
		hasSearched: false,
		searchError: null,
		applyingCode: null,
		applyingPackageLabel: null,
		activeResultCode: null,
		appliedSelection: null,
		enrichError: null,
		meta: null,
		strengthOptions: [],
		packageOptions: [],
		appliedStrengthLabel: null,
		appliedPackageLabel: null,
		...overrides,
	};
}

describe("MobileEditModal", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it("renders nothing when show is false", () => {
		render(<MobileEditModal {...defaultProps} show={false} />);

		expect(screen.queryByText(/form\.newEntry/i)).not.toBeInTheDocument();
	});

	it("renders modal when show is true", () => {
		render(<MobileEditModal {...defaultProps} />);

		expect(screen.getByRole("dialog")).toBeInTheDocument();
	});

	it("shows new entry title when not editing", () => {
		render(<MobileEditModal {...defaultProps} />);

		expect(screen.getByText(/form\.newEntry/i)).toBeInTheDocument();
	});

	it("shows edit entry title when editing", () => {
		render(<MobileEditModal {...defaultProps} editingId={1} />);

		expect(screen.getByText(/form\.editEntry/i)).toBeInTheDocument();
	});

	it("renders close and back buttons", () => {
		render(<MobileEditModal {...defaultProps} />);

		expect(screen.getByRole("button", { name: "common.back" })).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "common.close" })).toBeInTheDocument();
	});

	it("moves through every mobile editor section for modified arrow-key events", async () => {
		render(<MobileEditModal {...defaultProps} />);

		const tablist = screen.getByRole("tablist", { name: "form.sections.ariaLabel" });
		const tabs = within(tablist).getAllByRole("tab");
		const panels = Array.from(document.querySelectorAll<HTMLElement>('[role="tabpanel"]'));
		const sectionNames = ["general", "stock", "schedule", "prescription"];

		expect(tabs).toHaveLength(4);
		expect(panels).toHaveLength(4);
		expect(tabs.map((tab) => tab.textContent)).toEqual(sectionNames.map((name) => `form.sections.${name}`));

		const expectActiveSection = async (activeIndex: number) => {
			await waitFor(() => {
				expect(tabs[activeIndex]).toHaveFocus();
				expect(tabs[activeIndex]).toHaveAttribute("aria-selected", "true");
				expect(tabs[activeIndex]).toHaveAttribute("tabindex", "0");
			});

			for (const [index, tab] of tabs.entries()) {
				expect(tab).toHaveAttribute("aria-selected", index === activeIndex ? "true" : "false");
				expect(tab).toHaveAttribute("tabindex", index === activeIndex ? "0" : "-1");

				const panel = panels.find((candidate) => candidate.id === tab.getAttribute("aria-controls"));
				expect(panel).toHaveAttribute("aria-labelledby", tab.id);
				expect(panel).toHaveAttribute("aria-hidden", index === activeIndex ? "false" : "true");
				if (index === activeIndex) {
					expect(panel).not.toHaveAttribute("inert");
				} else {
					expect(panel).toHaveAttribute("inert");
				}
			}
		};

		let currentIndex = 0;
		tabs[currentIndex].focus();
		await expectActiveSection(currentIndex);

		// Synthetic key events validate the app handler only; they do not emulate VoiceOver.
		for (const [key, expectedIndexes] of [
			["ArrowRight", [1, 2, 3, 0]],
			["ArrowLeft", [3, 2, 1, 0]],
		] as const) {
			for (const expectedIndex of expectedIndexes) {
				fireEvent.keyDown(tabs[currentIndex], { key, ctrlKey: true, shiftKey: true });
				currentIndex = expectedIndex;
				await expectActiveSection(currentIndex);
			}
		}
	});

	it("calls onClose when back button is clicked", () => {
		const onClose = vi.fn();
		render(<MobileEditModal {...defaultProps} onClose={onClose} />);

		fireEvent.click(screen.getByRole("button", { name: "common.back" }));

		expect(onClose).toHaveBeenCalledTimes(1);
	});

	it("renders form element", () => {
		render(<MobileEditModal {...defaultProps} />);

		const form = document.querySelector("form");
		expect(form).toBeInTheDocument();
	});

	it("renders name input", () => {
		render(<MobileEditModal {...defaultProps} />);

		expect(screen.getByText(/form\.commercialName/i)).toBeInTheDocument();
	});

	it("renders generic name input", () => {
		render(<MobileEditModal {...defaultProps} />);

		expect(screen.getByText(/form\.genericName/i)).toBeInTheDocument();
	});

	it("renders the shared medication enrichment section after generic name", () => {
		render(<MobileEditModal {...defaultProps} />);

		const genericNameLabel = screen.getByText("form.genericName");
		const enrichmentTitle = screen.getByText("form.enrichment.title");

		expect(genericNameLabel.compareDocumentPosition(enrichmentTitle) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
		expect(screen.getByText("form.enrichment.collapsedHint")).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "form.enrichment.toggleShow" })).toBeInTheDocument();
	});

	it("wires medication enrichment search and apply actions inside the mobile editor", () => {
		const onMedicationEnrichmentQueryChange = vi.fn();
		const onMedicationEnrichmentSearch = vi.fn();
		const onMedicationEnrichmentApply = vi.fn();
		const onMedicationEnrichmentStrengthApply = vi.fn();
		const onMedicationEnrichmentPackageApply = vi.fn();
		const result = {
			code: "RX-123",
			name: "Wegovy",
			genericName: "Semaglutide",
			authorisationHolder: null,
			therapeuticArea: null,
			matchType: "brand" as const,
			genericStatus: "unknown" as const,
			authorisationDate: null,
			source: "rxnorm" as const,
			packageOptions: [],
		};
		const strengthOption = { label: "0.25 mg", pillWeightMg: 0.25, doseUnit: "mg" as const };
		const packageOption = {
			label: "60 tablets in 1 bottle",
			description: "60 tablets in 1 bottle",
			packageType: "bottle" as const,
			packCount: 1,
			blistersPerPack: null,
			pillsPerBlister: null,
			totalPills: 60,
			looseTablets: 60,
			packageAmountValue: null,
			packageAmountUnit: null,
		};

		render(
			<MobileEditModal
				{...defaultProps}
				medicationEnrichment={createMedicationEnrichmentState({
					query: "Wegovy",
					results: [result],
					appliedSelection: {
						name: "Wegovy",
						genericName: "Semaglutide",
						therapeuticArea: null,
						indication: null,
						atcCode: null,
						source: "rxnorm",
					},
					strengthOptions: [strengthOption],
					packageOptions: [packageOption],
				})}
				onMedicationEnrichmentQueryChange={onMedicationEnrichmentQueryChange}
				onMedicationEnrichmentSearch={onMedicationEnrichmentSearch}
				onMedicationEnrichmentApply={onMedicationEnrichmentApply}
				onMedicationEnrichmentStrengthApply={onMedicationEnrichmentStrengthApply}
				onMedicationEnrichmentPackageApply={onMedicationEnrichmentPackageApply}
			/>
		);

		expect(screen.getByRole("button", { name: "form.enrichment.toggleHide" })).toBeInTheDocument();
		fireEvent.change(screen.getByPlaceholderText("form.enrichment.searchPlaceholder"), {
			target: { value: "Ozempic" },
		});
		fireEvent.keyDown(screen.getByPlaceholderText("form.enrichment.searchPlaceholder"), { key: "Enter" });
		fireEvent.click(screen.getByRole("button", { name: "form.enrichment.applyAction" }));

		expect(onMedicationEnrichmentQueryChange).toHaveBeenCalledWith("Ozempic");
		expect(onMedicationEnrichmentSearch).toHaveBeenCalledTimes(1);
		expect(onMedicationEnrichmentApply).toHaveBeenCalledWith(result);
		expect(onMedicationEnrichmentStrengthApply).not.toHaveBeenCalled();
		expect(onMedicationEnrichmentPackageApply).not.toHaveBeenCalled();
	});

	it("forwards inline package option clicks with the preferred package payload in the mobile editor", () => {
		const onMedicationEnrichmentApply = vi.fn();
		const packageOptions = [
			{
				label: "10 tablets in 1 blister (59651-083-14)",
				description: "10 tablets in 1 blister (59651-083-14)",
				packageType: "blister" as const,
				packCount: 1,
				blistersPerPack: 1,
				pillsPerBlister: 10,
				totalPills: 10,
				looseTablets: 0,
				packageAmountValue: null,
				packageAmountUnit: null,
			},
			{
				label: "30 tablets in 1 bottle (00093-7424-56)",
				description: "30 tablets in 1 bottle (00093-7424-56)",
				packageType: "bottle" as const,
				packCount: 1,
				blistersPerPack: null,
				pillsPerBlister: null,
				totalPills: 30,
				looseTablets: 30,
				packageAmountValue: null,
				packageAmountUnit: null,
			},
		];
		const result = {
			code: "NDC-123",
			name: "Ibuprofen",
			genericName: "Ibuprofen",
			authorisationHolder: null,
			therapeuticArea: null,
			matchType: "brand" as const,
			genericStatus: "unknown" as const,
			authorisationDate: null,
			source: "openfda" as const,
			packageOptions,
		};

		render(
			<MobileEditModal
				{...defaultProps}
				medicationEnrichment={createMedicationEnrichmentState({
					query: "Ibuprofen",
					results: [result],
				})}
				onMedicationEnrichmentQueryChange={vi.fn()}
				onMedicationEnrichmentSearch={vi.fn()}
				onMedicationEnrichmentApply={onMedicationEnrichmentApply}
				onMedicationEnrichmentStrengthApply={vi.fn()}
				onMedicationEnrichmentPackageApply={vi.fn()}
			/>
		);

		fireEvent.click(screen.getByRole("button", { name: "form.enrichment.details.showAction" }));
		const packageButtons = document.querySelectorAll<HTMLButtonElement>(".medication-enrichment-package-choice-button");
		expect(packageButtons).toHaveLength(2);
		fireEvent.click(packageButtons[1]);

		expect(onMedicationEnrichmentApply).toHaveBeenCalledWith(result, packageOptions[1]);
	});

	it("groups medication start and end date fields in one stacked date pair", () => {
		render(<MobileEditModal {...defaultProps} />);

		const datePairGroup = document.querySelector(".date-pair-group");
		expect(datePairGroup).toBeInTheDocument();

		const dateFields = Array.from(datePairGroup?.querySelectorAll(".date-pair-field") ?? []);
		expect(dateFields).toHaveLength(2);
		expect(dateFields[0]).toHaveTextContent("form.medicationStartDate");
		expect(dateFields[1]).toHaveTextContent("form.medicationEndDate");
	});

	it("renders packs input", () => {
		render(<MobileEditModal {...defaultProps} />);

		expect(screen.getByText(/form\.packs/i)).toBeInTheDocument();
	});

	it("renders blisters per pack input", () => {
		render(<MobileEditModal {...defaultProps} />);

		expect(screen.getByText(/form\.blistersPerPack/i)).toBeInTheDocument();
	});

	it("renders pills per blister input", () => {
		render(<MobileEditModal {...defaultProps} />);

		expect(screen.getByText(/form\.pillsPerBlister/i)).toBeInTheDocument();
	});

	it("does not render loose tablets input in package section", () => {
		render(<MobileEditModal {...defaultProps} />);

		expect(screen.queryByText(/form\.loosePills/i)).not.toBeInTheDocument();
		expect(screen.getByText(/form\.total/i)).toBeInTheDocument();
	});

	it("renders intake schedules section", () => {
		render(<MobileEditModal {...defaultProps} />);

		expect(screen.getByText(/form\.blisters\.title/i)).toBeInTheDocument();
	});

	it("keeps the no-regular-schedule control and removes the add action for an explicit empty schedule", () => {
		const onNoRegularScheduleChange = vi.fn();
		const form = { ...defaultForm, intakes: [] };
		render(<MobileEditModal {...defaultProps} form={form} onNoRegularScheduleChange={onNoRegularScheduleChange} />);

		fireEvent.click(screen.getByRole("tab", { name: "form.sections.schedule" }));

		fireEvent.click(screen.getByRole("checkbox", { name: "form.blisters.noRegularSchedule" }));
		expect(onNoRegularScheduleChange).toHaveBeenCalledWith(false);
		expect(screen.getByText("form.blisters.noRegularScheduleHint")).toBeInTheDocument();
		expect(screen.queryByTestId("add-intake-button")).not.toBeInTheDocument();
	});

	it("renders save button", () => {
		render(<MobileEditModal {...defaultProps} />);

		const saveBtn = document.querySelector('button[type="submit"]');
		expect(saveBtn).toBeInTheDocument();
	});

	it("disables save when saving", () => {
		render(<MobileEditModal {...defaultProps} saving={true} />);

		const saveBtn = document.querySelector('button[type="submit"]') as HTMLButtonElement;
		expect(saveBtn).toBeDisabled();
	});

	it("disables save while the medication list is outdated and keeps the modal open", () => {
		const { rerender } = render(
			<MobileEditModal {...defaultProps} editingId={1} formChanged={true} saveBlocked={true} />
		);

		const saveBtn = () => document.querySelector('button[type="submit"]') as HTMLButtonElement;
		expect(saveBtn()).toBeDisabled();
		expect(document.querySelector("form")).toBeInTheDocument();
		expect(screen.getByRole("alert")).toHaveTextContent("refill.stockRefreshFailed.message");
		fireEvent.click(screen.getByRole("button", { name: "common.retry" }));
		expect(defaultProps.onRetryRefresh).toHaveBeenCalledTimes(1);

		rerender(<MobileEditModal {...defaultProps} editingId={1} formChanged={true} saveBlocked={false} />);
		expect(saveBtn()).toBeEnabled();
		expect(screen.queryByRole("alert")).not.toBeInTheDocument();
	});

	it("moves focus into the dialog after a successful retry of the stale-data notice", async () => {
		const { rerender } = render(
			<MobileEditModal {...defaultProps} editingId={1} formChanged={true} saveBlocked={true} />
		);
		// The focus trap settles its own initial focus first.
		await act(async () => {
			await new Promise((resolve) => window.setTimeout(resolve, 100));
		});

		const retry = screen.getByRole("button", { name: "common.retry" });
		retry.focus();
		await act(async () => {
			fireEvent.click(retry);
		});
		rerender(<MobileEditModal {...defaultProps} editingId={1} formChanged={true} saveBlocked={false} />);

		const form = document.querySelector("form") as HTMLFormElement;
		expect(form).toHaveAttribute("tabindex", "-1");
		expect(document.activeElement).toBe(form);
	});

	it("keeps save available when validation errors need correction", () => {
		render(<MobileEditModal {...defaultProps} hasValidationErrors={true} />);

		const saveBtn = document.querySelector('button[type="submit"]') as HTMLButtonElement;
		expect(saveBtn).toBeEnabled();
		expect(saveBtn).toHaveTextContent("common.save");
	});

	it("renders add intake button", () => {
		render(<MobileEditModal {...defaultProps} />);

		fireEvent.click(screen.getByRole("tab", { name: "form.sections.schedule" }));
		expect(screen.getByRole("button", { name: /form\.blisters\.addIntake/i })).toBeInTheDocument();
	});

	it("calls onAddIntake when add intake clicked", () => {
		const onAddIntake = vi.fn();
		render(<MobileEditModal {...defaultProps} onAddIntake={onAddIntake} />);

		fireEvent.click(screen.getByRole("tab", { name: "form.sections.schedule" }));
		const addBtn = screen.getByRole("button", { name: /form\.blisters\.addIntake/i });
		fireEvent.click(addBtn);

		expect(onAddIntake).toHaveBeenCalledTimes(1);
	});

	it("renders modal content", () => {
		render(<MobileEditModal {...defaultProps} />);

		expect(screen.getByRole("dialog").querySelector("form")).toBeInTheDocument();
	});

	it("shows a dismissible mobile swipe hint and changes sections with horizontal swipes", async () => {
		render(<MobileEditModal {...defaultProps} />);

		const swipeHint = screen.getByRole("note");
		expect(swipeHint).toHaveTextContent("form.mobileSwipeHint");
		fireEvent.click(within(swipeHint).getByRole("button", { name: "form.dismissSwipeHint" }));
		expect(screen.queryByRole("note")).not.toBeInTheDocument();
		expect(window.localStorage.setItem).toHaveBeenCalledWith("medassist.mobileEditSwipeHintDismissed", "true");
		expect(screen.getByRole("tab", { name: "form.sections.general" })).toHaveAttribute("aria-selected", "true");

		const viewport = screen.getByTestId("mobile-edit-tab-viewport");
		dispatchTouchEvent(viewport, "touchstart", { clientX: 320, clientY: 240 });
		dispatchTouchEvent(viewport, "touchmove", { clientX: 160, clientY: 246 });
		dispatchTouchEvent(viewport, "touchend", { clientX: 160, clientY: 246 });

		await waitFor(() =>
			expect(screen.getByRole("tab", { name: "form.sections.stock" })).toHaveAttribute("aria-selected", "true")
		);

		dispatchTouchEvent(viewport, "touchstart", { clientX: 160, clientY: 240 });
		dispatchTouchEvent(viewport, "touchmove", { clientX: 320, clientY: 246 });
		dispatchTouchEvent(viewport, "touchend", { clientX: 320, clientY: 246 });

		await waitFor(() =>
			expect(screen.getByRole("tab", { name: "form.sections.general" })).toHaveAttribute("aria-selected", "true")
		);
	});

	it("does not show the mobile swipe hint after it was dismissed previously", () => {
		vi.mocked(window.localStorage.getItem).mockReturnValue("true");

		render(<MobileEditModal {...defaultProps} />);

		expect(screen.queryByText("form.mobileSwipeHint")).not.toBeInTheDocument();
	});

	it("renders edit modal header", () => {
		render(<MobileEditModal {...defaultProps} />);

		const dialog = screen.getByRole("dialog");
		expect(within(dialog).getByRole("button", { name: "common.back" })).toBeInTheDocument();
		expect(within(dialog).getByRole("heading", { name: "form.newEntry" })).toBeInTheDocument();
	});

	it("uses plain numeric input for tube amount without stepper controls", () => {
		render(
			<MobileEditModal
				{...defaultProps}
				form={{
					...defaultForm,
					packageType: "tube",
					medicationForm: "topical",
					packageAmountValue: "150",
					packageAmountUnit: "g",
				}}
			/>
		);

		const amountInput = screen.getByLabelText("form.packageAmountPerTube") as HTMLInputElement;
		expect(amountInput).toBeInTheDocument();
		expect(amountInput.tagName).toBe("INPUT");
		expect(amountInput).toHaveAttribute("inputmode", "decimal");

		const unitSelect = screen.getByLabelText("form.packageAmountUnitG") as HTMLSelectElement;
		expect(unitSelect).toBeDisabled();
		expect(unitSelect.value).toBe("g");
	});

	it("uses plain numeric input for liquid container package amount", () => {
		render(
			<MobileEditModal
				{...defaultProps}
				form={{
					...defaultForm,
					packageType: "liquid_container",
					medicationForm: "liquid",
					packageAmountValue: "250",
					packageAmountUnit: "ml",
				}}
			/>
		);

		const amountInput = screen.getByLabelText("form.packageAmountPerBottle") as HTMLInputElement;
		expect(amountInput).toBeInTheDocument();
		expect(amountInput.tagName).toBe("INPUT");
		expect(amountInput).toHaveAttribute("inputmode", "decimal");

		const unitSelect = screen.getByLabelText("form.packageAmountUnitMl") as HTMLSelectElement;
		expect(unitSelect).toBeDisabled();
		expect(unitSelect.value).toBe("ml");
	});
});

describe("MobileEditModal with existing people", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it("renders modal with existing people prop", () => {
		render(<MobileEditModal {...defaultProps} existingPeople={["John", "Jane"]} />);

		// Should render the modal - suggestions shown on input focus
		expect(screen.getByRole("dialog")).toBeInTheDocument();
	});
});

describe("MobileEditModal with form errors", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it("shows name error when present", () => {
		render(<MobileEditModal {...defaultProps} fieldErrors={{ name: "Name is required" }} />);

		expect(screen.getByText("Name is required")).toBeInTheDocument();
	});

	it("shows the shared required-name errors when validation is active", () => {
		render(
			<MobileEditModal
				{...defaultProps}
				hasValidationErrors={true}
				fieldErrors={{
					name: "common.validation.nameOrGenericRequired",
					genericName: "common.validation.nameOrGenericRequired",
				}}
			/>
		);

		expect(screen.getAllByText("common.validation.nameOrGenericRequired")).toHaveLength(2);
	});

	it("shows notes error when present", () => {
		render(<MobileEditModal {...defaultProps} fieldErrors={{ notes: "Notes too long" }} />);

		expect(screen.getByText("Notes too long")).toBeInTheDocument();
	});

	it("uses shared max-length limits for mobile edit fields", () => {
		render(<MobileEditModal {...defaultProps} />);

		expect(screen.getByPlaceholderText("form.placeholders.commercial")).toHaveAttribute(
			"maxlength",
			String(MEDICATION_FORM_FIELD_LIMITS.name.max)
		);
		expect(screen.getByPlaceholderText("form.placeholders.generic")).toHaveAttribute(
			"maxlength",
			String(MEDICATION_FORM_FIELD_LIMITS.genericName.max)
		);
		expect(screen.getByPlaceholderText("form.placeholders.takenBy")).toHaveAttribute(
			"maxlength",
			String(MEDICATION_FORM_FIELD_LIMITS.takenBy.max)
		);
		expect(screen.getByPlaceholderText("form.placeholders.notes")).toHaveAttribute(
			"maxlength",
			String(MEDICATION_FORM_FIELD_LIMITS.notes.max)
		);
	});
});

describe("MobileEditModal blister management", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it("renders blister rows", () => {
		render(<MobileEditModal {...defaultProps} />);

		const blisterRows = document.querySelectorAll(".blister-row");
		expect(blisterRows.length).toBe(1);
	});

	it("renders remove button for each blister", () => {
		const form = {
			...defaultForm,
			blisters: [
				{ usage: "1", every: "1", startDate: "2024-01-01", startTime: "09:00" },
				{ usage: "2", every: "7", startDate: "2024-01-01", startTime: "10:00" },
			],
			intakes: [
				{
					usage: "1",
					every: "1",
					startDate: "2024-01-01",
					startTime: "09:00",
					takenBy: "",
					intakeRemindersEnabled: false,
				},
				{
					usage: "2",
					every: "7",
					startDate: "2024-01-01",
					startTime: "10:00",
					takenBy: "",
					intakeRemindersEnabled: false,
				},
			],
		};

		render(<MobileEditModal {...defaultProps} form={form} />);

		const blisterRows = document.querySelectorAll(".blister-row");
		expect(blisterRows.length).toBe(2);
	});

	it("calls onRemoveIntake when remove button clicked", () => {
		const onRemoveIntake = vi.fn();
		const form = {
			...defaultForm,
			blisters: [
				{ usage: "1", every: "1", startDate: "2024-01-01", startTime: "09:00" },
				{ usage: "2", every: "7", startDate: "2024-01-01", startTime: "10:00" },
			],
			intakes: [
				{
					usage: "1",
					every: "1",
					startDate: "2024-01-01",
					startTime: "09:00",
					takenBy: "",
					intakeRemindersEnabled: false,
				},
				{
					usage: "2",
					every: "7",
					startDate: "2024-01-01",
					startTime: "10:00",
					takenBy: "",
					intakeRemindersEnabled: false,
				},
			],
		};

		render(<MobileEditModal {...defaultProps} form={form} onRemoveIntake={onRemoveIntake} />);

		const removeButtons = document.querySelectorAll(".blister-row button.danger");
		if (removeButtons.length > 0) {
			fireEvent.click(removeButtons[0]);
			expect(onRemoveIntake).toHaveBeenCalled();
		}
	});

	it("calls onSetIntakeValue when changing blister field", () => {
		const onSetIntakeValue = vi.fn();

		render(<MobileEditModal {...defaultProps} onSetIntakeValue={onSetIntakeValue} />);

		const usageInputs = document.querySelectorAll('.blister-row input[type="number"]');
		if (usageInputs.length > 0) {
			fireEvent.change(usageInputs[0], { target: { value: "2" } });
			expect(onSetIntakeValue).toHaveBeenCalled();
		}
	});

	it("shows weekday controls and validation error for weekday schedules", () => {
		const form = {
			...defaultForm,
			name: "Weekday Med",
			intakes: [
				{
					usage: "1",
					every: "1",
					startDate: "2024-01-01",
					startTime: "09:00",
					scheduleMode: "weekdays" as const,
					weekdays: [],
					takenBy: "",
					intakeRemindersEnabled: false,
				},
			],
		};

		render(<MobileEditModal {...defaultProps} form={form} formChanged={true} />);

		fireEvent.click(screen.getByRole("tab", { name: "form.sections.schedule" }));

		expect(screen.getByText("form.blisters.weekdaysRequired")).toBeInTheDocument();
		expect(screen.getByText("form.blisters.weekdays")).toBeInTheDocument();
		expect(screen.queryByLabelText("form.blisters.everyDays")).not.toBeInTheDocument();
		expect(document.querySelector('button[type="submit"]')).toBeEnabled();
	});

	it("toggles weekday selections for weekday schedules", () => {
		const onSetIntakeValue = vi.fn();
		const form = {
			...defaultForm,
			name: "Weekday Med",
			intakes: [
				{
					usage: "1",
					every: "1",
					startDate: "2024-01-01",
					startTime: "09:00",
					scheduleMode: "weekdays" as const,
					weekdays: ["wed"] satisfies WeekdayCode[],
					takenBy: "",
					intakeRemindersEnabled: false,
				},
			],
		};

		render(<MobileEditModal {...defaultProps} form={form} onSetIntakeValue={onSetIntakeValue} />);

		fireEvent.click(screen.getByRole("tab", { name: "form.sections.schedule" }));
		fireEvent.click(screen.getByRole("button", { name: "form.blisters.weekdaysLong.mon" }));

		expect(onSetIntakeValue).toHaveBeenCalledWith(0, "weekdays", ["mon", "wed"]);
	});
});

describe("MobileEditModal form submission", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it("does not call onSaveMedication when native form validation fails", () => {
		const onSaveMedication = vi.fn();
		render(<MobileEditModal {...defaultProps} onSaveMedication={onSaveMedication} />);

		const form = document.querySelector("form") as HTMLFormElement;
		const checkValiditySpy = vi.spyOn(form, "checkValidity").mockReturnValue(false);
		const reportValiditySpy = vi.spyOn(form, "reportValidity").mockReturnValue(false);

		fireEvent.submit(form);

		expect(checkValiditySpy).toHaveBeenCalled();
		expect(reportValiditySpy).toHaveBeenCalled();
		expect(onSaveMedication).not.toHaveBeenCalled();
	});

	it("calls onSaveMedication when form submitted", () => {
		const onSaveMedication = vi.fn((e: FormEvent) => e.preventDefault());
		const validForm = { ...defaultForm, name: "TestMed" };

		render(<MobileEditModal {...defaultProps} form={validForm} onSaveMedication={onSaveMedication} />);

		const form = document.querySelector("form");
		if (form) {
			fireEvent.submit(form);
			expect(onSaveMedication).toHaveBeenCalled();
		}
	});

	it("shows saving state", () => {
		render(<MobileEditModal {...defaultProps} saving={true} />);

		const saveBtn = document.querySelector('button[type="submit"]');
		expect(saveBtn).toBeDisabled();
	});

	it("shows formSaved state", () => {
		render(<MobileEditModal {...defaultProps} formSaved={true} />);

		// Form should still render
		expect(screen.getByRole("dialog")).toBeInTheDocument();
	});
});

describe("MobileEditModal field callbacks", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it("calls onFormChange when commercial name changes", () => {
		const onFormChange = vi.fn();
		render(<MobileEditModal {...defaultProps} onFormChange={onFormChange} />);

		const nameInput = document.querySelector('input[placeholder="form.placeholders.commercial"]') as HTMLInputElement;
		fireEvent.change(nameInput, { target: { value: "Aspirin" } });

		expect(onFormChange).toHaveBeenCalledWith(expect.objectContaining({ name: "Aspirin" }));
	});

	it("calls onFormChange when generic name changes", () => {
		const onFormChange = vi.fn();
		render(<MobileEditModal {...defaultProps} onFormChange={onFormChange} />);

		const genericInput = document.querySelector('input[placeholder="form.placeholders.generic"]') as HTMLInputElement;
		fireEvent.change(genericInput, { target: { value: "Acetylsalicylic acid" } });

		expect(onFormChange).toHaveBeenCalledWith(expect.objectContaining({ genericName: "Acetylsalicylic acid" }));
	});

	it("calls onFormChange when notes change", () => {
		const onFormChange = vi.fn();
		render(<MobileEditModal {...defaultProps} onFormChange={onFormChange} />);

		const notes = document.querySelector("textarea") as HTMLTextAreaElement;
		fireEvent.change(notes, { target: { value: "Take with food" } });

		expect(onFormChange).toHaveBeenCalledWith(expect.objectContaining({ notes: "Take with food" }));
	});

	it("calls onFormChange when dose unit changes", () => {
		const onFormChange = vi.fn();
		render(<MobileEditModal {...defaultProps} onFormChange={onFormChange} />);

		fireEvent.click(screen.getByRole("tab", { name: "form.sections.stock" }));

		const pillWeightLabel = screen.getByText(/form\.pillWeight/i).closest("label") as HTMLElement;
		const doseUnitSelect = within(pillWeightLabel).getByRole("combobox");
		fireEvent.change(doseUnitSelect, { target: { value: "g" } });

		expect(onFormChange).toHaveBeenCalledWith(expect.objectContaining({ doseUnit: "g" }));
	});

	it("calls onHandleValueChange when package type changes", () => {
		const onHandleValueChange = vi.fn();
		render(<MobileEditModal {...defaultProps} onHandleValueChange={onHandleValueChange} />);

		const packageSelect = screen.getByLabelText("form.packageType");
		fireEvent.change(packageSelect, { target: { value: "bottle" } });

		expect(onHandleValueChange).toHaveBeenCalledWith("packageType", "bottle");
	});

	it("calls onHandleValueChange when blister stock values change", () => {
		const onHandleValueChange = vi.fn();
		render(<MobileEditModal {...defaultProps} onHandleValueChange={onHandleValueChange} />);

		const packCountInput = document.querySelector('input[type="text"][inputmode="numeric"]') as HTMLInputElement;
		fireEvent.change(packCountInput, { target: { value: "4" } });

		expect(onHandleValueChange).toHaveBeenCalledWith("packCount", "4");
	});
});

describe("MobileEditModal with filled form", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it("displays filled form values", () => {
		const form = {
			...defaultForm,
			name: "Aspirin",
			genericName: "Acetylsalicylic acid",
			packCount: "2",
			blistersPerPack: "3",
			pillsPerBlister: "10",
			looseTablets: "5",
		};

		render(<MobileEditModal {...defaultProps} form={form} />);

		// Find input with the value
		const nameInputs = document.querySelectorAll("input");
		const nameInput = Array.from(nameInputs).find((input) => (input as HTMLInputElement).value === "Aspirin");
		expect(nameInput).toBeTruthy();
	});
});

describe("MobileEditModal takenBy", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it("shows add-person placeholder when people already exist", () => {
		const form = {
			...defaultForm,
			takenBy: ["John"],
		};

		render(<MobileEditModal {...defaultProps} form={form} />);

		const input = document.querySelector(".tag-input-container input") as HTMLInputElement;
		expect(input.placeholder).toBe("form.placeholders.addPerson");
	});

	it("filters takenBy suggestions and excludes already selected people", () => {
		const form = {
			...defaultForm,
			takenBy: ["John"],
		};

		render(<MobileEditModal {...defaultProps} form={form} existingPeople={["John", "Jane", "Alex"]} />);

		expect(document.querySelector('#takenby-suggestions-modal option[value="John"]')).not.toBeInTheDocument();
		expect(document.querySelector('#takenby-suggestions-modal option[value="Jane"]')).toBeInTheDocument();
		expect(document.querySelector('#takenby-suggestions-modal option[value="Alex"]')).toBeInTheDocument();
	});

	it("displays takenBy tags", () => {
		const form = {
			...defaultForm,
			takenBy: ["John", "Jane"],
		};

		render(<MobileEditModal {...defaultProps} form={form} />);

		// Check tags are rendered (use getAllByText since names also appear in intake dropdowns)
		const johnElements = screen.getAllByText("John");
		const janeElements = screen.getAllByText("Jane");
		expect(johnElements.length).toBeGreaterThanOrEqual(1);
		expect(janeElements.length).toBeGreaterThanOrEqual(1);
		// Verify the tag elements specifically exist
		expect(johnElements.some((el) => el.closest(".tag"))).toBe(true);
		expect(janeElements.some((el) => el.closest(".tag"))).toBe(true);
	});

	it("calls onRemoveTakenByPerson when tag removed", () => {
		const onRemoveTakenByPerson = vi.fn();
		const form = {
			...defaultForm,
			takenBy: ["John"],
		};

		render(<MobileEditModal {...defaultProps} form={form} onRemoveTakenByPerson={onRemoveTakenByPerson} />);

		const removeButtons = document.querySelectorAll(".tag-remove");
		if (removeButtons.length > 0) {
			fireEvent.click(removeButtons[0]);
			expect(onRemoveTakenByPerson).toHaveBeenCalledWith("John");
		}
	});

	it("calls onTakenByInputChange when typing", () => {
		const onTakenByInputChange = vi.fn();

		render(<MobileEditModal {...defaultProps} onTakenByInputChange={onTakenByInputChange} />);

		// Find the takenBy input using the container class
		const tagInputContainer = document.querySelector(".tag-input-container input");
		if (tagInputContainer) {
			fireEvent.change(tagInputContainer, { target: { value: "New Person" } });
			expect(onTakenByInputChange).toHaveBeenCalled();
		}
	});

	it("calls onTakenByKeyDown on keydown", () => {
		const onTakenByKeyDown = vi.fn();

		render(<MobileEditModal {...defaultProps} onTakenByKeyDown={onTakenByKeyDown} />);

		const tagInputContainer = document.querySelector(".tag-input-container input");
		if (tagInputContainer) {
			fireEvent.keyDown(tagInputContainer, { key: "Enter" });
			expect(onTakenByKeyDown).toHaveBeenCalled();
		}
	});

	it("calls onAddTakenByPerson on blur when input has value", () => {
		const onAddTakenByPerson = vi.fn();

		render(<MobileEditModal {...defaultProps} takenByInput="Alex" onAddTakenByPerson={onAddTakenByPerson} />);

		const tagInput = document.querySelector(".tag-input-container input") as HTMLInputElement;
		fireEvent.blur(tagInput);

		expect(onAddTakenByPerson).toHaveBeenCalledWith("Alex");
	});
});

describe("MobileEditModal overlay interaction", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it("calls onClose when clicking the top close affordance", () => {
		const onClose = vi.fn();
		const onResetForm = vi.fn();

		render(<MobileEditModal {...defaultProps} onClose={onClose} onResetForm={onResetForm} />);

		fireEvent.click(screen.getByRole("button", { name: "common.close" }));

		expect(onClose).toHaveBeenCalledTimes(1);
	});

	it("does not close when clicking modal content", () => {
		const onClose = vi.fn();
		const onResetForm = vi.fn();

		render(<MobileEditModal {...defaultProps} onClose={onClose} onResetForm={onResetForm} />);

		fireEvent.click(screen.getByRole("dialog"));

		expect(onClose).not.toHaveBeenCalled();
	});
});

describe("MobileEditModal optional fields", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it("renders expiry date field", () => {
		render(<MobileEditModal {...defaultProps} />);

		const dateInput = document.querySelector('input[type="date"]');
		expect(dateInput).toBeInTheDocument();
	});

	it("renders notes field", () => {
		render(<MobileEditModal {...defaultProps} />);

		const textarea = document.querySelector("textarea");
		expect(textarea).toBeInTheDocument();
	});

	it("renders pill weight field", () => {
		render(<MobileEditModal {...defaultProps} />);

		expect(screen.getByText(/form\.pillWeight/i)).toBeInTheDocument();
	});

	it("renders intake reminders toggle", () => {
		render(<MobileEditModal {...defaultProps} />);

		fireEvent.click(screen.getByRole("tab", { name: "form.sections.schedule" }));
		expect(screen.getByRole("checkbox", { name: "form.blisters.remind" })).toBeInTheDocument();
	});

	it("shows intake takenBy select when takenBy list is not empty", () => {
		const form = {
			...defaultForm,
			takenBy: ["John", "Jane"],
			intakes: [
				{
					usage: "1",
					every: "1",
					startDate: "2024-01-01",
					startTime: "09:00",
					takenBy: "John",
					intakeRemindersEnabled: false,
				},
			],
		};

		render(<MobileEditModal {...defaultProps} form={form} />);

		expect(screen.getByText(/form\.blisters\.takenByIntake/i)).toBeInTheDocument();
		expect(document.querySelector('.blister-row select option[value=""]')).toHaveTextContent("common.none");
		expect(document.querySelector('.blister-row select option[value="John"]')).toBeInTheDocument();
	});

	it("passes single takenBy person as default when adding intake", () => {
		const onAddIntake = vi.fn();
		const form = {
			...defaultForm,
			takenBy: ["OnlyPerson"],
		};

		render(<MobileEditModal {...defaultProps} form={form} onAddIntake={onAddIntake} />);

		fireEvent.click(screen.getByRole("tab", { name: "form.sections.schedule" }));
		fireEvent.click(screen.getByRole("button", { name: /form\.blisters\.addIntake/i }));
		expect(onAddIntake).toHaveBeenCalledWith("OnlyPerson");
	});
});

describe("MobileEditModal bottle package type", () => {
	const bottleForm: FormState = {
		...defaultForm,
		packageType: "bottle",
		packCount: "0",
		blistersPerPack: "1",
		pillsPerBlister: "1",
		looseTablets: "80",
		totalPills: "100",
	};

	it("shows totalCapacity and currentPills fields for bottle form", () => {
		render(<MobileEditModal {...defaultProps} form={bottleForm} />);

		// Should show total capacity field
		expect(screen.getByText(/form\.totalCapacity/i)).toBeInTheDocument();
		// Should show current pills field
		expect(screen.getByText(/form\.currentPills/i)).toBeInTheDocument();

		// Should NOT show blister-specific fields
		expect(screen.queryByText("form.packs")).not.toBeInTheDocument();
		expect(screen.queryByText("form.blistersPerPack")).not.toBeInTheDocument();
		expect(screen.queryByText("form.pillsPerBlister")).not.toBeInTheDocument();
	});
});

describe("MobileEditModal image actions", () => {
	const baseMed = {
		id: 1,
		name: "Aspirin",
		takenBy: [],
		packageType: "blister" as const,
		packCount: 1,
		blistersPerPack: 2,
		pillsPerBlister: 10,
		looseTablets: 0,
		blisters: [{ usage: 1, every: 1, start: "2024-01-01T09:00:00.000Z" }],
		intakes: [
			{
				usage: 1,
				every: 1,
				start: "2024-01-01T09:00:00.000Z",
				takenBy: null,
				intakeRemindersEnabled: false,
			},
		],
		updatedAt: null,
		imageUrl: null,
	};

	it("calls onUploadMedImage when selecting a file", () => {
		const onUploadMedImage = vi.fn().mockResolvedValue(undefined);
		render(<MobileEditModal {...defaultProps} editingId={1} meds={[baseMed]} onUploadMedImage={onUploadMedImage} />);

		const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement;
		const file = new File(["img"], "med.png", { type: "image/png" });
		fireEvent.change(fileInput, { target: { files: [file] } });

		expect(onUploadMedImage).toHaveBeenCalledWith(1, file);
	});

	it("calls onDeleteMedImage when delete image button is clicked", () => {
		const onDeleteMedImage = vi.fn().mockResolvedValue(undefined);
		render(
			<MobileEditModal
				{...defaultProps}
				editingId={1}
				meds={[{ ...baseMed, imageUrl: "aspirin.png" }]}
				onDeleteMedImage={onDeleteMedImage}
			/>
		);

		fireEvent.click(screen.getByRole("button", { name: /form\.removeImage/i }));
		expect(onDeleteMedImage).toHaveBeenCalledWith(1);
	});
});
