-- Calculation snapshot on each Payroll Slip (#510).
--
-- Additive only: every existing slip and its recorded amounts stay in
-- place. Newly generated drafts persist the version-1 snapshot of the
-- terms, time evidence, components and totals they were priced from, so
-- later readers can flag a stale draft without repricing it. Existing
-- rows read as NULL snapshot (stale on live drafts, never rewritten).
ALTER TABLE `payroll_slips`
  ADD COLUMN `calculation_snapshot` json DEFAULT NULL;
