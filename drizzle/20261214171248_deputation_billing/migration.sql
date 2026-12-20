-- Deputation Billing (#521, ADR 0041): dated Client Billing Rates per
-- deployment, plus an independent project/work-month billing close with its
-- frozen snapshot lines. Billing close never creates an invoice and never
-- depends on payroll finalization; either close freezes the shared
-- Client-Confirmed Hours, and rate revisions into closed periods are refused
-- by the writing module (`src/server/deputation-billing.ts`).
--
-- A rate row applies from its `effective_month` (first of month) until the
-- next dated rate for the same deployment. There is at most one row per
-- deployment per effective month; setting a rate for an existing effective
-- month revises that row. An explicit rate of 0 is a recorded zero rate —
-- a missing rate is the absence of any applicable row, never a zero.
-- `project_id` deliberately has no foreign key (projects has two observed
-- key layouts; the stored value is the canonical numeric project row key
-- resolved by the route, as for `client_deployments`).
CREATE TABLE `client_billing_rates` (
  `id` int(11) NOT NULL AUTO_INCREMENT,
  `deployment_id` int(11) NOT NULL,
  `employee_id` int(11) NOT NULL,
  `project_id` int(11) NOT NULL,
  `effective_month` date NOT NULL COMMENT 'First month this rate applies (YYYY-MM-01)',
  `rate` decimal(14,2) NOT NULL COMMENT 'Client hourly billing rate; explicit 0 is a recorded zero rate',
  `entered_by` int(11) NOT NULL,
  `entered_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `isDelete` tinyint(1) NOT NULL DEFAULT 0,
  `created_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_client_billing_rate_deployment_month` (`deployment_id`, `effective_month`, `isDelete`),
  KEY `idx_client_billing_rates_project` (`project_id`, `effective_month`, `isDelete`),
  KEY `idx_client_billing_rates_employee` (`employee_id`, `effective_month`, `isDelete`),
  CONSTRAINT `client_billing_rates_deployment_fk`
    FOREIGN KEY (`deployment_id`) REFERENCES `client_deployments` (`id`)
    ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT `client_billing_rates_employee_fk`
    FOREIGN KEY (`employee_id`) REFERENCES `employees` (`id`)
    ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT `client_billing_rates_entered_by_fk`
    FOREIGN KEY (`entered_by`) REFERENCES `users` (`id`)
    ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT `client_billing_rates_rate_chk`
    CHECK (`rate` >= 0)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
--> statement-breakpoint
-- One billing close per project and work month. The close freezes one
-- snapshot line per deployment below; later hours or rate changes never
-- rewrite it (corrections are manual adjustments, ADR 0041).
CREATE TABLE `client_billing_closes` (
  `id` int(11) NOT NULL AUTO_INCREMENT,
  `project_id` int(11) NOT NULL COMMENT 'Canonical numeric projects row key, as stored on client_deployments',
  `work_year` int(11) NOT NULL,
  `work_month` int(11) NOT NULL,
  `month` date NOT NULL COMMENT 'Work month (YYYY-MM-01), same value as work_year/work_month',
  `closed_by` int(11) NOT NULL,
  `closed_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `isDelete` tinyint(1) NOT NULL DEFAULT 0,
  `created_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_client_billing_close_project_month` (`project_id`, `work_year`, `work_month`, `isDelete`),
  KEY `idx_client_billing_closes_project_month` (`project_id`, `month`, `isDelete`),
  CONSTRAINT `client_billing_closes_closed_by_fk`
    FOREIGN KEY (`closed_by`) REFERENCES `users` (`id`)
    ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT `client_billing_closes_month_chk`
    CHECK (`work_month` BETWEEN 1 AND 12 AND `work_year` BETWEEN 2000 AND 2100)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
--> statement-breakpoint
-- Frozen billing snapshot lines: hours, rate and amount as closed, with the
-- report evidence (id, revision, fingerprint) they were priced from. The
-- wage/cost/margin columns are privileged server-side evidence (readable
-- only with payroll read): NULL means the wage was unavailable at close,
-- never a zero cost.
CREATE TABLE `client_billing_close_lines` (
  `id` int(11) NOT NULL AUTO_INCREMENT,
  `close_id` int(11) NOT NULL,
  `deployment_id` int(11) NOT NULL,
  `employee_id` int(11) NOT NULL,
  `project_id` int(11) NOT NULL,
  `report_id` int(11) NOT NULL,
  `report_revision` int(11) NOT NULL,
  `report_fingerprint` varchar(64) NOT NULL,
  `hours` decimal(12,2) NOT NULL COMMENT 'Client-Confirmed Hours as closed',
  `client_rate` decimal(14,2) NOT NULL COMMENT 'Applicable client rate as closed; explicit 0 is valid',
  `client_amount` decimal(16,2) NOT NULL COMMENT 'hours * client_rate as closed',
  `rate_effective_month` date DEFAULT NULL COMMENT 'Effective month of the rate row applied',
  `wage_rate` decimal(14,2) DEFAULT NULL COMMENT 'Privileged: hourly wage evidence at close, NULL when unavailable',
  `employee_cost` decimal(16,2) DEFAULT NULL COMMENT 'Privileged: hours * wage_rate, NULL when wage unavailable',
  `margin` decimal(16,2) DEFAULT NULL COMMENT 'Privileged: client_amount - employee_cost, NULL when either side is missing',
  `isDelete` tinyint(1) NOT NULL DEFAULT 0,
  `created_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_client_billing_close_line_deployment` (`close_id`, `deployment_id`, `isDelete`),
  KEY `idx_client_billing_close_lines_project` (`project_id`, `close_id`, `isDelete`),
  CONSTRAINT `client_billing_close_lines_close_fk`
    FOREIGN KEY (`close_id`) REFERENCES `client_billing_closes` (`id`)
    ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT `client_billing_close_lines_deployment_fk`
    FOREIGN KEY (`deployment_id`) REFERENCES `client_deployments` (`id`)
    ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT `client_billing_close_lines_employee_fk`
    FOREIGN KEY (`employee_id`) REFERENCES `employees` (`id`)
    ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT `client_billing_close_lines_report_fk`
    FOREIGN KEY (`report_id`) REFERENCES `client_deployment_reports` (`id`)
    ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT `client_billing_close_lines_hours_chk`
    CHECK (`hours` >= 0 AND `client_rate` >= 0 AND `client_amount` >= 0 AND `report_revision` >= 1)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
