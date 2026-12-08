CREATE TABLE `doubt_groups` (
	`id` text PRIMARY KEY NOT NULL,
	`school_id` text NOT NULL,
	`class_id` text NOT NULL,
	`assignment_id` text,
	`title` text NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `doubt_messages` (
	`id` text PRIMARY KEY NOT NULL,
	`school_id` text NOT NULL,
	`doubt_id` text NOT NULL,
	`author_id` text NOT NULL,
	`body` text NOT NULL,
	`file_key` text,
	`internal` integer DEFAULT false NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `dm_doubt` ON `doubt_messages` (`doubt_id`);--> statement-breakpoint
CREATE TABLE `doubts` (
	`id` text PRIMARY KEY NOT NULL,
	`school_id` text NOT NULL,
	`class_id` text NOT NULL,
	`student_id` text NOT NULL,
	`assignment_id` text,
	`question_ref` text,
	`document_id` text,
	`chapter_ref` text,
	`state` text DEFAULT 'open' NOT NULL,
	`scheduled_for` text,
	`scheduled_lesson_id` text,
	`group_id` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `doubts_class_state` ON `doubts` (`school_id`,`class_id`,`state`);--> statement-breakpoint
CREATE INDEX `doubts_student` ON `doubts` (`school_id`,`student_id`);--> statement-breakpoint
ALTER TABLE `work_items` ADD `blocked_doubt_id` text;