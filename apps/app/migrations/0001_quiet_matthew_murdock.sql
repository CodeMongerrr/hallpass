PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_outbox` (
	`id` text PRIMARY KEY NOT NULL,
	`idem_key` text NOT NULL,
	`school_id` text,
	`correlation_id` text NOT NULL,
	`channel` text NOT NULL,
	`chat_id` text NOT NULL,
	`topic_id` text,
	`payload` text NOT NULL,
	`status` text DEFAULT 'pending' NOT NULL,
	`provider_message_id` text,
	`attempts` integer DEFAULT 0 NOT NULL,
	`error` text,
	`not_before` integer,
	`locked_until` integer,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
INSERT INTO `__new_outbox`("id", "idem_key", "school_id", "correlation_id", "channel", "chat_id", "topic_id", "payload", "status", "provider_message_id", "attempts", "error", "not_before", "locked_until", "created_at") SELECT "id", "idem_key", "school_id", "correlation_id", "channel", "chat_id", "topic_id", "payload", "status", "provider_message_id", "attempts", "error", "not_before", NULL, "created_at" FROM `outbox`;--> statement-breakpoint
DROP TABLE `outbox`;--> statement-breakpoint
ALTER TABLE `__new_outbox` RENAME TO `outbox`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE UNIQUE INDEX `outbox_idem` ON `outbox` (`idem_key`);--> statement-breakpoint
CREATE INDEX `outbox_status` ON `outbox` (`status`,`not_before`);--> statement-breakpoint
ALTER TABLE `inbound_messages` ADD `meta` text;--> statement-breakpoint
ALTER TABLE `inbound_messages` ADD `locked_until` integer;