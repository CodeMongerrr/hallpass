ALTER TABLE `policies` ADD `duty_start` text DEFAULT '07:30' NOT NULL;--> statement-breakpoint
ALTER TABLE `policies` ADD `duty_end` text DEFAULT '15:30' NOT NULL;--> statement-breakpoint
ALTER TABLE `users` ADD `location_opt_in` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `users` ADD `location_notice_at` integer;