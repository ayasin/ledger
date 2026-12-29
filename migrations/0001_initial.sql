CREATE TABLE IF NOT EXISTS `accounts` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`code` text NOT NULL,
	`name` text NOT NULL,
	`type` text NOT NULL,
	`description` text,
	`parent_id` integer,
	`currency` text DEFAULT 'USD' NOT NULL,
	`status` text DEFAULT 'active' NOT NULL,
	`created_at` integer DEFAULT (unixepoch()) NOT NULL,
	`updated_at` integer DEFAULT (unixepoch()) NOT NULL,
	FOREIGN KEY (`parent_id`) REFERENCES `accounts`(`id`) ON UPDATE no action ON DELETE set null
);

CREATE UNIQUE INDEX IF NOT EXISTS `accounts_code_unique` ON `accounts` (`code`);
CREATE INDEX IF NOT EXISTS `accounts_type_idx` ON `accounts` (`type`);
CREATE INDEX IF NOT EXISTS `accounts_status_idx` ON `accounts` (`status`);
CREATE INDEX IF NOT EXISTS `accounts_parent_id_idx` ON `accounts` (`parent_id`);

CREATE TABLE IF NOT EXISTS `attachments` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`transaction_id` integer NOT NULL,
	`filename` text NOT NULL,
	`file_path` text NOT NULL,
	`file_size` integer NOT NULL,
	`mime_type` text NOT NULL,
	`description` text,
	`created_at` integer DEFAULT (unixepoch()) NOT NULL,
	`updated_at` integer DEFAULT (unixepoch()) NOT NULL,
	FOREIGN KEY (`transaction_id`) REFERENCES `transactions`(`id`) ON UPDATE no action ON DELETE cascade
);

CREATE INDEX IF NOT EXISTS `attachments_transaction_id_idx` ON `attachments` (`transaction_id`);

CREATE TABLE IF NOT EXISTS `categories` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`name` text NOT NULL,
	`description` text,
	`type` text,
	`parent_id` integer,
	`color` text,
	`budget_amount_cents` integer,
	`status` text DEFAULT 'active' NOT NULL,
	`created_at` integer DEFAULT (unixepoch()) NOT NULL,
	`updated_at` integer DEFAULT (unixepoch()) NOT NULL,
	FOREIGN KEY (`parent_id`) REFERENCES `categories`(`id`) ON UPDATE no action ON DELETE set null
);

CREATE INDEX IF NOT EXISTS `categories_type_idx` ON `categories` (`type`);
CREATE INDEX IF NOT EXISTS `categories_parent_id_idx` ON `categories` (`parent_id`);

CREATE TABLE IF NOT EXISTS `tags` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`name` text NOT NULL,
	`color` text,
	`created_at` integer DEFAULT (unixepoch()) NOT NULL,
	`updated_at` integer DEFAULT (unixepoch()) NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS `tags_name_unique` ON `tags` (`name`);

CREATE TABLE IF NOT EXISTS `transaction_lines` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`transaction_id` integer NOT NULL,
	`category_id` integer,
	`description` text,
	`amount_cents` integer NOT NULL,
	`original_amount_cents` integer,
	`original_currency` text,
	`exchange_rate_thousandths` integer,
	`created_at` integer DEFAULT (unixepoch()) NOT NULL,
	`updated_at` integer DEFAULT (unixepoch()) NOT NULL,
	FOREIGN KEY (`transaction_id`) REFERENCES `transactions`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`category_id`) REFERENCES `categories`(`id`) ON UPDATE no action ON DELETE set null
);

CREATE INDEX IF NOT EXISTS `transaction_lines_transaction_id_idx` ON `transaction_lines` (`transaction_id`);
CREATE INDEX IF NOT EXISTS `transaction_lines_category_id_idx` ON `transaction_lines` (`category_id`);

CREATE TABLE IF NOT EXISTS `transaction_tags` (
	`transaction_id` integer NOT NULL,
	`tag_id` integer NOT NULL,
	`created_at` integer DEFAULT (unixepoch()) NOT NULL,
	FOREIGN KEY (`transaction_id`) REFERENCES `transactions`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`tag_id`) REFERENCES `tags`(`id`) ON UPDATE no action ON DELETE cascade
);

CREATE INDEX IF NOT EXISTS `transaction_tags_transaction_id_idx` ON `transaction_tags` (`transaction_id`);
CREATE INDEX IF NOT EXISTS `transaction_tags_tag_id_idx` ON `transaction_tags` (`tag_id`);

CREATE TABLE IF NOT EXISTS `transactions` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`transaction_date` integer NOT NULL,
	`posting_date` integer,
	`account_id` integer NOT NULL,
	`counterparty` text,
	`total_cents` integer NOT NULL,
	`receipt_currency` text,
	`receipt_total_cents` integer,
	`exchange_rate_thousandths` integer,
	`reference` text,
	`memo` text,
	`status` text DEFAULT 'draft' NOT NULL,
	`created_at` integer DEFAULT (unixepoch()) NOT NULL,
	`updated_at` integer DEFAULT (unixepoch()) NOT NULL,
	FOREIGN KEY (`account_id`) REFERENCES `accounts`(`id`) ON UPDATE no action ON DELETE restrict
);

CREATE INDEX IF NOT EXISTS `transactions_transaction_date_idx` ON `transactions` (`transaction_date`);
CREATE INDEX IF NOT EXISTS `transactions_account_id_idx` ON `transactions` (`account_id`);
CREATE INDEX IF NOT EXISTS `transactions_status_idx` ON `transactions` (`status`);
CREATE INDEX IF NOT EXISTS `transactions_reference_idx` ON `transactions` (`reference`);

CREATE TABLE IF NOT EXISTS `users` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`email` text NOT NULL,
	`password_hash` text NOT NULL,
	`name` text NOT NULL,
	`is_active` integer DEFAULT true NOT NULL,
	`created_at` integer DEFAULT (unixepoch()) NOT NULL,
	`updated_at` integer DEFAULT (unixepoch()) NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS `users_email_unique` ON `users` (`email`);
CREATE INDEX IF NOT EXISTS `users_email_idx` ON `users` (`email`);
