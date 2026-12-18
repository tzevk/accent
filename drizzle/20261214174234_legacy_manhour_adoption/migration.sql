-- Legacy Project Manhours adoption ledger (#523, ADR 0041): one immutable
-- review decision per (project, stored legacy source row, explicit work
-- month). The original `projects.project_manhours_list` rows are never
-- altered by adoption; this ledger records the reviewer's confirmed
-- employee, the exact confirmed work month (annual legacy month keys
-- carry no year), the disposition (`open` seeds canonical deployment /
-- report / client-rate rows on the same transaction, `reconciliation_only`
-- records already-paid or billed history without seeding), an evidence
-- reference, and the stored hours / client rate / wage snapshot read
-- server-side at decision time. NULL snapshot columns mean the legacy row
-- carried no value for the confirmed month, never an implicit zero; the
-- wage snapshot is privileged review evidence only and never overrides
-- the dated Salary Profile.
--
-- `project_id` deliberately has no foreign key (projects has two observed
-- key layouts; the stored value is the canonical numeric project row key
-- resolved by the route, as for `client_deployments`). `deployment_id` /
-- `report_id` are set only when an `open` adoption seeded or reused
-- canonical rows; reconciliation-only decisions leave them NULL.
CREATE TABLE `legacy_manhour_adoptions` (
  `id` int(11) NOT NULL AUTO_INCREMENT,
  `project_id` int(11) NOT NULL COMMENT 'Canonical numeric projects row key, as stored on client_deployments',
  `legacy_row_id` varchar(191) NOT NULL COMMENT 'Opaque token of the stored project_manhours_list row/entry',
  `source_fingerprint` varchar(64) NOT NULL COMMENT 'SHA-256 of the stored source row and confirmed month',
  `employee_id` int(11) NOT NULL,
  `work_year` int(11) NOT NULL,
  `work_month` int(11) NOT NULL,
  `month` date NOT NULL COMMENT 'Explicitly confirmed work month (YYYY-MM-01)',
  `disposition` varchar(32) NOT NULL COMMENT 'open | reconciliation_only',
  `evidence_reference` varchar(512) NOT NULL,
  `legacy_hours` decimal(12,2) DEFAULT NULL COMMENT 'Stored hours snapshot for the confirmed month; NULL when missing',
  `legacy_client_rate` decimal(14,2) DEFAULT NULL COMMENT 'Stored client rate snapshot; NULL when missing',
  `legacy_wage_rate` decimal(14,2) DEFAULT NULL COMMENT 'Privileged: stored wage snapshot; NULL when missing',
  `deployment_id` int(11) DEFAULT NULL COMMENT 'Client deployment seeded or reused by open adoption',
  `report_id` int(11) DEFAULT NULL COMMENT 'Client deployment report seeded or reused by open adoption',
  `adopted_by` int(11) NOT NULL,
  `isDelete` tinyint(1) NOT NULL DEFAULT 0,
  `adopted_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_legacy_manhour_adoption_source_month` (`project_id`, `legacy_row_id`, `work_year`, `work_month`, `isDelete`),
  KEY `idx_legacy_manhour_adoptions_project_month` (`project_id`, `work_year`, `work_month`, `isDelete`),
  KEY `idx_legacy_manhour_adoptions_employee` (`employee_id`, `work_year`, `work_month`, `isDelete`),
  CONSTRAINT `legacy_manhour_adoptions_employee_fk`
    FOREIGN KEY (`employee_id`) REFERENCES `employees` (`id`)
    ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT `legacy_manhour_adoptions_deployment_fk`
    FOREIGN KEY (`deployment_id`) REFERENCES `client_deployments` (`id`)
    ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT `legacy_manhour_adoptions_report_fk`
    FOREIGN KEY (`report_id`) REFERENCES `client_deployment_reports` (`id`)
    ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT `legacy_manhour_adoptions_adopted_by_fk`
    FOREIGN KEY (`adopted_by`) REFERENCES `users` (`id`)
    ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT `legacy_manhour_adoptions_month_chk`
    CHECK (`work_month` BETWEEN 1 AND 12 AND `work_year` BETWEEN 2000 AND 2100),
  CONSTRAINT `legacy_manhour_adoptions_disposition_chk`
    CHECK (`disposition` IN ('open', 'reconciliation_only')),
  CONSTRAINT `legacy_manhour_adoptions_values_chk`
    CHECK (
      (`legacy_hours` IS NULL OR `legacy_hours` >= 0)
      AND (`legacy_client_rate` IS NULL OR `legacy_client_rate` >= 0)
      AND (`legacy_wage_rate` IS NULL OR `legacy_wage_rate` >= 0)
    )
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
