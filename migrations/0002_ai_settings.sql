CREATE TABLE IF NOT EXISTS `ai_settings` (
	`id` integer PRIMARY KEY NOT NULL CHECK (`id` = 1),
	`enabled` integer DEFAULT 0 NOT NULL,
	`base_url` text DEFAULT 'http://localhost:11434/v1' NOT NULL,
	`model` text DEFAULT '' NOT NULL,
	`created_at` integer DEFAULT (unixepoch()) NOT NULL,
	`updated_at` integer DEFAULT (unixepoch()) NOT NULL
);

INSERT OR IGNORE INTO `ai_settings` (`id`) VALUES (1);
