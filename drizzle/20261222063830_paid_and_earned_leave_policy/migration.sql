-- Paid Leave and Earned Leave policy on the April–March Leave Year.
--
-- Paid Leave (code PL) is 21 days per Leave Year. Earned Leave has no default:
-- only days an administrator adds count. Casual and Sick Leave rows stay
-- active for attendance entry and history; self-service no longer offers them.
--
-- Existing Earned Leave records become Paid Leave: their used days move to
-- the same year's Paid Leave row and the Earned Leave balances are zeroed.
-- Earned Leave remains for new days an administrator gives.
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

-- Fold used Earned Leave into Paid Leave: an approval's debit must stay
-- reversible after the Earned Leave balances are cleared.
INSERT INTO `employee_leaves`
  (`employee_id`, `leave_type_id`, `year`, `total_leaves`, `used_leaves`)
SELECT el.employee_id, plt.id, el.year,
       GREATEST(21.0, el.used_leaves), el.used_leaves
FROM `employee_leaves` el
JOIN `leave_types` elt ON elt.id = el.leave_type_id AND elt.code = 'EL'
JOIN `leave_types` plt ON plt.code = 'PL' AND plt.isDelete = 0
WHERE el.used_leaves > 0
ON DUPLICATE KEY UPDATE
  `total_leaves` = GREATEST(
    `employee_leaves`.`total_leaves`,
    `employee_leaves`.`used_leaves` + VALUES(`used_leaves`)
  ),
  `used_leaves` = `employee_leaves`.`used_leaves` + VALUES(`used_leaves`);
--> statement-breakpoint
-- Start Earned Leave empty; administrators can still grant it afterwards.
UPDATE `employee_leaves` el
JOIN `leave_types` lt ON lt.id = el.leave_type_id AND lt.code = 'EL'
SET el.total_leaves = 0.0, el.used_leaves = 0.0;
--> statement-breakpoint
-- Every existing Earned Leave application becomes Paid Leave, whatever its
-- status: a re-approval must charge the row that now holds the days. The audit
-- is the undo record, so repoint it too. JSON_REPLACE keeps absent paths absent
-- and an integer value a JSON number; an invalid or NULL audit stays as it is.
UPDATE `leave_applications` la
JOIN `leave_types` elt ON elt.id = la.leave_type_id AND elt.code = 'EL'
JOIN `leave_types` plt ON plt.code = 'PL' AND plt.isDelete = 0
SET la.leave_type_id = plt.id,
    la.written_attendance = CASE
      WHEN JSON_VALID(la.written_attendance) THEN JSON_REPLACE(
        la.written_attendance,
        '$.balances[0].leave_type_id', plt.id,
        '$.balances[1].leave_type_id', plt.id,
        '$.balances[2].leave_type_id', plt.id
      )
      ELSE la.written_attendance
    END;
--> statement-breakpoint
-- Attendance history is Paid Leave too: payroll reads Paid Leave from the
-- status. Days HR typed without a charge stay uncharged because the ledger is
-- not touched here.
UPDATE `employee_attendance`
SET `status` = 'PL'
WHERE `status` = 'EL';
--> statement-breakpoint
-- Sandwich provenance must agree with the status, so every EL conversion is
-- repointed even when it recorded no balance days.
UPDATE `employee_attendance` a
JOIN `leave_types` elt ON elt.id = a.sandwich_leave_type_id AND elt.code = 'EL'
JOIN `leave_types` plt ON plt.code = 'PL' AND plt.isDelete = 0
SET a.sandwich_leave_type_id = plt.id;
--> statement-breakpoint
-- Payroll reads Paid Leave from the monthly summary, so move the Earned Leave
-- bucket instead of losing the relabelled days. Add before clearing.
UPDATE `employee_attendance_summary`
SET `total_privilege_leave` = `total_privilege_leave` + `total_earned_leave`,
    `total_earned_leave` = 0.0
WHERE `total_earned_leave` > 0;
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
