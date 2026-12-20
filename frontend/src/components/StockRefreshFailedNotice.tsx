import { Alert, Stack } from "@mantine/core";
import { type RefObject, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { MedicationLoadResult } from "../hooks/useMedications";
import { AppButton } from "../ui/primitives/AppButton";

interface StockRefreshFailedNoticeProps {
	onRetry: () => Promise<MedicationLoadResult>;
	// Where focus goes when a successful retry removed the notice together with the focused Retry button.
	// Without a target the browser keeps its own sequential focus starting point.
	focusTargetRef?: RefObject<HTMLElement | null>;
}

export function StockRefreshFailedNotice({ onRetry, focusTargetRef }: StockRefreshFailedNoticeProps) {
	const { t } = useTranslation();
	const [retrying, setRetrying] = useState(false);
	// A retry can apply data while the failure state stays set (a newer load is still waiting), and then this
	// notice stays. Focus is only reclaimed when the notice is actually removed after an applied retry, so it is
	// never pulled out of the dialog that is active while the notice is still shown.
	const restoreFocusOnRemovalRef = useRef(false);

	useEffect(
		() => () => {
			if (!restoreFocusOnRemovalRef.current) return;
			// Only reclaim focus that the removed button left behind, never from another control or dialog.
			const active = document.activeElement;
			if (active === null || active === document.body) focusTargetRef?.current?.focus();
		},
		[focusTargetRef]
	);

	const retry = async () => {
		restoreFocusOnRemovalRef.current = false;
		setRetrying(true);
		try {
			const result = await onRetry();
			restoreFocusOnRemovalRef.current = result === "applied";
		} finally {
			setRetrying(false);
		}
	};

	return (
		<Alert mb="md" color="yellow" variant="light" role="alert" title={t("refill.stockRefreshFailed.title")}>
			<Stack gap="xs" align="flex-start">
				<span>{t("refill.stockRefreshFailed.message")}</span>
				<AppButton type="button" tone="secondary" size="xs" onClick={retry} disabled={retrying}>
					{t("common.retry")}
				</AppButton>
			</Stack>
		</Alert>
	);
}
