/**
 * Frappe-compatible pricing is the default for every payroll month. Kept as
 * a named seam because callers and historical records still branch on it.
 */
export function usesFrappePayroll(_month: string): boolean {
	return true;
}
