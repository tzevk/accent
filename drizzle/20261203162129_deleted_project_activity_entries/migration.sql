-- Retain deleted entries without exposing them in active work and reports.
-- No foreign keys: removing an assignment, account, or Project must not
-- remove the retained evidence.
CREATE TABLE IF NOT EXISTS `deleted_project_activity_entries` (
  `id` varchar(36) NOT NULL,
  `kind` enum('work_period', 'legacy_daily_entry') NOT NULL,
  `assignment_id` varchar(36) NOT NULL,
  `project_id` int(11) NOT NULL,
  `user_id` int(11) NOT NULL,
  `employee_id` int(11) DEFAULT NULL,
  `deleted_by` int(11) NOT NULL,
  `deleted_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `payload` longtext CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
  PRIMARY KEY (`id`),
  KEY `idx_deleted_project_activity_assignment` (`assignment_id`),
  CONSTRAINT `deleted_project_activity_payload_json` CHECK (JSON_VALID(`payload`))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;