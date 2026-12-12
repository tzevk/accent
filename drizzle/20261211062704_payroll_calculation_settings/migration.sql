-- Custom SQL migration file, put your code below! --
-- Separate #501-owned table; the legacy employee_salary_profile table is untouched.
-- Starts empty on purpose: no settings value is seeded or defaulted. A row must
-- be recorded explicitly (one effective range per date) before the calculation
-- reader can price a period.
CREATE TABLE IF NOT EXISTS `payroll_calculation_settings` (
  `id` INT NOT NULL AUTO_INCREMENT,
  `version` INT NOT NULL DEFAULT 1,
  `effective_from` DATE NOT NULL,
  `effective_to` DATE NULL,
  `payroll_based_on` VARCHAR(16) NOT NULL,
  `include_holidays_in_total_working_days` TINYINT(1) NOT NULL,
  `consider_marked_attendance_on_holidays` TINYINT(1) NOT NULL,
  `consider_unmarked_attendance_as` VARCHAR(16) NOT NULL,
  `daily_wages_fraction_for_half_day` DECIMAL(12, 9) NOT NULL,
  `rounding` VARCHAR(32) NOT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_payroll_calculation_settings_from_version` (`effective_from`, `version`),
  KEY `idx_payroll_calculation_settings_effective` (`effective_from`, `effective_to`),
  CONSTRAINT `payroll_calculation_settings_range`
    CHECK (`effective_to` IS NULL OR `effective_to` >= `effective_from`),
  CONSTRAINT `payroll_calculation_settings_based_on`
    CHECK (`payroll_based_on` IN ('Leave', 'Attendance')),
  CONSTRAINT `payroll_calculation_settings_unmarked`
    CHECK (`consider_unmarked_attendance_as` IN ('Present', 'Absent')),
  CONSTRAINT `payroll_calculation_settings_half_day_fraction`
    CHECK (`daily_wages_fraction_for_half_day` >= 0 AND `daily_wages_fraction_for_half_day` <= 1),
  CONSTRAINT `payroll_calculation_settings_rounding`
    CHECK (`rounding` IN ('bankers-legacy', 'bankers', 'commercial'))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
