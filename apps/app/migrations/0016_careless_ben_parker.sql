CREATE TABLE `lessons` (
	`id` text PRIMARY KEY NOT NULL,
	`school_id` text NOT NULL,
	`class_id` text NOT NULL,
	`slot_id` text NOT NULL,
	`date` text NOT NULL,
	`teacher_id` text NOT NULL,
	`status` text DEFAULT 'planned' NOT NULL,
	`topic` text,
	`notes_document_id` text,
	`asked_at` integer,
	`answered_at` integer,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `lessons_slot_date` ON `lessons` (`slot_id`,`date`);--> statement-breakpoint
CREATE INDEX `lessons_class_date` ON `lessons` (`school_id`,`class_id`,`date`);