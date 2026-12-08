CREATE TABLE `briefs` (
	`id` text PRIMARY KEY NOT NULL,
	`school_id` text NOT NULL,
	`class_id` text NOT NULL,
	`author_id` text NOT NULL,
	`document_id` text,
	`pasted_text` text,
	`state` text DEFAULT 'reading' NOT NULL,
	`failure` text,
	`parsed` text,
	`ambiguities` text,
	`values` text DEFAULT '{}' NOT NULL,
	`version` integer DEFAULT 1 NOT NULL,
	`assignment_id` text,
	`read_started_at` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `briefs_class_state` ON `briefs` (`school_id`,`class_id`,`state`);