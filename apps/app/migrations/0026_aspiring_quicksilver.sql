CREATE TABLE `staff_prefs` (
	`user_id` text PRIMARY KEY NOT NULL,
	`school_id` text NOT NULL,
	`briefing` integer DEFAULT true NOT NULL,
	`briefing_at` text DEFAULT '07:30' NOT NULL,
	`updated_at` integer NOT NULL
);
