-- Custom SQL migration file, put your code below! --
CREATE TABLE `employee_timesheet_submissions` (
  `id` varchar(36) NOT NULL,
  `employee_id` int(11) NOT NULL,
  `month` char(7) NOT NULL,
  `version` int unsigned NOT NULL,
  `payable_hours` decimal(16,9) unsigned NOT NULL,
  `revision` char(64) NOT NULL,
  `evidence` longtext CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
  `submitted_by` int(11) NOT NULL,
  `submitted_at_ms` bigint unsigned NOT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `idx_employee_timesheet_version` (`employee_id`, `month`, `version`),
  KEY `idx_timesheet_submission_month` (`month`),
  CONSTRAINT `timesheet_submission_evidence_json` CHECK (JSON_VALID(`evidence`)),
  CONSTRAINT `timesheet_submission_month` CHECK (`month` REGEXP '^[1-9][0-9]{3}-(0[1-9]|1[0-2])$'),
  CONSTRAINT `timesheet_submission_version` CHECK (`version` > 0),
  CONSTRAINT `timesheet_submission_employee_fk`
    FOREIGN KEY (`employee_id`) REFERENCES `employees` (`id`)
    ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT `timesheet_submission_user_fk`
    FOREIGN KEY (`submitted_by`) REFERENCES `users` (`id`)
    ON DELETE RESTRICT ON UPDATE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
