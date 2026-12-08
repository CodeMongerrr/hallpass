CREATE TABLE `coordinator_scopes` (
	`school_id` text NOT NULL,
	`user_id` text NOT NULL,
	`grade_id` text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `cs_pk` ON `coordinator_scopes` (`user_id`,`grade_id`);