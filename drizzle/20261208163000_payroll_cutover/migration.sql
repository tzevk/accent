-- Payroll agreed-pay cutover month (#486 story 12, ADR-0039).
--
-- `payroll_cutover` is the one explicit boundary where payroll stops pricing
-- from CTC × Logged Hours and starts requiring reviewed agreed terms on the
-- covering Salary Profile. `cutover_month` NULL means the new rules are not
-- enabled at all: every month keeps the historical formula, so no past month is
-- repriced and no term is guessed from legacy labels.
--
-- The singleton row is created here so reads can lock one known row. A change
-- requires a reason and names the User Account that reviewed it; the append-only
-- history keeps the superseded boundary after a later correction.
CREATE TABLE IF NOT EXISTS `payroll_cutover` (
  `id` tinyint(4) NOT NULL DEFAULT 1,
  `cutover_month` date DEFAULT NULL
    COMMENT 'First payroll month priced from reviewed agreed terms; NULL = not enabled',
  `reviewed_by` int(11) DEFAULT NULL
    COMMENT 'User Account that last selected or cleared the cutover month',
  `reviewed_at` datetime DEFAULT NULL
    COMMENT 'UTC time the current boundary was reviewed',
  `reason` text DEFAULT NULL
    COMMENT 'Reviewer reason for the current boundary',
  `created_at` timestamp NULL DEFAULT current_timestamp(),
  `updated_at` timestamp NULL DEFAULT current_timestamp() ON UPDATE current_timestamp(),
  PRIMARY KEY (`id`),
  CONSTRAINT `chk_payroll_cutover_single` CHECK (`id` = 1),
  CONSTRAINT `payroll_cutover_reviewed_by_fk`
    FOREIGN KEY (`reviewed_by`) REFERENCES `users` (`id`) ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
--> statement-breakpoint

INSERT INTO `payroll_cutover` (`id`)
VALUES (1);
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS `payroll_cutover_history` (
  `id` int(11) NOT NULL AUTO_INCREMENT,
  `previous_month` date DEFAULT NULL
    COMMENT 'Cutover month before this review; NULL was not enabled',
  `cutover_month` date DEFAULT NULL
    COMMENT 'Cutover month recorded by this review; NULL clears it',
  `reason` text NOT NULL,
  `reviewed_by` int(11) NOT NULL,
  `reviewed_at` datetime NOT NULL,
  `created_at` timestamp NULL DEFAULT current_timestamp(),
  PRIMARY KEY (`id`),
  KEY `idx_payroll_cutover_history_reviewed_at` (`reviewed_at`),
  CONSTRAINT `payroll_cutover_history_reviewed_by_fk`
    FOREIGN KEY (`reviewed_by`) REFERENCES `users` (`id`) ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
