CREATE TABLE `test_answers` (
	`school_id` text NOT NULL,
	`work_item_id` text NOT NULL,
	`question_id` text NOT NULL,
	`answer` text NOT NULL,
	`saved_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `ta_pk` ON `test_answers` (`work_item_id`,`question_id`);--> statement-breakpoint
CREATE TABLE `test_questions` (
	`id` text PRIMARY KEY NOT NULL,
	`school_id` text NOT NULL,
	`assignment_id` text NOT NULL,
	`position` integer NOT NULL,
	`type` text NOT NULL,
	`prompt` text NOT NULL,
	`options` text,
	`answer` text,
	`marks` real NOT NULL,
	`rationale` text,
	`source_ref` text,
	`difficulty` text,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `tq_assignment` ON `test_questions` (`assignment_id`,`position`);--> statement-breakpoint
ALTER TABLE `assignments` ADD `kind` text DEFAULT 'task' NOT NULL;--> statement-breakpoint
ALTER TABLE `assignments` ADD `test_config` text;