CREATE TABLE `test_papers` (
	`id` text PRIMARY KEY NOT NULL,
	`school_id` text NOT NULL,
	`class_id` text NOT NULL,
	`title` text NOT NULL,
	`subject` text,
	`duration_min` integer NOT NULL,
	`total_marks` integer NOT NULL,
	`questions` text NOT NULL,
	`state` text NOT NULL,
	`version` integer NOT NULL,
	`assignment_id` text,
	`created_by` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `test_papers_school_class` ON `test_papers` (`school_id`,`class_id`);