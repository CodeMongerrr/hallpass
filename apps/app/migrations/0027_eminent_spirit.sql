CREATE TABLE `family_digests` (
	`id` text PRIMARY KEY NOT NULL,
	`school_id` text NOT NULL,
	`guardian_id` text NOT NULL,
	`student_id` text NOT NULL,
	`week_of` text NOT NULL,
	`text` text NOT NULL,
	`language` text NOT NULL,
	`source` text NOT NULL,
	`note` text,
	`todo` text NOT NULL,
	`created_at` integer NOT NULL,
	`seen_at` integer
);
--> statement-breakpoint
CREATE UNIQUE INDEX `fd_once` ON `family_digests` (`guardian_id`,`student_id`,`week_of`);--> statement-breakpoint
CREATE INDEX `fd_guardian` ON `family_digests` (`school_id`,`guardian_id`);--> statement-breakpoint
CREATE TABLE `guardian_prefs` (
	`user_id` text PRIMARY KEY NOT NULL,
	`school_id` text NOT NULL,
	`digest` text DEFAULT 'weekly' NOT NULL,
	`updated_at` integer NOT NULL
);
