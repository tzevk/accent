import { describe, expect, it } from 'vitest';
import {
	selectPayrollCalculationSettings,
	type StoredPayrollCalculationSettingsRow,
} from './calculation-settings';

function row(
	overrides: Partial<StoredPayrollCalculationSettingsRow> = {}
): StoredPayrollCalculationSettingsRow {
	return {
		id: 1,
		version: 1,
		effectiveFrom: '2026-01-01',
		effectiveTo: null,
		payrollBasedOn: 'Leave',
		includeHolidaysInTotalWorkingDays: 0,
		considerMarkedAttendanceOnHolidays: 1,
		considerUnmarkedAttendanceAs: 'Present',
		dailyWagesFractionForHalfDay: '0.500000000',
		rounding: 'commercial',
		...overrides,
	};
}

describe('selectPayrollCalculationSettings', () => {
	it('returns the single covering row with normalized explicit values and provenance', () => {
		const resolution = selectPayrollCalculationSettings([row()], '2026-02-01');

		expect(resolution).toEqual({
			kind: 'found',
			settings: {
				payrollBasedOn: 'Leave',
				includeHolidaysInTotalWorkingDays: false,
				considerMarkedAttendanceOnHolidays: true,
				considerUnmarkedAttendanceAs: 'Present',
				dailyWagesFractionForHalfDay: '0.5',
				rounding: 'commercial',
			},
			provenance: {
				id: 1,
				version: 1,
				effectiveFrom: '2026-01-01',
				effectiveTo: null,
			},
		});
	});

	it('is missing when no row covers the date, never a nearest-row guess', () => {
		expect(
			selectPayrollCalculationSettings(
				[row({ effectiveFrom: '2026-03-01' })],
				'2026-02-01'
			).kind
		).toBe('missing');
		expect(
			selectPayrollCalculationSettings(
				[row({ effectiveTo: '2026-01-31' })],
				'2026-02-01'
			).kind
		).toBe('missing');
		expect(selectPayrollCalculationSettings([], '2026-02-01').kind).toBe(
			'missing'
		);
	});

	it('is ambiguous when two rows cover the date instead of picking a winner', () => {
		const resolution = selectPayrollCalculationSettings(
			[row(), row({ id: 2, version: 2, effectiveFrom: '2026-02-01' })],
			'2026-02-01'
		);

		expect(resolution).toMatchObject({
			kind: 'ambiguous',
			settingsIds: [1, 2],
		});
	});

	it('names invalid fields on the covering row and preserves the raw candidate', () => {
		const rounding = selectPayrollCalculationSettings(
			[row({ rounding: 'nearest' })],
			'2026-02-01'
		);
		expect(rounding).toMatchObject({
			kind: 'invalid',
			fields: ['rounding'],
			provenance: { id: 1, version: 1 },
		});
		if (rounding.kind === 'invalid') {
			expect(rounding.candidate?.rounding).toBe('nearest');
		}

		const fraction = selectPayrollCalculationSettings(
			[row({ dailyWagesFractionForHalfDay: '1.5' })],
			'2026-02-01'
		);
		expect(fraction).toMatchObject({
			kind: 'invalid',
			fields: ['dailyWagesFractionForHalfDay'],
		});

		const boolean = selectPayrollCalculationSettings(
			[row({ includeHolidaysInTotalWorkingDays: 2 })],
			'2026-02-01'
		);
		expect(boolean).toMatchObject({
			kind: 'invalid',
			fields: ['includeHolidaysInTotalWorkingDays'],
		});
	});

	it('ignores invalid fields on rows that do not cover the date', () => {
		const resolution = selectPayrollCalculationSettings(
			[
				row(),
				row({
					id: 2,
					effectiveFrom: '2027-01-01',
					rounding: 'nearest',
				}),
			],
			'2026-02-01'
		);

		expect(resolution.kind).toBe('found');
	});

	it('fails closed when a row date cannot prove whether it covers the date', () => {
		const resolution = selectPayrollCalculationSettings(
			[row({ effectiveFrom: '2026-02-30' })],
			'2026-02-01'
		);

		expect(resolution).toMatchObject({
			kind: 'invalid',
			fields: ['effectiveFrom'],
			candidate: null,
		});
	});

	it('rejects an invalid as-of date', () => {
		expect(() =>
			selectPayrollCalculationSettings([row()], '2026-02-30')
		).toThrow(/as-of/);
	});
});
