CREATE TABLE `idempotency_keys` (
	`scope` text NOT NULL,
	`route` text NOT NULL,
	`key` text NOT NULL,
	`body_hash` text NOT NULL,
	`token` text NOT NULL,
	`status` integer,
	`content_type` text,
	`response` text,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `idem_pk` ON `idempotency_keys` (`scope`,`route`,`key`);--> statement-breakpoint
CREATE INDEX `idem_created` ON `idempotency_keys` (`created_at`);