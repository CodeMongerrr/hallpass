CREATE TABLE `translation_cache` (
	`text_hash` text NOT NULL,
	`lang` text NOT NULL,
	`text` text NOT NULL,
	`model` text NOT NULL,
	`prompt_version` text NOT NULL,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`text_hash`, `lang`, `prompt_version`)
);
