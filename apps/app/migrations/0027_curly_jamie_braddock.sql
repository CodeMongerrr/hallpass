CREATE TABLE `data_jobs` (
	`id` text PRIMARY KEY NOT NULL,
	`school_id` text NOT NULL,
	`kind` text NOT NULL,
	`state` text DEFAULT 'previewed' NOT NULL,
	`scope` text NOT NULL,
	`plan` text NOT NULL,
	`result` text,
	`file_key` text,
	`requested_by` text NOT NULL,
	`run_by` text,
	`created_at` integer NOT NULL,
	`ran_at` integer,
	`expires_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `data_jobs_school` ON `data_jobs` (`school_id`,`created_at`);--> statement-breakpoint
CREATE TABLE `retention_holds` (
	`id` text PRIMARY KEY NOT NULL,
	`school_id` text NOT NULL,
	`category` text NOT NULL,
	`reason` text NOT NULL,
	`created_by` text NOT NULL,
	`created_at` integer NOT NULL,
	`released_at` integer
);
--> statement-breakpoint
CREATE INDEX `retention_holds_school` ON `retention_holds` (`school_id`,`category`);