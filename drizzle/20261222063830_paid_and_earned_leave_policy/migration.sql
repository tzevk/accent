-- Paid Leave and Earned Leave policy on the April–March Leave Year.
--
-- Paid Leave (code PL) is 21 days per Leave Year. Earned Leave has no default:
-- only days an administrator adds count. Casual and Sick Leave rows stay
-- active for attendance entry and history; self-service no longer offers them.
UPDATE `leave_types`
SET `name` = 'Paid Leave', `default_annual_quota` = 21.0
WHERE `code` = 'PL' AND `isDelete` = 0;
--> statement-breakpoint
UPDATE `leave_types`
SET `default_annual_quota` = 0.0
WHERE `code` = 'EL' AND `isDelete` = 0;
--> statement-breakpoint

-- `employee_leaves.year` changes from the calendar year to the Leave Year start.
-- April–December usage keeps its key. January–March usage moves to the previous
-- key. Only dated evidence moves: attendance owned by an approved application
-- that charged a balance, and manual Sandwich debits. leave-helpers.ts uses the
-- same evidence rule when it reverses an audit older than version 4.
CREATE TEMPORARY TABLE `leave_year_moves` (
  `employee_id` INT NOT NULL,
  `leave_type_id` INT NOT NULL,
  `from_year` SMALLINT NOT NULL,
  `days` DECIMAL(5,1) NOT NULL,
  PRIMARY KEY (`employee_id`, `leave_type_id`, `from_year`)
);
--> statement-breakpoint
INSERT INTO `leave_year_moves` (`employee_id`, `leave_type_id`, `from_year`, `days`)
SELECT charged.employee_id, charged.leave_type_id,
       YEAR(charged.attendance_date), SUM(charged.days)
FROM (
  SELECT a.employee_id, la.leave_type_id, a.attendance_date, a.leave_days AS days
  FROM `employee_attendance` a
  JOIN `leave_applications` la
    ON la.id = a.leave_application_id
   AND la.status = 'approved'
   AND la.isDelete = 0
  WHERE MONTH(a.attendance_date) < 4
    AND a.leave_days IS NOT NULL
    AND a.status NOT IN ('UL', 'LWP')
    AND JSON_VALID(la.written_attendance)
    AND JSON_LENGTH(la.written_attendance, '$.balances') > 0
  UNION ALL
  SELECT a.employee_id, a.sandwich_leave_type_id, a.attendance_date,
         a.sandwich_balance_days
  FROM `employee_attendance` a
  WHERE MONTH(a.attendance_date) < 4
    AND a.leave_application_id IS NULL
    AND a.sandwich_leave_type_id IS NOT NULL
    AND a.sandwich_balance_days > 0
) charged
GROUP BY charged.employee_id, charged.leave_type_id, YEAR(charged.attendance_date);
--> statement-breakpoint
UPDATE `employee_leaves` el
JOIN `leave_year_moves` m
  ON m.employee_id = el.employee_id
 AND m.leave_type_id = el.leave_type_id
 AND m.from_year = el.year
SET el.used_leaves = GREATEST(0, el.used_leaves - m.days);
--> statement-breakpoint
-- A year that absorbs more usage than its allowance keeps total = used, because
-- the application refuses a ledger row whose used days exceed its total.
INSERT INTO `employee_leaves`
  (`employee_id`, `leave_type_id`, `year`, `total_leaves`, `used_leaves`)
SELECT m.employee_id, m.leave_type_id, m.from_year - 1,
       GREATEST(lt.default_annual_quota, m.days), m.days
FROM `leave_year_moves` m
JOIN `leave_types` lt ON lt.id = m.leave_type_id
ON DUPLICATE KEY UPDATE
  `total_leaves` = GREATEST(
    `employee_leaves`.`total_leaves`,
    `employee_leaves`.`used_leaves` + VALUES(`used_leaves`)
  ),
  `used_leaves` = `employee_leaves`.`used_leaves` + VALUES(`used_leaves`);
--> statement-breakpoint
DROP TEMPORARY TABLE `leave_year_moves`;
--> statement-breakpoint

-- No administrator could add Earned Leave before this change. A total of exactly
-- 15 is the old automatic default, so keep only the days already used.
UPDATE `employee_leaves` el
JOIN `leave_types` lt ON lt.id = el.leave_type_id AND lt.code = 'EL'
SET el.total_leaves = el.used_leaves
WHERE el.total_leaves = 15.0;
--> statement-breakpoint

-- A mid-year joiner gets a share of the yearly Paid Leave. Only the Leave Year
-- the Employee joined in moves, and only while it is the current one: a row
-- still at the flat 21 holds the old automatic total. Earlier years stay as
-- history, and rows with any other total are left alone.
UPDATE `employee_leaves` el
JOIN `employees` e ON e.id = el.employee_id
JOIN `leave_types` lt ON lt.id = el.leave_type_id AND lt.code = 'PL'
SET el.total_leaves = GREATEST(
  CASE
    WHEN COALESCE(e.joining_date, e.hire_date) IS NULL
      OR COALESCE(e.joining_date, e.hire_date)
        < STR_TO_DATE(CONCAT(el.year, '-04-01'), '%Y-%m-%d')
      THEN 21.0
    WHEN COALESCE(e.joining_date, e.hire_date)
        >= STR_TO_DATE(CONCAT(el.year + 1, '-04-01'), '%Y-%m-%d')
      THEN 0
    ELSE ROUND(
      21.0 * (12 - TIMESTAMPDIFF(
        MONTH,
        STR_TO_DATE(CONCAT(el.year, '-04-01'), '%Y-%m-%d'),
        COALESCE(e.joining_date, e.hire_date)
      )) * 2 / 12
    ) / 2
  END,
  el.used_leaves
)
WHERE el.total_leaves = 21.0
  AND el.year = YEAR(COALESCE(e.joining_date, e.hire_date))
    - IF(MONTH(COALESCE(e.joining_date, e.hire_date)) >= 4, 0, 1)
  AND el.year >= YEAR(CURRENT_DATE - INTERVAL 3 MONTH);
