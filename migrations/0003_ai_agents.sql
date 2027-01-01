CREATE TABLE IF NOT EXISTS `receipts` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`filename` text NOT NULL,
	`file_path` text NOT NULL,
	`mime_type` text NOT NULL,
	`file_size` integer NOT NULL,
	`status` text DEFAULT 'uploaded' NOT NULL,
	`extracted_json` text,
	`matches_json` text,
	`matched_transaction_id` integer,
	`error` text,
	`created_at` integer DEFAULT (unixepoch()) NOT NULL,
	`updated_at` integer DEFAULT (unixepoch()) NOT NULL,
	FOREIGN KEY (`matched_transaction_id`) REFERENCES `transactions`(`id`) ON UPDATE no action ON DELETE set null
);

CREATE INDEX IF NOT EXISTS `receipts_status_idx` ON `receipts` (`status`);
CREATE INDEX IF NOT EXISTS `receipts_matched_transaction_id_idx` ON `receipts` (`matched_transaction_id`);

CREATE TABLE IF NOT EXISTS `ai_transaction_analyses` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`transaction_id` integer NOT NULL UNIQUE,
	`status` text DEFAULT 'pending' NOT NULL,
	`suggestions_json` text,
	`model` text,
	`error` text,
	`attempts` integer DEFAULT 0 NOT NULL,
	`processing_started_at` integer,
	`next_attempt_at` integer,
	`created_at` integer DEFAULT (unixepoch()) NOT NULL,
	`updated_at` integer DEFAULT (unixepoch()) NOT NULL,
	FOREIGN KEY (`transaction_id`) REFERENCES `transactions`(`id`) ON UPDATE no action ON DELETE cascade
);

CREATE INDEX IF NOT EXISTS `ai_transaction_analyses_status_idx` ON `ai_transaction_analyses` (`status`);
CREATE INDEX IF NOT EXISTS `ai_transaction_analyses_next_attempt_at_idx` ON `ai_transaction_analyses` (`next_attempt_at`);

CREATE TABLE IF NOT EXISTS `transaction_links` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`transaction_id` integer NOT NULL,
	`related_transaction_id` integer NOT NULL,
	`relationship` text NOT NULL,
	`source` text DEFAULT 'ai' NOT NULL,
	`created_at` integer DEFAULT (unixepoch()) NOT NULL,
	`updated_at` integer DEFAULT (unixepoch()) NOT NULL,
	FOREIGN KEY (`transaction_id`) REFERENCES `transactions`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`related_transaction_id`) REFERENCES `transactions`(`id`) ON UPDATE no action ON DELETE cascade,
	CHECK (`transaction_id` != `related_transaction_id`),
	UNIQUE (`transaction_id`, `related_transaction_id`, `relationship`)
);

CREATE INDEX IF NOT EXISTS `transaction_links_transaction_id_idx` ON `transaction_links` (`transaction_id`);
CREATE INDEX IF NOT EXISTS `transaction_links_related_transaction_id_idx` ON `transaction_links` (`related_transaction_id`);
