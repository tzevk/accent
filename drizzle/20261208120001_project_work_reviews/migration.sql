-- A Project Lead may record optional evidence that they reviewed this
-- Project's work for one Employee and IST month. Rows are append-only review
-- versions: a correction or withdrawal inserts the next `version`, and the
-- highest version is current. The prior versions stay stored history.
--
-- The review is optional payroll evidence only. It stores no pay amount, no
-- Pay Basis, and no Payroll Slip link, and no payroll path requires a row.
CREATE TABLE `project_work_reviews` (
  `id` int(11) NOT NULL AUTO_INCREMENT,
  `project_id` int(11) NOT NULL,
  `employee_id` int(11) NOT NULL,
  `month` date NOT NULL COMMENT 'First day of the IST month reviewed',
  `version` int(11) NOT NULL COMMENT 'Append-only review version, starting at 1',
  `status` enum('reviewed','withdrawn') NOT NULL
    COMMENT 'reviewed = current Lead review; withdrawn = the prior review was withdrawn',
  `note` varchar(1000) DEFAULT NULL COMMENT 'Optional Lead note for this version',
  `reviewed_by` int(11) NOT NULL COMMENT 'User Account that recorded this version',
  `reviewed_at` datetime NOT NULL COMMENT 'UTC time this version was recorded',
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_project_work_review_version`
    (`project_id`,`employee_id`,`month`,`version`),
  KEY `idx_project_work_review_employee_month`
    (`employee_id`,`month`,`project_id`),
  KEY `idx_project_work_review_project_month` (`project_id`,`month`),
  CONSTRAINT `project_work_reviews_project_fk`
    FOREIGN KEY (`project_id`) REFERENCES `projects` (`project_id`)
    ON DELETE RESTRICT,
  CONSTRAINT `project_work_reviews_employee_fk`
    FOREIGN KEY (`employee_id`) REFERENCES `employees` (`id`)
    ON DELETE RESTRICT,
  CONSTRAINT `project_work_reviews_reviewer_fk`
    FOREIGN KEY (`reviewed_by`) REFERENCES `users` (`id`)
    ON DELETE RESTRICT,
  CONSTRAINT `project_work_reviews_month_first_day`
    CHECK (DAYOFMONTH(`month`) = 1),
  CONSTRAINT `project_work_reviews_version_positive`
    CHECK (`version` > 0)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  COMMENT='Append-only Project Lead review versions used as optional payroll evidence';
