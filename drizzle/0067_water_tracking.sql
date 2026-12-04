CREATE TABLE `nutrition_water_log` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`fuel_date` text NOT NULL,
	`amount_ml` integer NOT NULL,
	`occurred_at` integer NOT NULL,
	`source` text NOT NULL,
	`idempotency_key` text,
	`health_sync_id` text,
	`health_sync_version` integer,
	`consent_id` text,
	`voided_at` integer,
	`created_at` integer DEFAULT (unixepoch()) NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`consent_id`) REFERENCES `nutrition_consent`(`id`) ON UPDATE no action ON DELETE restrict,
	CONSTRAINT "nutrition_water_log_amount_range" CHECK("nutrition_water_log"."amount_ml" BETWEEN 1 AND 5000)
);
--> statement-breakpoint
CREATE INDEX `nutrition_water_log_user_day_live_idx` ON `nutrition_water_log` (`user_id`,`fuel_date`,`amount_ml`) WHERE "nutrition_water_log"."voided_at" IS NULL;--> statement-breakpoint
CREATE INDEX `nutrition_water_log_user_created_idx` ON `nutrition_water_log` (`user_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `nutrition_water_log_occurred_idx` ON `nutrition_water_log` (`occurred_at`);--> statement-breakpoint
CREATE UNIQUE INDEX `nutrition_water_log_user_idem_uidx` ON `nutrition_water_log` (`user_id`,`idempotency_key`) WHERE "nutrition_water_log"."idempotency_key" IS NOT NULL;--> statement-breakpoint
ALTER TABLE `nutrition_goal` ADD `water_ml` integer;