import { Alert, Stack } from "@mantine/core";
import { type MouseEvent, type RefObject, useState } from "react";
import { useTranslation } from "react-i18next";
import type { MedicationLoadResult } from "../hooks/useMedications";
import { AppButton } from "../ui/primitives/AppButton";

interface StockRefreshFailedNoticeProps {
	onRetry: () => Promise<MedicationLoadResult>;
	// Where focus goes after a successful retry removed the notice together with the focused Retry button.
	// Without a target the browser keeps its own sequential focus starting point.
	focusTargetRef?: RefObject<HTMLElement | null>;
}

export function StockRefreshFailedNotice({ onRetry, focusTargetRef }: StockRefreshFailedNoticeProps) {
	const { t } = useTranslation();
	const [retrying, setRetrying] = useState(false);

	const retry = async (event: MouseEvent<HTMLButtonElement>) => {
		const retryButton = event.currentTarget;
		setRetrying(true);
		try {
			const result = await onRetry();
			if (result !== "applied") return;
			// Only reclaim focus that the removed button left behind, never from another control or dialog.
			const active = document.activeElement;
			if (active === null || active === document.body || active === retryButton) {
				focusTargetRef?.current?.focus();
			}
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
