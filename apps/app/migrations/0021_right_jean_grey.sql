CREATE TABLE `library_docs` (
	`id` text PRIMARY KEY NOT NULL,
	`school_id` text NOT NULL,
	`document_id` text NOT NULL,
	`series_id` text NOT NULL,
	`version` integer NOT NULL,
	`title` text NOT NULL,
	`kind` text NOT NULL,
	`audience` text NOT NULL,
	`class_id` text,
	`state` text NOT NULL,
	`created_by` text NOT NULL,
	`created_at` integer NOT NULL,
	`published_by` text,
	`published_at` integer
);
--> statement-breakpoint
CREATE INDEX `library_docs_school_state` ON `library_docs` (`school_id`,`state`);--> statement-breakpoint
CREATE UNIQUE INDEX `library_docs_series_version` ON `library_docs` (`series_id`,`version`);