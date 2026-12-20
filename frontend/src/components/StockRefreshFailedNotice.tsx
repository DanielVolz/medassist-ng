import type { RefObject } from "react";
import { useTranslation } from "react-i18next";
import type { MedicationLoadResult } from "../hooks/useMedications";
import { RetryNotice } from "./RetryNotice";

interface StockRefreshFailedNoticeProps {
	onRetry: () => Promise<MedicationLoadResult>;
	focusTargetRef?: RefObject<HTMLElement | null>;
}

export function StockRefreshFailedNotice({ onRetry, focusTargetRef }: StockRefreshFailedNoticeProps) {
	const { t } = useTranslation();
	return (
		<RetryNotice
			title={t("refill.stockRefreshFailed.title")}
			message={t("refill.stockRefreshFailed.message")}
			onRetry={onRetry}
			focusTargetRef={focusTargetRef}
		/>
	);
}
