-- HR payroll-time review: one current confirmation per employee/month/day.
-- A row records who confirmed attendance-fallback minutes or a genuine zero
-- for a day whose Timesheet Report time is not directly payable, the minutes
-- accepted, and a fingerprint of the inputs it was confirmed against. When
-- the underlying attendance/project inputs change, the fingerprint no longer
-- matches and the day needs review again (see src/server/payroll-time/).
CREATE TABLE `payroll_time_reviews` (
  `id` int(11) NOT NULL AUTO_INCREMENT,
  `employee_id` int(11) NOT NULL,
  `month` date NOT NULL,
  `work_date` date NOT NULL,
  `outcome` varchar(16) NOT NULL,
  `minutes` int(11) NOT NULL,
  `input_fingerprint` varchar(64) NOT NULL,
  `confirmed_by` int(11) NOT NULL,
  `confirmed_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `note` varchar(500) DEFAULT NULL,
  `created_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_payroll_time_review_day` (`employee_id`, `month`, `work_date`),
  KEY `idx_payroll_time_reviews_month` (`employee_id`, `month`),
  CONSTRAINT `payroll_time_reviews_employee_fk`
    FOREIGN KEY (`employee_id`) REFERENCES `employees` (`id`)
    ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT `payroll_time_reviews_confirmer_fk`
    FOREIGN KEY (`confirmed_by`) REFERENCES `users` (`id`)
    ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT `payroll_time_reviews_outcome_chk`
    CHECK (`outcome` IN ('fallback', 'zero')),
  CONSTRAINT `payroll_time_reviews_minutes_chk`
    CHECK (`minutes` >= 0)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
