CREATE TABLE `attendance` (
	`id` text PRIMARY KEY NOT NULL,
	`school_id` text NOT NULL,
	`subject_kind` text NOT NULL,
	`subject_id` text NOT NULL,
	`class_id` text,
	`date` text NOT NULL,
	`status` text NOT NULL,
	`note` text,
	`marked_by` text NOT NULL,
	`source` text NOT NULL,
	`supersedes_id` text,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `att_subject_date` ON `attendance` (`school_id`,`subject_kind`,`subject_id`,`date`);--> statement-breakpoint
CREATE INDEX `att_school_date` ON `attendance` (`school_id`,`date`);--> statement-breakpoint
CREATE UNIQUE INDEX `att_one_successor` ON `attendance` (`supersedes_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `att_one_first` ON `attendance` (`school_id`,`subject_kind`,`subject_id`,`date`) WHERE supersedes_id is null;--> statement-breakpoint
ALTER TABLE `policies` ADD `attendance_min_percent` integer DEFAULT 75 NOT NULL;--> statement-breakpoint
ALTER TABLE `policies` ADD `attendance_window_days` integer DEFAULT 30 NOT NULL;--> statement-breakpoint
ALTER TABLE `policies` ADD `attendance_absent_streak` integer DEFAULT 3 NOT NULL;--> statement-breakpoint
ALTER TABLE `policies` ADD `lesson_prompt_minutes` integer DEFAULT 5 NOT NULL;--> statement-breakpoint
ALTER TABLE `policies` ADD `parent_languages` text DEFAULT '["en","hi"]' NOT NULL;--> statement-breakpoint
ALTER TABLE `policies` ADD `ai_daily_cap_usd` real DEFAULT 1 NOT NULL;