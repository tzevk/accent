-- Leave lifecycle repair.
--
-- Adds stable employee ownership to applications, durable attribution for
-- attendance rows written by an approved application, half-day precision for
-- attendance/rollups, and the roleless linked-employee self-service baseline.
--
-- Historical rows are claimed only from exact existing evidence: the stored
-- `Leave #<id>` marker, an approved and non-deleted application, the same
-- employee and attendance date inside the application range, and the approval
-- audit naming that exact date. Everything else stays NULL so legacy
-- reversals fail closed. No application status or approval is created here.

ALTER TABLE `leave_applications`
  ADD COLUMN `employee_id` INT NULL,
  ADD COLUMN `sandwich_acknowledged_dates` LONGTEXT DEFAULT NULL,
  ADD COLUMN `applied_paid_days` DECIMAL(8,1) DEFAULT NULL,
  ADD COLUMN `applied_unpaid_days` DECIMAL(8,1) DEFAULT NULL,
  ADD KEY `idx_leave_employee_lifecycle`
    (`employee_id`, `isDelete`, `status`, `start_date`, `end_date`),
  ADD CONSTRAINT `leave_applications_sandwich_acknowledged_dates_json`
    CHECK (`sandwich_acknowledged_dates` IS NULL OR JSON_VALID(`sandwich_acknowledged_dates`));
--> statement-breakpoint

-- Snapshot the canonical user -> live Employee link. Accounts that are
-- deleted, unlinked, or linked to a soft-deleted Employee stay NULL; a later
-- account relink must never rewrite historical application ownership.
UPDATE `leave_applications` la
JOIN `users` u ON u.id = la.user_id
JOIN `employees` e ON e.id = u.employee_id
SET la.employee_id = e.id
WHERE la.employee_id IS NULL
  AND u.isDelete = 0
  AND u.employee_id IS NOT NULL
  AND e.isDelete = 0;
--> statement-breakpoint

ALTER TABLE `employee_attendance`
  ADD COLUMN `leave_application_id` INT NULL,
  ADD COLUMN `leave_days` DECIMAL(3,1) NULL,
  ADD COLUMN `sandwich_original_status` VARCHAR(20) NULL,
  ADD COLUMN `sandwich_leave_type_id` INT NULL,
  ADD COLUMN `sandwich_balance_days` DECIMAL(3,1) NULL,
  ADD KEY `idx_employee_attendance_leave_application` (`leave_application_id`),
  ADD CONSTRAINT `employee_attendance_leave_days_check`
    CHECK (`leave_days` IS NULL OR `leave_days` IN (0.5, 1.0));
--> statement-breakpoint

-- Claim only rows whose current marker names an approved application and whose
-- persisted approval audit lists the same employee/date. `leave_days` keeps
-- the half-day fraction (0.5) for verified legacy half-day rows and 1.0 for
-- every other verified day. Unverified legacy rows remain NULL.
UPDATE `employee_attendance` a
JOIN `leave_applications` la
  ON la.id = CASE
    WHEN a.remarks REGEXP '^Leave #[0-9]{1,10}$'
    THEN CAST(SUBSTRING(a.remarks, 8) AS UNSIGNED)
  END
 AND la.status = 'approved'
 AND la.isDelete = 0
 AND la.employee_id = a.employee_id
 AND a.attendance_date BETWEEN la.start_date AND la.end_date
 AND BINARY a.remarks = BINARY CONCAT('Leave #', la.id)
SET a.leave_application_id = la.id,
    a.leave_days = CASE
      WHEN (la.half_day = 1 AND la.start_date = la.end_date)
        OR a.status = 'HD'
        THEN 0.5
      ELSE 1.0
    END
WHERE a.leave_application_id IS NULL
  AND a.remarks LIKE 'Leave #%'
  AND a.status IN ('PL', 'CL', 'SL', 'EL', 'UL', 'LWP', 'HD')
  AND la.written_attendance IS NOT NULL
  AND JSON_VALID(la.written_attendance)
  AND JSON_CONTAINS(
        JSON_EXTRACT(la.written_attendance, '$.attendance[*].date'),
        JSON_QUOTE(DATE_FORMAT(a.attendance_date, '%Y-%m-%d'))
      ) = 1;
--> statement-breakpoint

-- Monthly rollups are derived data; normalize pre-existing NULL counts before
-- enforcing the non-null fractional contract that the refresh writes. Earned
-- Leave gets its own bucket because payroll reads privilege leave as PL.
UPDATE `employee_attendance_summary`
SET total_privilege_leave = COALESCE(total_privilege_leave, 0),
    total_casual_leave = COALESCE(total_casual_leave, 0),
    total_sick_leave = COALESCE(total_sick_leave, 0),
    total_lwp = COALESCE(total_lwp, 0),
    total_half_day = COALESCE(total_half_day, 0)
WHERE total_privilege_leave IS NULL
   OR total_casual_leave IS NULL
   OR total_sick_leave IS NULL
   OR total_lwp IS NULL
   OR total_half_day IS NULL;
--> statement-breakpoint

ALTER TABLE `employee_attendance_summary`
  MODIFY COLUMN `total_privilege_leave` DECIMAL(6,1) NOT NULL DEFAULT 0.0,
  MODIFY COLUMN `total_casual_leave` DECIMAL(6,1) NOT NULL DEFAULT 0.0,
  MODIFY COLUMN `total_sick_leave` DECIMAL(6,1) NOT NULL DEFAULT 0.0,
  ADD COLUMN `total_earned_leave` DECIMAL(6,1) NOT NULL DEFAULT 0.0
    AFTER `total_sick_leave`,
  MODIFY COLUMN `total_lwp` DECIMAL(6,1) NOT NULL DEFAULT 0.0,
  MODIFY COLUMN `total_half_day` INT NOT NULL DEFAULT 0;
--> statement-breakpoint

-- Self-service baseline for active, roleless, linked employee accounts. Only
-- the direct users.permissions override is touched: arrays keep their order
-- and values while the two missing leave keys are appended; NULL becomes the
-- same two-key array. Vendor, deleted, inactive, super-admin, and accounts
-- without a live Employee link are untouched. Non-array JSON/legacy values
-- (objects, strings, invalid JSON) are ambiguous and left exactly as-is.
UPDATE `users` u
JOIN `employees` e ON e.id = u.employee_id AND e.isDelete = 0
SET u.permissions = JSON_ARRAY('leaves:read', 'leaves:create')
WHERE u.role_id IS NULL
  AND u.isDelete = 0
  AND (u.is_super_admin = 0 OR u.is_super_admin IS NULL)
  AND (u.is_active = 1 OR u.is_active IS NULL)
  AND (u.status = 'active' OR u.status IS NULL)
  AND u.vendor_id IS NULL
  AND (u.account_type = 'employee' OR u.account_type IS NULL)
  AND u.employee_id IS NOT NULL
  AND u.permissions IS NULL;
--> statement-breakpoint

UPDATE `users` u
JOIN `employees` e ON e.id = u.employee_id AND e.isDelete = 0
SET u.permissions = CASE
      WHEN JSON_CONTAINS(u.permissions, JSON_QUOTE('leaves:read')) = 1
       AND JSON_CONTAINS(u.permissions, JSON_QUOTE('leaves:create')) = 1
        THEN u.permissions
      WHEN JSON_CONTAINS(u.permissions, JSON_QUOTE('leaves:read')) = 1
        THEN JSON_ARRAY_APPEND(u.permissions, '$', 'leaves:create')
      WHEN JSON_CONTAINS(u.permissions, JSON_QUOTE('leaves:create')) = 1
        THEN JSON_ARRAY_APPEND(u.permissions, '$', 'leaves:read')
      ELSE JSON_ARRAY_APPEND(
             JSON_ARRAY_APPEND(u.permissions, '$', 'leaves:read'),
             '$', 'leaves:create'
           )
    END
WHERE u.role_id IS NULL
  AND u.isDelete = 0
  AND (u.is_super_admin = 0 OR u.is_super_admin IS NULL)
  AND (u.is_active = 1 OR u.is_active IS NULL)
  AND (u.status = 'active' OR u.status IS NULL)
  AND u.vendor_id IS NULL
  AND (u.account_type = 'employee' OR u.account_type IS NULL)
  AND u.employee_id IS NOT NULL
  AND u.permissions IS NOT NULL
  AND JSON_VALID(u.permissions)
  AND JSON_TYPE(u.permissions) = 'ARRAY'
  AND (
    JSON_CONTAINS(u.permissions, JSON_QUOTE('leaves:read')) = 0
    OR JSON_CONTAINS(u.permissions, JSON_QUOTE('leaves:create')) = 0
  );
