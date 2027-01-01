CREATE TABLE IF NOT EXISTS `receipt_items` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`receipt_id` integer NOT NULL,
	`item_index` integer NOT NULL,
	`extracted_json` text,
	`matches_json` text,
	`matched_transaction_id` integer,
	`status` text DEFAULT 'pending' NOT NULL,
	`created_at` integer DEFAULT (unixepoch()) NOT NULL,
	`updated_at` integer DEFAULT (unixepoch()) NOT NULL,
	FOREIGN KEY (`receipt_id`) REFERENCES `receipts`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`matched_transaction_id`) REFERENCES `transactions`(`id`) ON UPDATE no action ON DELETE set null
);

CREATE INDEX IF NOT EXISTS `receipt_items_receipt_id_idx` ON `receipt_items` (`receipt_id`);
CREATE INDEX IF NOT EXISTS `receipt_items_matched_transaction_id_idx` ON `receipt_items` (`matched_transaction_id`);

-- Backfill legacy single-receipt analyses into receipt_items.
INSERT INTO `receipt_items` (`receipt_id`, `item_index`, `extracted_json`, `matches_json`, `matched_transaction_id`, `status`)
SELECT
	`id`,
	0,
	`extracted_json`,
	`matches_json`,
	`matched_transaction_id`,
	CASE WHEN `status` = 'confirmed' OR `matched_transaction_id` IS NOT NULL THEN 'confirmed' ELSE 'pending' END
FROM `receipts`
WHERE `extracted_json` IS NOT NULL
   OR `matches_json` IS NOT NULL
   OR `matched_transaction_id` IS NOT NULL;
