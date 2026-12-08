CREATE TABLE `room_changes` (
	`id` text PRIMARY KEY NOT NULL,
	`school_id` text NOT NULL,
	`slot_id` text NOT NULL,
	`date` text NOT NULL,
	`room_id` text NOT NULL,
	`created_by` text NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `room_change_slot_date` ON `room_changes` (`slot_id`,`date`);