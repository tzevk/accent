-- Deputation Receipts (#522, ADR 0041): Finance records the full client
-- payment for one project and work month here, once billing for that month
-- is closed (`client_billing_closes`). The writing module
-- (`src/server/deputation-settlement.ts`) enforces that gate, appends each
-- receipt exactly once (unique per project/work month) and never edits or
-- deletes a recorded row: an exact retry returns the recorded receipt, a
-- different date or reference is refused. Recording a receipt makes the
-- matching finalized deputation slips eligible for the separate HR payout;
-- it never marks an employee payment paid. Partial receipts are out of
-- scope, so there is deliberately no amount column.
-- `project_id` deliberately has no foreign key (projects has two observed
-- key layouts; the stored value is the canonical numeric project row key
-- resolved by the route, as for `client_deployments`).
CREATE TABLE `client_payment_receipts` (
  `id` int(11) NOT NULL AUTO_INCREMENT,
  `project_id` int(11) NOT NULL COMMENT 'Canonical numeric projects row key, as stored on client_deployments',
  `work_year` int(11) NOT NULL,
  `work_month` int(11) NOT NULL,
  `month` date NOT NULL COMMENT 'Work month (YYYY-MM-01), same value as work_year/work_month',
  `close_id` int(11) DEFAULT NULL COMMENT 'Billing close this receipt was gated on; NULL only for legacy rows',
  `receipt_date` date NOT NULL COMMENT 'Full client payment date recorded by Finance',
  `reference` varchar(255) NOT NULL COMMENT 'Client payment reference for the full receipt',
  `recorded_by` int(11) NOT NULL,
  `recorded_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `isDelete` tinyint(1) NOT NULL DEFAULT 0,
  `created_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_client_payment_receipt_project_month` (`project_id`, `work_year`, `work_month`, `isDelete`),
  KEY `idx_client_payment_receipts_project_month` (`project_id`, `month`, `isDelete`),
  CONSTRAINT `client_payment_receipts_close_fk`
    FOREIGN KEY (`close_id`) REFERENCES `client_billing_closes` (`id`)
    ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT `client_payment_receipts_recorded_by_fk`
    FOREIGN KEY (`recorded_by`) REFERENCES `users` (`id`)
    ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT `client_payment_receipts_month_chk`
    CHECK (`work_month` BETWEEN 1 AND 12 AND `work_year` BETWEEN 2000 AND 2100)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
