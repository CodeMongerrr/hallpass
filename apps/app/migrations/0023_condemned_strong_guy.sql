CREATE TABLE `test_attempts` (
	`id` text PRIMARY KEY NOT NULL,
	`school_id` text NOT NULL,
	`paper_id` text NOT NULL,
	`student_id` text NOT NULL,
	`work_item_id` text NOT NULL,
	`paper_version` integer NOT NULL,
	`started_at` integer NOT NULL,
	`deadline_at` integer NOT NULL,
	`state` text NOT NULL,
	`answers` text NOT NULL,
	`events` text NOT NULL,
	`submitted_at` integer,
	`version` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `test_attempts_paper_student` ON `test_attempts` (`paper_id`,`student_id`);--> statement-breakpoint
CREATE INDEX `test_attempts_school` ON `test_attempts` (`school_id`);