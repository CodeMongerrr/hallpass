CREATE TABLE `document_extracts` (
	`document_id` text PRIMARY KEY NOT NULL,
	`school_id` text NOT NULL,
	`sha256` text NOT NULL,
	`markdown_key` text NOT NULL,
	`sections` text NOT NULL,
	`extractor_version` text NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `doc_extracts_sha` ON `document_extracts` (`school_id`,`sha256`);