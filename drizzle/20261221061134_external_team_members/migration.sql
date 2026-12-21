-- External Team Members (#528, ADR-0042).
--
-- Work Periods gain an External Team Member owner: a nullable vendor-linked
-- User Account reference alongside the Employee reference, with exactly one
-- owner present on every period. Existing Employee Work Periods, assignments,
-- history, and Employee rows are untouched.
--
-- Existing vendor-linked Project Team entries are rewritten to the explicit
-- external member shape, preserving member order and every other stored field.
-- Internal Employee team records keep their current shape. Rewritten external
-- members always carry the Team Member role because an External Team Member
-- can never be a Project Lead.

-- `JSON_ARRAYAGG` is bounded by group_concat_max_len. `projects.project_team`
-- is TEXT (64 KiB), so a 1 MiB bound cannot truncate a valid team array.
SET SESSION group_concat_max_len = 1048576;
--> statement-breakpoint

-- Backfill stored `projects.project_team` arrays. A member is external when
-- any legacy identity field (`user_id`, `id`, or an overloaded `employee_id`)
-- resolves to a vendor-linked User Account with no Employee link. The update
-- touches only Projects that actually contain such a member.
--
-- Identity fields are matched numerically with invalid values guarded so the
-- joins stay indexable and never depend on the connection collation. Vendor
-- names are normalized to one explicit utf8mb4 collation for the same reason.
UPDATE `projects` AS p
JOIN (
  SELECT
    src.`project_id`,
    JSON_ARRAYAGG(
      JSON_EXTRACT(
        CASE
          WHEN u.`id` IS NULL THEN jt.`member_json`
          ELSE JSON_SET(
            jt.`member_json`,
            '$.member_kind', 'external',
            '$.user_id', u.`id`,
            '$.id', u.`id`,
            '$.vendor_id', u.`vendor_id`,
            '$.vendor_name', COALESCE(
              CONVERT(v.`vendor_name` USING utf8mb4) COLLATE utf8mb4_general_ci,
              CONVERT(jt.`vendor_name_text` USING utf8mb4) COLLATE utf8mb4_general_ci,
              ''
            ),
            '$.employee_id', NULL,
            '$.role', 'Team Member'
          )
        END,
        '$'
      )
      ORDER BY jt.`ord` ASC
    ) AS `project_team`
  FROM `projects` AS src
  CROSS JOIN JSON_TABLE(
    CASE
      WHEN JSON_VALID(src.`project_team`) THEN
        CASE
          WHEN JSON_TYPE(src.`project_team`) = 'ARRAY' THEN src.`project_team`
          ELSE '[]'
        END
      ELSE '[]'
    END,
    '$[*]' COLUMNS (
      `ord` FOR ORDINALITY,
      `member_json` JSON PATH '$',
      `user_id_text` VARCHAR(64) PATH '$.user_id',
      `id_text` VARCHAR(64) PATH '$.id',
      `employee_id_text` VARCHAR(64) PATH '$.employee_id',
      `vendor_name_text` VARCHAR(255) PATH '$.vendor_name'
    )
  ) AS jt
  LEFT JOIN `users` AS candidate_user_id
    ON candidate_user_id.`id` =
       CASE
         WHEN TRIM(jt.`user_id_text`) REGEXP '^[0-9]{1,10}$' THEN
           CASE
             WHEN CAST(TRIM(jt.`user_id_text`) AS UNSIGNED) <= 2147483647
             THEN CAST(TRIM(jt.`user_id_text`) AS UNSIGNED)
           END
       END
  LEFT JOIN `users` AS candidate_id
    ON candidate_user_id.`id` IS NULL
   AND candidate_id.`id` =
       CASE
         WHEN TRIM(jt.`id_text`) REGEXP '^[0-9]{1,10}$' THEN
           CASE
             WHEN CAST(TRIM(jt.`id_text`) AS UNSIGNED) <= 2147483647
             THEN CAST(TRIM(jt.`id_text`) AS UNSIGNED)
           END
       END
  LEFT JOIN `users` AS candidate_employee_id
    ON candidate_user_id.`id` IS NULL
   AND candidate_id.`id` IS NULL
   AND candidate_employee_id.`id` =
       CASE
         WHEN TRIM(jt.`employee_id_text`) REGEXP '^[0-9]{1,10}$' THEN
           CASE
             WHEN CAST(TRIM(jt.`employee_id_text`) AS UNSIGNED) <= 2147483647
             THEN CAST(TRIM(jt.`employee_id_text`) AS UNSIGNED)
           END
       END
  LEFT JOIN `users` AS u
    ON u.`id` = COALESCE(
         candidate_user_id.`id`,
         candidate_id.`id`,
         candidate_employee_id.`id`
       )
   AND u.`vendor_id` IS NOT NULL
   AND u.`employee_id` IS NULL
  LEFT JOIN `vendors` AS v ON v.`id` = u.`vendor_id`
  GROUP BY src.`project_id`
  HAVING SUM(CASE WHEN u.`id` IS NOT NULL THEN 1 ELSE 0 END) > 0
) AS backfill
  ON backfill.`project_id` = p.`project_id`
SET p.`project_team` = backfill.`project_team`;
--> statement-breakpoint

-- Work Period ownership: exactly one of the Employee reference or the
-- External Team Member User Account reference is present. Existing rows all
-- carry employee_id, so they satisfy the check unchanged.
ALTER TABLE `work_periods`
  MODIFY COLUMN `employee_id` int(11) DEFAULT NULL,
  ADD COLUMN `external_user_id` int(11) DEFAULT NULL AFTER `employee_id`,
  ADD KEY `idx_work_periods_external_user_interval`
    (`external_user_id`, `start_ms`, `end_ms`),
  ADD CONSTRAINT `work_periods_external_user_fk`
    FOREIGN KEY (`external_user_id`) REFERENCES `users` (`id`)
    ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD CONSTRAINT `work_periods_worker_identity_check`
    CHECK (
      (`employee_id` IS NOT NULL AND `external_user_id` IS NULL)
      OR (`employee_id` IS NULL AND `external_user_id` IS NOT NULL)
    );