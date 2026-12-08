-- Reopen reverses a frozen Payroll allocation (#497, ADR-0039).
--
-- The journal's existing commands describe producing an allocation
-- (`frozen`, `reconstructed`, `revised`) or replacing an earlier version
-- (`superseded`). Cancel-and-redo deletes the slip and its allocation, so the
-- only durable record of what was reversed is this append-only row; it needs
-- its own command instead of overloading `superseded`, which keeps a version
-- that still exists.
ALTER TABLE `payroll_allocation_events`
  MODIFY COLUMN `command`
  enum('frozen','reconstructed','superseded','revised','reopened') NOT NULL;
