-- Client Deployments (#519, ADR 0041): one client project per employee per
-- work month, with a separate monthly report row per deployment month.
--
-- A deployment stores its start month and optional end month as first-of-month
-- dates. A report stores the explicit work year/month, the client hours for
-- that month (an explicit 0 is a recorded zero, never a missing report), a
-- revision that increments on every hours edit, and the HR confirmation
-- evidence. Editing hours clears the confirmation, so an open edit always
-- needs fresh HR confirmation before payroll (#520) or billing (#521) use.
--
-- `project_id` deliberately has no foreign key: the projects table has two
-- observed key layouts (`project_id` baseline primary key, runtime `id`), so
-- the stored value is the canonical numeric project row key resolved by the
-- route. Referential integrity for the project is proven in the writing
-- transaction; employee, deployment and user references are real foreign keys.
CREATE TABLE `client_deployments` (
  `id` int(11) NOT NULL AUTO_INCREMENT,
  `employee_id` int(11) NOT NULL,
  `project_id` int(11) NOT NULL,
  `start_month` date NOT NULL COMMENT 'First deployment month (YYYY-MM-01)',
  `end_month` date DEFAULT NULL COMMENT 'Last deployment month (YYYY-MM-01), NULL = open-ended',
  `created_by` int(11) NOT NULL,
  `isDelete` tinyint(1) NOT NULL DEFAULT 0,
  `created_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  KEY `idx_client_deployments_employee` (`employee_id`, `start_month`, `end_month`, `isDelete`),
  KEY `idx_client_deployments_project` (`project_id`, `isDelete`),
  CONSTRAINT `client_deployments_employee_fk`
    FOREIGN KEY (`employee_id`) REFERENCES `employees` (`id`)
    ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT `client_deployments_creator_fk`
    FOREIGN KEY (`created_by`) REFERENCES `users` (`id`)
    ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT `client_deployments_range_chk`
    CHECK (`end_month` IS NULL OR `end_month` >= `start_month`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
--> statement-breakpoint
CREATE TABLE `client_deployment_reports` (
  `id` int(11) NOT NULL AUTO_INCREMENT,
  `deployment_id` int(11) NOT NULL,
  `employee_id` int(11) NOT NULL,
  `project_id` int(11) NOT NULL,
  `work_year` int(11) NOT NULL,
  `work_month` int(11) NOT NULL,
  `month` date NOT NULL COMMENT 'Work month (YYYY-MM-01), same value as work_year/work_month',
  `hours` decimal(12,2) NOT NULL COMMENT 'Client hours for the month; explicit 0 is a recorded zero',
  `revision` int(11) NOT NULL DEFAULT 1 COMMENT 'Increments on every hours edit; confirmation evidence is per revision',
  `entered_by` int(11) NOT NULL,
  `entered_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `confirmed_by` int(11) DEFAULT NULL,
  `confirmed_at` timestamp NULL DEFAULT NULL,
  `isDelete` tinyint(1) NOT NULL DEFAULT 0,
  `created_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_client_report_deployment_month` (`deployment_id`, `work_year`, `work_month`, `isDelete`),
  UNIQUE KEY `uk_client_report_employee_month` (`employee_id`, `work_year`, `work_month`, `isDelete`),
  KEY `idx_client_reports_project_month` (`project_id`, `work_year`, `work_month`),
  CONSTRAINT `client_deployment_reports_deployment_fk`
    FOREIGN KEY (`deployment_id`) REFERENCES `client_deployments` (`id`)
    ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT `client_deployment_reports_employee_fk`
    FOREIGN KEY (`employee_id`) REFERENCES `employees` (`id`)
    ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT `client_deployment_reports_entered_by_fk`
    FOREIGN KEY (`entered_by`) REFERENCES `users` (`id`)
    ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT `client_deployment_reports_confirmed_by_fk`
    FOREIGN KEY (`confirmed_by`) REFERENCES `users` (`id`)
    ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT `client_deployment_reports_month_chk`
    CHECK (`work_month` BETWEEN 1 AND 12 AND `work_year` BETWEEN 2000 AND 2100),
  CONSTRAINT `client_deployment_reports_hours_chk`
    CHECK (`hours` >= 0),
  CONSTRAINT `client_deployment_reports_revision_chk`
    CHECK (`revision` >= 1)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
