ALTER TABLE `refill_history` ADD `idempotency_key_hash` text(64);--> statement-breakpoint
ALTER TABLE `refill_history` ADD `request_fingerprint` text(64);--> statement-breakpoint
ALTER TABLE `refill_history` ADD `idempotency_response` text;--> statement-breakpoint
CREATE UNIQUE INDEX `refill_history_owner_medication_key_unique` ON `refill_history` (`user_id`,`medication_id`,`idempotency_key_hash`) WHERE "refill_history"."idempotency_key_hash" IS NOT NULL;
