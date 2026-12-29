import { Alert, Stack } from "@mantine/core";
import { type RefObject, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { AppButton } from "../ui/primitives/AppButton";

interface RetryNoticeProps {
	title: string;
	message: string;
	onRetry: () => Promise<unknown>;
	// Where focus goes when a load (this retry or any other) removed the notice together with the focused Retry
	// button.
	// Without a target the browser keeps its own sequential focus starting point.
	focusTargetRef?: RefObject<HTMLElement | null>;
}

// A failed load with a retry that keeps focus on the dialog when the notice is removed.
export function RetryNotice({ title, message, onRetry, focusTargetRef }: RetryNoticeProps) {
	const { t } = useTranslation();
	const [retrying, setRetrying] = useState(false);
	// Whether the Retry button holds the user's focus, independent of what any load ended with: the notice can be
	// removed by this retry or by any other load (a background reload, a later retry). A blur to another element
	// ends the ownership. The button stays focusable while a retry runs, so it never loses focus by itself.
	const retryOwnsFocusRef = useRef(false);

	useEffect(
		() => () => {
			if (!retryOwnsFocusRef.current) return;
			// The notice is only reached here when it is removed. Reclaim focus that the removed button left
			// behind, never from another control or dialog.
			const active = document.activeElement;
			if (active === null || active === document.body) focusTargetRef?.current?.focus();
		},
		[focusTargetRef]
	);

	const retry = async () => {
		if (retrying) return;
		retryOwnsFocusRef.current = true;
		setRetrying(true);
		try {
			await onRetry();
		} finally {
			setRetrying(false);
		}
	};

	return (
		<Alert mb="md" color="yellow" variant="light" role="alert" title={title}>
			<Stack
				gap="xs"
				align="flex-start"
				onFocus={() => {
					retryOwnsFocusRef.current = true;
				}}
				onBlur={(event) => {
					if (event.relatedTarget !== null) retryOwnsFocusRef.current = false;
				}}
			>
				<span>{message}</span>
				<AppButton
					type="button"
					tone="secondary"
					size="xs"
					onClick={retry}
					aria-disabled={retrying}
					data-disabled={retrying || undefined}
				>
					{t("common.retry")}
				</AppButton>
			</Stack>
		</Alert>
	);
}
