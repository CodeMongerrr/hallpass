CREATE TABLE `assignment_insights` (
	`assignment_id` text PRIMARY KEY NOT NULL,
	`school_id` text NOT NULL,
	`evidence_hash` text NOT NULL,
	`evidence_count` integer NOT NULL,
	`payload` text NOT NULL,
	`model` text NOT NULL,
	`prompt_version` text NOT NULL,
	`cost_usd` real,
	`generated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `assignment_insights_school` ON `assignment_insights` (`school_id`);--> statement-breakpoint
ALTER TABLE `ai_runs` ADD `cache_hit` integer DEFAULT false NOT NULL;