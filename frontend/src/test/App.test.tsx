import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import App from "../App";

const appTranslations: Record<string, string> = {
	"auth.connectionErrorTitle": "Connection Error",
	"auth.connectionErrorHelp": "Please check if the server is running and try again.",
	"common.initializing": "Initializing...",
	"common.loading": "Loading...",
	"common.retry": "Retry",
	"nav.dismissSwipeHint": "Dismiss navigation swipe hint",
	"nav.mobileSwipeHint": "Swipe sideways to switch Dashboard, Medications, and Planner.",
	"nav.primaryNavigation": "Primary navigation",
};

vi.mock("react-i18next", async () => {
	const actual = await vi.importActual<typeof import("react-i18next")>("react-i18next");
	return {
		...actual,
		useTranslation: () => ({
			t: (key: string) => appTranslations[key] ?? key,
			i18n: {
				language: "en-US",
				changeLanguage: vi.fn(),
			},
		}),
	};
});

type AuthStateMock = {
	user: { id: number; username: string } | null;
	authState: { authEnabled: boolean; needsSetup: boolean } | null;
	loading: boolean;
	authError: string | null;
	sessionExpired?: boolean;
};

let authMock: AuthStateMock = {
	user: null,
	authState: { authEnabled: false, needsSetup: false },
	loading: false,
	authError: null,
	sessionExpired: false,
};

let appContextMock: Record<string, unknown>;
let shareContextMock: Record<string, unknown>;
const confirmNavigationMock = vi.fn(async () => true);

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

function mockMobileMediaQuery(matches: boolean) {
	Object.defineProperty(window, "matchMedia", {
		writable: true,
		value: vi.fn().mockImplementation((query: string) => ({
			matches: query === "(max-width: 700px)" ? matches : false,
			media: query,
			onchange: null,
			addEventListener: vi.fn(),
			removeEventListener: vi.fn(),
			addListener: vi.fn(),
			removeListener: vi.fn(),
			dispatchEvent: vi.fn(),
		})),
	});
}

vi.mock("../components/AboutModal", () => ({
	default: ({ isOpen }: { isOpen: boolean }) => (isOpen ? <div>about-modal-open</div> : null),
}));

vi.mock("../components/AppHeader", () => ({
	AppHeader: ({ onOpenProfile, onOpenAbout }: { onOpenProfile: () => void; onOpenAbout: () => void }) => (
		<header>
			<span>app-header</span>
			<button onClick={onOpenProfile}>open-profile</button>
			<button onClick={onOpenAbout}>open-about</button>
		</header>
	),
}));

vi.mock("../components/Lightbox", () => ({
	Lightbox: ({ src }: { src: string }) => <div>lightbox-open-{src}</div>,
}));

const medDetailModalProps = vi.hoisted(() => ({
	current: null as null | {
		onSubmitRefill: (medId: number, usePrescription?: boolean) => Promise<void>;
		onRetryRefillHistory: () => Promise<void>;
	},
}));

vi.mock("../components/MedDetailModal", () => ({
	MedDetailModal: (props: {
		onSubmitRefill: (medId: number, usePrescription?: boolean) => Promise<void>;
		onRetryRefillHistory: () => Promise<void>;
	}) => {
		medDetailModalProps.current = props;
		return null;
	},
}));

vi.mock("../components/ProfileModal", () => ({
	default: ({ isOpen }: { isOpen: boolean }) => (isOpen ? <div>profile-modal-open</div> : null),
}));

vi.mock("../components/ShareDialog", () => ({
	ShareDialog: () => null,
}));

vi.mock("../components/SharedSchedule", () => ({
	SharedSchedule: () => <div>shared-schedule-page</div>,
}));

vi.mock("../components/UserFilterModal", () => ({
	UserFilterModal: () => null,
}));

vi.mock("../components/Auth", () => ({
	AuthProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
	AuthPage: () => <div>auth-page</div>,
	useAuth: () => authMock,
}));

vi.mock("../context", async () => {
	const actual = await vi.importActual<typeof import("../context")>("../context");
	return {
		...actual,
		AppProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
		ShareContextProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
		UnsavedChangesProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
		useUnsavedChanges: () => ({
			hasUnsavedChanges: false,
			setHasUnsavedChanges: vi.fn(),
			confirmNavigation: confirmNavigationMock,
		}),
		useAppContext: () => appContextMock,
		useShareContext: () => shareContextMock,
	};
});

vi.mock("../pages/DashboardPage", () => ({
	DashboardPage: () => {
		const location = useLocation();
		return (
			<div>
				<span>dashboard-page</span>
				<span data-testid="dashboard-location-search">{location.search}</span>
			</div>
		);
	},
}));

vi.mock("../pages/MedicationsPage", () => ({
	MedicationsPage: () => <div>medications-page</div>,
}));

vi.mock("../pages/PlannerPage", () => ({
	PlannerPage: () => <div>planner-page</div>,
}));

vi.mock("../pages/SchedulePage", () => ({
	SchedulePage: () => <div>schedule-page</div>,
}));

vi.mock("../pages/SettingsPage", () => ({
	SettingsPage: () => <div>settings-page</div>,
}));

vi.mock("../pages/SharedOverviewPage", () => ({
	SharedOverviewPage: () => <div>shared-overview-page</div>,
}));

describe("App", () => {
	beforeEach(() => {
		authMock = {
			user: null,
			authState: { authEnabled: false, needsSetup: false },
			loading: false,
			authError: null,
		};
		appContextMock = {
			meds: [],
			loadMeds: vi.fn(),
			settings: {},
			showRefillModal: false,
			setShowRefillModal: vi.fn(),
			refillPacks: 0,
			setRefillPacks: vi.fn(),
			capRefillPacks: vi.fn(),
			refillLoose: 0,
			setRefillLoose: vi.fn(),
			refillSaving: false,
			refillError: null,
			refillHistory: [],
			refillHistoryLoading: false,
			refillHistoryFailed: false,
			refillHistoryExpanded: false,
			setRefillHistoryExpanded: vi.fn(),
			showEditStockModal: false,
			setShowEditStockModal: vi.fn(),
			editStockFullBlisters: 0,
			setEditStockFullBlisters: vi.fn(),
			editStockPartialBlisterPills: 0,
			setEditStockPartialBlisterPills: vi.fn(),
			editStockSaving: false,
			openRefillModal: vi.fn(),
			closeRefillModal: vi.fn(),
			openEditStockModal: vi.fn(),
			closeEditStockModal: vi.fn(),
			coverage: { all: [], low: [] },
			selectedMed: null,
			setSelectedMed: vi.fn(),
			showImageLightbox: false,
			setShowImageLightbox: vi.fn(),
			scheduleLightboxImage: null,
			setScheduleLightboxImage: vi.fn(),
			selectedUser: null,
			setSelectedUser: vi.fn(),
			openMedDetail: vi.fn(),
			closeMedDetail: vi.fn(),
			openImageLightbox: vi.fn(),
			closeImageLightbox: vi.fn(),
			closeScheduleLightbox: vi.fn(),
			closeUserFilter: vi.fn(),
			openShareDialog: vi.fn(),
			submitStockCorrection: vi.fn(),
			submitRefill: vi.fn(),
			stockThresholds: {
				lowStockDays: 7,
				normalStockDays: 30,
				highStockDays: 90,
				criticalStockDays: 7,
				expiryWarningDays: 30,
			},
		};
		shareContextMock = {
			showShareDialog: false,
			sharePeople: [],
			shareSelectedPerson: "",
			setShareSelectedPerson: vi.fn(),
			shareSelectedDays: 7,
			setShareSelectedDays: vi.fn(),
			shareSelectedExpiryDays: null,
			setShareSelectedExpiryDays: vi.fn(),
			shareAllowJournalNotes: false,
			setShareAllowJournalNotes: vi.fn(),
			shareAllowMarkTaken: false,
			setShareAllowMarkTaken: vi.fn(),
			shareGenerating: false,
			shareLink: null,
			setShareLink: vi.fn(),
			shareCopied: false,
			setShareCopied: vi.fn(),
			activeShareLinks: [],
			activeSharesLoading: false,
			revokingShareToken: null,
			regeneratingShareToken: null,
			generateShareLink: vi.fn(),
			revokeShareLink: vi.fn(),
			regenerateShareLink: vi.fn(),
			copyShareLink: vi.fn(),
			closeShareDialog: vi.fn(),
			resetShareDialogState: vi.fn(),
		};
		document.documentElement.classList.remove("modal-open");
		document.body.classList.remove("modal-open");
		vi.spyOn(window.history, "back").mockImplementation(() => {});
		vi.spyOn(window.history, "pushState").mockImplementation(() => {});
		confirmNavigationMock.mockClear();
		mockMobileMediaQuery(true);
		vi.clearAllMocks();
	});

	it("renders public shared schedule route without auth", async () => {
		render(
			<MemoryRouter initialEntries={["/share/test-token"]}>
				<App />
			</MemoryRouter>
		);

		expect(await screen.findByText("shared-schedule-page")).toBeInTheDocument();
	});

	it("renders loading state while auth is being checked", () => {
		authMock = {
			user: null,
			authState: null,
			loading: true,
			authError: null,
		};

		render(
			<MemoryRouter initialEntries={["/"]}>
				<App />
			</MemoryRouter>
		);

		expect(screen.getByText("Loading...")).toBeInTheDocument();
	});

	it("renders connection error state", () => {
		authMock = {
			user: null,
			authState: { authEnabled: false, needsSetup: false },
			loading: false,
			authError: "Backend is unreachable",
		};

		render(
			<MemoryRouter initialEntries={["/"]}>
				<App />
			</MemoryRouter>
		);

		expect(screen.getByText("Connection Error")).toBeInTheDocument();
		expect(screen.getByText("Please check if the server is running and try again.")).toBeInTheDocument();
		expect(screen.getByText("Backend is unreachable")).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
	});

	it("reloads page when retry button is clicked", () => {
		authMock = {
			user: null,
			authState: { authEnabled: false, needsSetup: false },
			loading: false,
			authError: "Backend is unreachable",
		};

		const reloadSpy = vi.fn();
		Object.defineProperty(window, "location", {
			value: { ...window.location, reload: reloadSpy },
			writable: true,
		});

		render(
			<MemoryRouter initialEntries={["/"]}>
				<App />
			</MemoryRouter>
		);

		fireEvent.click(screen.getByRole("button", { name: "Retry" }));
		expect(reloadSpy).toHaveBeenCalled();
	});

	it("renders auth page when setup is required", () => {
		authMock = {
			user: null,
			authState: { authEnabled: true, needsSetup: true },
			loading: false,
			authError: null,
		};

		render(
			<MemoryRouter initialEntries={["/"]}>
				<App />
			</MemoryRouter>
		);

		expect(screen.getByText("auth-page")).toBeInTheDocument();
	});

	it("renders auth page when auth is enabled and no user is logged in", () => {
		authMock = {
			user: null,
			authState: { authEnabled: true, needsSetup: false },
			loading: false,
			authError: null,
		};

		render(
			<MemoryRouter initialEntries={["/"]}>
				<App />
			</MemoryRouter>
		);

		expect(screen.getByText("auth-page")).toBeInTheDocument();
	});

	it("renders app shell when auth is disabled", async () => {
		render(
			<MemoryRouter initialEntries={["/dashboard"]}>
				<App />
			</MemoryRouter>
		);

		expect(screen.getByText("app-header")).toBeInTheDocument();
		expect(await screen.findByText("dashboard-page")).toBeInTheDocument();
	});

	it("shows the outdated-data notice outside the detail dialog and retries the medication load from it", async () => {
		const loadMeds = vi.fn(async () => "applied");
		appContextMock = { ...appContextMock, refreshFailed: true, loadMeds };
		render(
			<MemoryRouter initialEntries={["/dashboard"]}>
				<App />
			</MemoryRouter>
		);

		expect(await screen.findAllByRole("alert")).toHaveLength(1);
		expect(screen.getByRole("alert")).toHaveTextContent("refill.stockRefreshFailed.title");

		fireEvent.click(screen.getByRole("button", { name: "Retry" }));
		expect(loadMeds).toHaveBeenCalledWith({ silent: true });
	});

	it("starts a refill with the reload bound to the identity at submit time, not the shared loadMeds", async () => {
		const loadMeds = vi.fn(async () => "applied");
		const boundReload = vi.fn(async () => "superseded");
		const captureReload = vi.fn(() => boundReload);
		const submitRefill = vi.fn();
		medDetailModalProps.current = null;
		appContextMock = {
			...appContextMock,
			loadMeds,
			captureReload,
			submitRefill,
			selectedMed: { id: 1, name: "Med", blisters: [], takenBy: [] },
		};
		render(
			<MemoryRouter initialEntries={["/dashboard"]}>
				<App />
			</MemoryRouter>
		);
		expect(await screen.findByText("dashboard-page")).toBeInTheDocument();

		const modalProps = () => medDetailModalProps.current;
		await waitFor(() => expect(modalProps()).not.toBeNull());
		await modalProps()?.onSubmitRefill(1, true);

		expect(captureReload).toHaveBeenCalledTimes(1);
		expect(submitRefill).toHaveBeenCalledWith(1, boundReload, true);
		expect(loadMeds).not.toHaveBeenCalled();
	});

	it("retries the refill history of the medication the detail shows", async () => {
		const loadRefillHistory = vi.fn(async () => {});
		medDetailModalProps.current = null;
		appContextMock = {
			...appContextMock,
			loadRefillHistory,
			selectedMed: { id: 7, name: "Med", blisters: [], takenBy: [] },
		};
		render(
			<MemoryRouter initialEntries={["/dashboard"]}>
				<App />
			</MemoryRouter>
		);

		const modalProps = () => medDetailModalProps.current;
		await waitFor(() => expect(modalProps()).not.toBeNull());
		await modalProps()?.onRetryRefillHistory();

		expect(loadRefillHistory).toHaveBeenCalledWith(7);
	});

	it("shows no outdated-data notice while the data is current or the detail dialog shows its own", async () => {
		const { unmount } = render(
			<MemoryRouter initialEntries={["/dashboard"]}>
				<App />
			</MemoryRouter>
		);
		expect(await screen.findByText("dashboard-page")).toBeInTheDocument();
		expect(screen.queryByRole("alert")).not.toBeInTheDocument();
		unmount();

		appContextMock = {
			...appContextMock,
			refreshFailed: true,
			selectedMed: { id: 1, name: "Med", blisters: [], takenBy: [] },
		};
		render(
			<MemoryRouter initialEntries={["/dashboard"]}>
				<App />
			</MemoryRouter>
		);
		expect(await screen.findByText("dashboard-page")).toBeInTheDocument();
		expect(screen.queryByRole("alert")).not.toBeInTheDocument();
	});

	it("syncs the selected medication with the applied list entry by content, not by stock fields only", async () => {
		const selected = {
			id: 1,
			name: "Med",
			packCount: 2,
			looseTablets: 3,
			updatedAt: "t",
			pillsPerBlister: 20,
			blisters: [],
			takenBy: [],
		};
		const changedPackageSize = { ...selected, pillsPerBlister: 40 };
		const setSelectedMed = vi.fn();
		appContextMock = { ...appContextMock, selectedMed: selected, meds: [changedPackageSize], setSelectedMed };
		render(
			<MemoryRouter initialEntries={["/dashboard"]}>
				<App />
			</MemoryRouter>
		);

		await screen.findByText("dashboard-page");
		expect(setSelectedMed).toHaveBeenCalledWith(changedPackageSize);
	});

	it("does not touch the selected medication when the applied list entry has the same content", async () => {
		const selected = {
			id: 1,
			name: "Med",
			packCount: 2,
			looseTablets: 3,
			updatedAt: "t",
			pillsPerBlister: 20,
			blisters: [],
			takenBy: [],
		};
		const setSelectedMed = vi.fn();
		appContextMock = { ...appContextMock, selectedMed: selected, meds: [{ ...selected }], setSelectedMed };
		render(
			<MemoryRouter initialEntries={["/dashboard"]}>
				<App />
			</MemoryRouter>
		);

		await screen.findByText("dashboard-page");
		expect(setSelectedMed).not.toHaveBeenCalled();
	});

	it("navigates through all four mobile destinations and tracks the active route", async () => {
		render(
			<MemoryRouter initialEntries={["/dashboard"]}>
				<App />
			</MemoryRouter>
		);

		const navigation = await screen.findByTestId("mobile-main-nav");
		expect(navigation).toHaveAttribute("aria-label", "Primary navigation");
		expect(navigation.querySelectorAll("button")).toHaveLength(4);
		expect(navigation.querySelector('[aria-current="page"]')).toHaveTextContent("nav.dashboard");

		fireEvent.click(screen.getByRole("button", { name: /nav\.medications/i }));
		expect(await screen.findByText("medications-page")).toBeInTheDocument();
		expect(navigation.querySelector('[aria-current="page"]')).toHaveTextContent("nav.medications");

		fireEvent.click(screen.getByRole("button", { name: /nav\.planner/i }));
		expect(await screen.findByText("planner-page")).toBeInTheDocument();
		expect(navigation.querySelector('[aria-current="page"]')).toHaveTextContent("nav.planner");

		fireEvent.click(screen.getByRole("button", { name: /nav\.settings/i }));
		expect(await screen.findByText("settings-page")).toBeInTheDocument();
		expect(navigation.querySelector('[aria-current="page"]')).toHaveTextContent("nav.settings");
		expect(confirmNavigationMock).toHaveBeenCalledTimes(3);
	});

	it("keeps the current route when mobile navigation confirmation is denied", async () => {
		confirmNavigationMock.mockResolvedValueOnce(false);

		render(
			<MemoryRouter initialEntries={["/dashboard"]}>
				<App />
			</MemoryRouter>
		);

		fireEvent.click(await screen.findByRole("button", { name: /nav\.medications/i }));
		expect(await screen.findByText("dashboard-page")).toBeInTheDocument();
		expect(screen.queryByText("medications-page")).not.toBeInTheDocument();
		expect(screen.getByTestId("mobile-main-nav").querySelector('[aria-current="page"]')).toHaveTextContent(
			"nav.dashboard"
		);
	});

	it("does not mark a mobile destination active on unrelated routes", async () => {
		render(
			<MemoryRouter initialEntries={["/schedule"]}>
				<App />
			</MemoryRouter>
		);

		expect(await screen.findByText("schedule-page")).toBeInTheDocument();
		expect(screen.getByTestId("mobile-main-nav").querySelector('[aria-current="page"]')).toBeNull();
	});

	it("shows and dismisses the mobile main route swipe hint", async () => {
		render(
			<MemoryRouter initialEntries={["/dashboard"]}>
				<App />
			</MemoryRouter>
		);

		expect(await screen.findByText("dashboard-page")).toBeInTheDocument();
		expect(screen.getByTestId("main-swipe-hint")).toHaveTextContent(
			"Swipe sideways to switch Dashboard, Medications, and Planner."
		);

		fireEvent.click(screen.getByTestId("main-swipe-hint-dismiss"));

		expect(screen.queryByTestId("main-swipe-hint")).not.toBeInTheDocument();
		expect(window.localStorage.setItem).toHaveBeenCalledWith("medassist.mainRouteSwipeHintDismissed", "true");
	});

	it("does not show the main route swipe hint on desktop or non-swipe routes", async () => {
		mockMobileMediaQuery(false);
		render(
			<MemoryRouter initialEntries={["/dashboard"]}>
				<App />
			</MemoryRouter>
		);

		expect(await screen.findByText("dashboard-page")).toBeInTheDocument();
		expect(screen.queryByTestId("main-swipe-hint")).not.toBeInTheDocument();

		mockMobileMediaQuery(true);
		render(
			<MemoryRouter initialEntries={["/settings"]}>
				<App />
			</MemoryRouter>
		);

		expect(await screen.findByText("settings-page")).toBeInTheDocument();
		expect(screen.queryByTestId("main-swipe-hint")).not.toBeInTheDocument();
	});

	it("does not show the main route swipe hint after it was dismissed", async () => {
		vi.mocked(window.localStorage.getItem).mockImplementation((key) =>
			key === "medassist.mainRouteSwipeHintDismissed" ? "true" : null
		);

		render(
			<MemoryRouter initialEntries={["/dashboard"]}>
				<App />
			</MemoryRouter>
		);

		expect(await screen.findByText("dashboard-page")).toBeInTheDocument();
		expect(screen.queryByTestId("main-swipe-hint")).not.toBeInTheDocument();
	});

	it("preserves notification query params when redirecting root to dashboard", async () => {
		const search = "?date=2026-05-06&medId=4332&doseId=4332-0-1778104500000";

		render(
			<MemoryRouter initialEntries={[`/${search}`]}>
				<App />
			</MemoryRouter>
		);

		expect(await screen.findByText("dashboard-page")).toBeInTheDocument();
		expect(await screen.findByTestId("dashboard-location-search")).toHaveTextContent(search);
	});

	it("renders initializing state when auth state is missing", () => {
		authMock = {
			user: null,
			authState: null,
			loading: false,
			authError: null,
		};

		render(
			<MemoryRouter initialEntries={["/"]}>
				<App />
			</MemoryRouter>
		);

		expect(screen.getByText("Initializing...")).toBeInTheDocument();
	});

	it("renders schedule lightbox when schedule image is set", async () => {
		appContextMock.scheduleLightboxImage = "med-image.png";

		render(
			<MemoryRouter initialEntries={["/dashboard"]}>
				<App />
			</MemoryRouter>
		);

		expect(await screen.findByText("lightbox-open-med-image.png")).toBeInTheDocument();
	});

	// NOTE: App no longer owns a popstate handler. Browser-back modal dismissal
	// is handled per modal by useModalHistory (shared modal stack) and is
	// covered in AppContext.test.tsx ("closes an AppContext modal when browser
	// back pops the modal history entry").

	it("hides mobile navigation from assistive technology while a modal is open", async () => {
		shareContextMock.showShareDialog = true;

		render(
			<MemoryRouter initialEntries={["/dashboard"]}>
				<App />
			</MemoryRouter>
		);

		expect(document.documentElement.classList.contains("modal-open")).toBe(true);
		expect(document.body.classList.contains("modal-open")).toBe(true);
		await waitFor(() => {
			expect(screen.getByTestId("mobile-main-nav")).toHaveAttribute("aria-hidden", "true");
			expect(screen.getByTestId("mobile-main-nav")).toHaveAttribute("hidden");
		});
	});

	it("opens profile and about modals from header actions", async () => {
		render(
			<MemoryRouter initialEntries={["/dashboard"]}>
				<App />
			</MemoryRouter>
		);

		fireEvent.click(screen.getByRole("button", { name: "open-profile" }));
		expect(await screen.findByText("profile-modal-open")).toBeInTheDocument();

		fireEvent.click(screen.getByRole("button", { name: "open-about" }));
		expect(await screen.findByText("about-modal-open")).toBeInTheDocument();
		expect(window.history.pushState).toHaveBeenCalled();
	});

	it("redirects unknown routes to dashboard", async () => {
		render(
			<MemoryRouter initialEntries={["/unknown-route"]}>
				<App />
			</MemoryRouter>
		);

		expect(await screen.findByText("dashboard-page")).toBeInTheDocument();
	});

	it("swipes between main app routes on mobile", async () => {
		render(
			<MemoryRouter initialEntries={["/dashboard"]}>
				<App />
			</MemoryRouter>
		);

		expect(await screen.findByText("dashboard-page")).toBeInTheDocument();
		const swipeSurface = screen.getByTestId("main-route-swipe-surface");

		dispatchTouchEvent(swipeSurface, "touchstart", { clientX: 330, clientY: 260 });
		dispatchTouchEvent(swipeSurface, "touchmove", { clientX: 110, clientY: 266 });
		dispatchTouchEvent(swipeSurface, "touchend", { clientX: 110, clientY: 266 });
		expect(await screen.findByText("medications-page")).toBeInTheDocument();

		dispatchTouchEvent(swipeSurface, "touchstart", { clientX: 330, clientY: 260 });
		dispatchTouchEvent(swipeSurface, "touchmove", { clientX: 110, clientY: 266 });
		dispatchTouchEvent(swipeSurface, "touchend", { clientX: 110, clientY: 266 });
		expect(await screen.findByText("planner-page")).toBeInTheDocument();

		dispatchTouchEvent(swipeSurface, "touchstart", { clientX: 110, clientY: 260 });
		dispatchTouchEvent(swipeSurface, "touchmove", { clientX: 330, clientY: 266 });
		dispatchTouchEvent(swipeSurface, "touchend", { clientX: 330, clientY: 266 });
		expect(await screen.findByText("medications-page")).toBeInTheDocument();
		expect(confirmNavigationMock).toHaveBeenCalled();
	});

	it("does not swipe between main app routes on desktop", async () => {
		mockMobileMediaQuery(false);
		render(
			<MemoryRouter initialEntries={["/dashboard"]}>
				<App />
			</MemoryRouter>
		);

		expect(await screen.findByText("dashboard-page")).toBeInTheDocument();
		const swipeSurface = screen.getByTestId("main-route-swipe-surface");

		dispatchTouchEvent(swipeSurface, "touchstart", { clientX: 330, clientY: 260 });
		dispatchTouchEvent(swipeSurface, "touchmove", { clientX: 110, clientY: 266 });
		dispatchTouchEvent(swipeSurface, "touchend", { clientX: 110, clientY: 266 });

		expect(screen.getByText("dashboard-page")).toBeInTheDocument();
		expect(screen.queryByText("medications-page")).not.toBeInTheDocument();
	});
});
