ALTER TABLE `ai_transaction_analyses` ADD COLUMN `approved_at` integer;

CREATE INDEX IF NOT EXISTS `ai_transaction_analyses_approved_at_idx`
	ON `ai_transaction_analyses` (`approved_at`);
