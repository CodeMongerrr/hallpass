CREATE TABLE `discord_guilds` (
	`guild_id` text PRIMARY KEY NOT NULL,
	`school_id` text NOT NULL,
	`layout` text NOT NULL,
	`linked_by` text NOT NULL,
	`created_at` integer NOT NULL,
	`synced_at` integer
);
--> statement-breakpoint
CREATE INDEX `discord_guilds_school` ON `discord_guilds` (`school_id`);