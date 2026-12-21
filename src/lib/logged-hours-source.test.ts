import { describe, expect, it } from 'vitest';
import {
	resolveLoggedHoursAttribution,
	resolveLoggedHoursEmployeeId,
	resolveLoggedHoursExternalUserId,
} from '@/lib/logged-hours-source';

describe('resolveLoggedHoursEmployeeId', () => {
	it('preserves the Employee recorded on a historical assignment over the current account link', () => {
		expect(
			resolveLoggedHoursEmployeeId({ employee_id: 11, user_employee_id: 22 })
		).toBe(11);
	});

	it('retains explicit historical attribution when the linked account is unavailable', () => {
		expect(
			resolveLoggedHoursEmployeeId({
				employee_id: 11,
				user_employee_id: null,
			})
		).toBe(11);
	});

	it('uses only the linked account Employee id when the assignment has no recorded Employee', () => {
		expect(
			resolveLoggedHoursEmployeeId({
				employee_id: null,
				user_employee_id: 22,
			})
		).toBe(22);
	});

	it('ignores matching contact and display identifiers when the assignment is unlinked', () => {
		const unlinkedRow = {
			employee_id: null,
			user_employee_id: null,
			user_email: 'employee@example.test',
			user_username: 'alex',
			employee_name: 'Alex Smith',
		};

		expect(
			resolveLoggedHoursEmployeeId(
				unlinkedRow as unknown as Parameters<
					typeof resolveLoggedHoursEmployeeId
				>[0]
			)
		).toBe(0);
	});

	it('keeps the canonical linked Employee despite a different login email', () => {
		const linkedRow = {
			employee_id: null,
			user_employee_id: 22,
			user_email: 'someone-else@example.test',
		};

		expect(
			resolveLoggedHoursEmployeeId(
				linkedRow as unknown as Parameters<
					typeof resolveLoggedHoursEmployeeId
				>[0]
			)
		).toBe(22);
	});
});

describe('resolveLoggedHoursAttribution', () => {
	it('classifies recorded and linked Employees as employee hours', () => {
		expect(
			resolveLoggedHoursAttribution({
				employee_id: 11,
				user_employee_id: 22,
				user_id: 40,
			})
		).toEqual({ kind: 'employee', employeeId: 11, userId: 40 });
		expect(
			resolveLoggedHoursAttribution({
				employee_id: null,
				user_employee_id: 22,
				user_id: 40,
			})
		).toEqual({ kind: 'employee', employeeId: 22, userId: 40 });
	});

	it('classifies a vendor-linked account with no Employee as an External Team Member', () => {
		const row = {
			employee_id: null,
			user_employee_id: null,
			user_id: 51,
			user_vendor_id: 9,
		};

		expect(resolveLoggedHoursAttribution(row)).toEqual({
			kind: 'external',
			employeeId: 0,
			userId: 51,
		});
		expect(resolveLoggedHoursEmployeeId(row)).toBe(0);
		expect(resolveLoggedHoursExternalUserId(row)).toBe(51);
	});

	it('classifies an explicit external Work Period owner as an External Team Member', () => {
		const row = {
			employee_id: null,
			user_id: null,
			external_user_id: 52,
		};

		expect(resolveLoggedHoursAttribution(row)).toEqual({
			kind: 'external',
			employeeId: 0,
			userId: 52,
		});
		expect(resolveLoggedHoursExternalUserId(row)).toBe(52);
	});

	it('keeps a recorded Employee authoritative even when the account is vendor-linked', () => {
		const row = {
			employee_id: 11,
			user_employee_id: null,
			user_id: 51,
			user_vendor_id: 9,
		};

		expect(resolveLoggedHoursAttribution(row)).toEqual({
			kind: 'employee',
			employeeId: 11,
			userId: 51,
		});
		expect(resolveLoggedHoursExternalUserId(row)).toBe(0);
	});

	it('leaves an unlinked non-vendor account unattributed', () => {
		const row = { employee_id: null, user_id: 61 };

		expect(resolveLoggedHoursAttribution(row)).toEqual({
			kind: 'unattributed',
			employeeId: 0,
			userId: 61,
		});
		expect(resolveLoggedHoursExternalUserId(row)).toBe(0);
	});
});
