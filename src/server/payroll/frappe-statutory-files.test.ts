import { describe, expect, it } from 'vitest';
import {
	formatStatutoryFile,
	parseStatutoryFormat,
	StatutoryExportError,
	type StatutoryEmployeeIdentity,
	type StatutorySlipInput,
} from './frappe-statutory-files';

/**
 * Fixtures restate the sibling India Payroll register/ECR outputs from stored
 * snapshot values only: evidence wage bases, deduction/employer rows and the
 * reviewed scalars the snapshot freezes. No live salary amount is consulted.
 */

const IDENTITY: StatutoryEmployeeIdentity = {
	employeeCode: 'ACC001',
	firstName: 'Asha',
	middleName: null,
	lastName: 'Rao',
	department: 'Engineering',
	designation: 'Engineer',
	position: null,
	uan: '100200300400',
	esiNo: '3100012345000001',
};

const evidence = (overrides: Record<string, number> = {}) => ({
	pfWagePaid: 15000,
	pfWageFullCycle: 15000,
	pfWageCapped: 15000,
	pfWageCeiling: 15000,
	epfBase: 15000,
	employerPfWage: 15000,
	employerPfWageCapped: 15000,
	employerEpfBase: 15000,
	epsWage: 15000,
	edliWage: 15000,
	esiWagePaid: 15000,
	esiWageFullCycle: 15000,
	esiCeiling: 21000,
	esiCovered: 1,
	professionalTaxPeriodGross: 50000,
	lwfEmployeeAmount: 25,
	lwfEmployerAmount: 75,
	...overrides,
});

const snapshot = (overrides: Record<string, unknown> = {}) => ({
	version: 1,
	grossPay: 50000,
	paymentDays: 24,
	totalWorkingDays: 26,
	employmentState: 'Maharashtra',
	isPersonWithDisability: false,
	lwfExempted: false,
	epfApplicable: true,
	earnings: [
		{ name: 'Basic', amount: 15000, defaultAmount: 15000 },
		{ name: 'House Rent Allowance', amount: 35000, defaultAmount: 35000 },
	],
	deductions: [
		{ name: 'Provident Fund', amount: 1800 },
		{ name: 'Voluntary Provident Fund', amount: 500 },
		{ name: 'Employee State Insurance', amount: 112.5 },
		{ name: 'Professional Tax', amount: 200 },
		{ name: 'Labour Welfare Fund', amount: 25 },
	],
	employerContributions: [
		{ name: 'Employer Provident Fund', amount: 550 },
		{ name: 'Employer Pension Scheme', amount: 1250 },
		{ name: 'Employer State Insurance', amount: 487.5 },
	],
	statutoryEvidence: evidence(),
	...overrides,
});

const slip = (
	snap: unknown,
	identity: StatutoryEmployeeIdentity = IDENTITY
): StatutorySlipInput => ({ identity, snapshot: snap });

const thrown = (fn: () => unknown): StatutoryExportError => {
	try {
		fn();
	} catch (error) {
		return error as StatutoryExportError;
	}
	throw new Error('expected the call to throw');
};

const csvRows = (body: string) => body.trimEnd().split('\n');

describe('parseStatutoryFormat', () => {
	it('accepts the filing formats and their register aliases', () => {
		expect(parseStatutoryFormat('epf')).toBe('epf');
		expect(parseStatutoryFormat('EPF-Register')).toBe('epf');
		expect(parseStatutoryFormat('ecr')).toBe('ecr');
		expect(parseStatutoryFormat('esic')).toBe('esi');
		expect(parseStatutoryFormat('lwf')).toBe('lwf');
	});

	it('rejects unknown or missing formats', () => {
		expect(parseStatutoryFormat('pdf')).toBeNull();
		expect(parseStatutoryFormat('')).toBeNull();
		expect(parseStatutoryFormat(null)).toBeNull();
		expect(parseStatutoryFormat(undefined)).toBeNull();
	});
});

describe('EPF register CSV', () => {
	it('formats the register from snapshot evidence and rows', () => {
		const file = formatStatutoryFile('epf', [slip(snapshot())], '2026-06', 6);

		expect(file.filename).toBe('EPF_Register_2026-06.csv');
		expect(file.contentType).toBe('text/csv; charset=utf-8');
		expect(file.rowCount).toBe(1);
		expect(csvRows(file.body)).toEqual([
			'Employee,Universal Account Number,Name as per Universal Account Number,Gross Wages,Provident Fund Wages,Pension Scheme Wages,Deposit Linked Insurance Wages,Employee Provident Fund Contribution,Voluntary Provident Fund Contribution,Employer Pension Scheme Contribution,Employer Provident Fund Contribution,Non-Contributing Period Days,Refund of Advances,Currency',
			'ACC001,100200300400,Asha Rao,50000.00,15000.00,15000.00,15000.00,1800.00,500.00,1250.00,550.00,2,0.00,INR',
		]);
		expect(file.body.endsWith('\n')).toBe(true);
	});

	it('reads a JSON-string snapshot exactly like a parsed object', () => {
		const fromObject = formatStatutoryFile(
			'epf',
			[slip(snapshot())],
			'2026-06',
			6
		);
		const fromString = formatStatutoryFile(
			'epf',
			[slip(JSON.stringify(snapshot()))],
			'2026-06',
			6
		);
		expect(fromString.body).toBe(fromObject.body);
	});

	it('falls back to stored earnings for gross wages when grossPay is absent', () => {
		const file = formatStatutoryFile(
			'epf',
			[slip(snapshot({ grossPay: undefined }))],
			'2026-06',
			6
		);
		expect(csvRows(file.body)[1]).toContain(',50000.00,');
	});

	it('quotes CSV cells containing commas', () => {
		const file = formatStatutoryFile(
			'epf',
			[slip(snapshot({ pfName: 'Rao, Asha' }))],
			'2026-06',
			6
		);
		expect(csvRows(file.body)[1]).toContain('"Rao, Asha"');
	});

	it('keeps a recorded-contribution slip in scope even when epfApplicable is false', () => {
		const file = formatStatutoryFile(
			'epf',
			[slip(snapshot({ epfApplicable: false }))],
			'2026-06',
			6
		);
		expect(file.rowCount).toBe(1);
	});

	it('excludes non-applicable slips with no PF/VPF recorded', () => {
		const notApplicable = snapshot({
			epfApplicable: false,
			deductions: [{ name: 'Professional Tax', amount: 200 }],
		});
		const error = thrown(() =>
			formatStatutoryFile('epf', [slip(notApplicable)], '2026-06', 6)
		);
		expect(error.code).toBe('statutory_no_rows');
		expect(error.status).toBe(404);
	});

	it('refuses when payment days were not frozen in the snapshot', () => {
		const error = thrown(() =>
			formatStatutoryFile(
				'epf',
				[slip(snapshot({ paymentDays: undefined }))],
				'2026-06',
				6
			)
		);
		expect(error.code).toBe('statutory_data_missing');
		expect(error.missing).toEqual(['paymentDays']);
		expect(error.employees).toEqual([
			{ employeeCode: 'ACC001', employeeName: 'Asha Rao' },
		]);
	});
});

describe('EPFO ECR text', () => {
	it('formats eleven #~# fields per member with no header', () => {
		const file = formatStatutoryFile('ecr', [slip(snapshot())], '2026-06', 6);

		expect(file.filename).toBe('ECR_2026-06.txt');
		expect(file.contentType).toBe('text/plain; charset=utf-8');
		expect(file.rowCount).toBe(1);
		// EE EPF in the ECR combines Provident Fund + Voluntary Provident Fund.
		expect(file.body).toBe(
			'100200300400#~#ASHA RAO#~#50000#~#15000#~#15000#~#15000#~#2300#~#1250#~#550#~#2#~#0'
		);
	});

	it('rounds amounts and NCP days half-up to whole rupees', () => {
		const file = formatStatutoryFile(
			'ecr',
			[slip(snapshot({ grossPay: 50000.5, paymentDays: 24.5 }))],
			'2026-06',
			6
		);
		const fields = file.body.split('#~#');
		// Banker's rounding would give 50000 and 2-from-1.5 alike; the .5
		// gross wage is the discriminating case (50001, not 50000).
		expect(fields[2]).toBe('50001');
		expect(fields[9]).toBe('2');
	});

	it('hard-fails naming every in-scope employee missing a UAN', () => {
		const noUan: StatutoryEmployeeIdentity = { ...IDENTITY, uan: null };
		const other: StatutoryEmployeeIdentity = {
			...IDENTITY,
			employeeCode: 'ACC002',
			firstName: 'Vikram',
			lastName: 'Shah',
			uan: '   ',
		};
		const error = thrown(() =>
			formatStatutoryFile(
				'ecr',
				[slip(snapshot(), noUan), slip(snapshot(), other)],
				'2026-06',
				6
			)
		);
		expect(error.code).toBe('statutory_uan_missing');
		expect(error.employees).toEqual([
			{ employeeCode: 'ACC001', employeeName: 'Asha Rao' },
			{ employeeCode: 'ACC002', employeeName: 'Vikram Shah' },
		]);
	});

	it('prefers a snapshot-frozen UAN over the master record', () => {
		const file = formatStatutoryFile(
			'ecr',
			[slip(snapshot({ uan: '999888777666' }), { ...IDENTITY, uan: null })],
			'2026-06',
			6
		);
		expect(file.body.startsWith('999888777666#~#')).toBe(true);
	});
});

describe('missing or unreviewed snapshot checks', () => {
	it('refuses legacy-priced slips with no snapshot', () => {
		for (const raw of [null, undefined, '', 'not json', { version: 2 }]) {
			const error = thrown(() =>
				formatStatutoryFile('epf', [slip(raw)], '2026-06', 6)
			);
			expect(error.code).toBe('statutory_snapshot_missing');
			expect(error.employees[0]?.employeeCode).toBe('ACC001');
		}
	});

	it('refuses evidence with a missing wage-basis key', () => {
		const incomplete = evidence();
		delete (incomplete as Record<string, number>).epsWage;
		const error = thrown(() =>
			formatStatutoryFile(
				'epf',
				[slip(snapshot({ statutoryEvidence: incomplete }))],
				'2026-06',
				6
			)
		);
		expect(error.code).toBe('statutory_evidence_missing');
		expect(error.missing).toEqual(['epsWage']);
	});

	it('skips only explicitly disabled statutes when evidence is null', () => {
		const disabled = snapshot({
			statutoryEvidence: null,
			epfEnabled: false,
			esiEnabled: false,
			lwfEnabled: false,
		});
		expect(
			thrown(() => formatStatutoryFile('epf', [slip(disabled)], '2026-06', 6))
				.code
		).toBe('statutory_no_rows');
		expect(
			thrown(() => formatStatutoryFile('esi', [slip(disabled)], '2026-06', 6))
				.code
		).toBe('statutory_no_rows');
		expect(
			thrown(() => formatStatutoryFile('lwf', [slip(disabled)], '2026-06', 6))
				.code
		).toBe('statutory_no_rows');
	});

	it('refuses null evidence without the matching explicit disable flag', () => {
		const unreviewed = snapshot({ statutoryEvidence: null, epfEnabled: false });
		const error = thrown(() =>
			formatStatutoryFile('esi', [slip(unreviewed)], '2026-06', 6)
		);
		expect(error.code).toBe('statutory_evidence_missing');
		expect(error.missing).toEqual(['statutoryEvidence']);
	});
});

describe('ESIC register CSV', () => {
	it('formats a covered employee with the stored split and total', () => {
		const file = formatStatutoryFile('esi', [slip(snapshot())], '2026-06', 6);

		expect(file.filename).toBe('ESIC_Register_2026-06.csv');
		expect(csvRows(file.body)[1]).toBe(
			'ACC001,3100012345000001,Engineering,Engineer,15000.00,112.50,487.50,600.00,Covered,INR'
		);
	});

	it('marks full-cycle wages over the ceiling Exempt without needing the PwD flag', () => {
		const exempt = snapshot({
			isPersonWithDisability: undefined,
			statutoryEvidence: evidence({
				esiWagePaid: 22000,
				esiWageFullCycle: 22000,
				esiCeiling: 21000,
				esiCovered: 0,
			}),
		});
		const file = formatStatutoryFile('esi', [slip(exempt)], '2026-06', 6);
		expect(csvRows(file.body)[1]).toContain(',Exempt,INR');
	});

	it('marks a covered PwD employee PwD under the higher ceiling', () => {
		const pwd = snapshot({
			isPersonWithDisability: true,
			statutoryEvidence: evidence({
				esiWageFullCycle: 24000,
				esiCeiling: 25000,
			}),
		});
		const file = formatStatutoryFile('esi', [slip(pwd)], '2026-06', 6);
		expect(csvRows(file.body)[1]).toContain(',PwD,INR');
	});

	it('refuses a covered-status row when the reviewed PwD flag is absent', () => {
		const error = thrown(() =>
			formatStatutoryFile(
				'esi',
				[slip(snapshot({ isPersonWithDisability: undefined }))],
				'2026-06',
				6
			)
		);
		expect(error.code).toBe('statutory_data_missing');
		expect(error.missing).toEqual(['isPersonWithDisability']);
	});
});

describe('LWF register CSV', () => {
	it('shows Maharashtra June as a deduction month with evidence amounts', () => {
		const file = formatStatutoryFile('lwf', [slip(snapshot())], '2026-06', 6);

		expect(file.filename).toBe('LWF_Register_2026-06.csv');
		expect(csvRows(file.body)[1]).toBe(
			'ACC001,Engineering,Engineer,Maharashtra,Half-Yearly,25.00,75.00,100.00,Deducted,INR'
		);
	});

	it('shows Maharashtra July as a non-deduction month', () => {
		const file = formatStatutoryFile(
			'lwf',
			[
				slip(
					snapshot({
						statutoryEvidence: evidence({
							lwfEmployeeAmount: 0,
							lwfEmployerAmount: 0,
						}),
					})
				),
			],
			'2026-07',
			7
		);
		expect(csvRows(file.body)[1]).toBe(
			'ACC001,Engineering,Engineer,Maharashtra,Half-Yearly,0.00,0.00,0.00,Non-Deduction Month,INR'
		);
	});

	it('shows a reviewed exemption instead of the deduction', () => {
		const file = formatStatutoryFile(
			'lwf',
			[slip(snapshot({ lwfExempted: true }))],
			'2026-06',
			6
		);
		expect(csvRows(file.body)[1]).toContain(',Exempted,INR');
		expect(csvRows(file.body)[1]).toContain(',0.00,0.00,0.00,');
	});

	it('shows monthly-state LWF amounts from evidence in any month', () => {
		const haryana = snapshot({
			employmentState: 'Haryana',
			statutoryEvidence: evidence({
				lwfEmployeeAmount: 34,
				lwfEmployerAmount: 68,
			}),
		});
		const file = formatStatutoryFile('lwf', [slip(haryana)], '2026-04', 4);
		expect(csvRows(file.body)[1]).toBe(
			'ACC001,Engineering,Engineer,Haryana,Monthly,34.00,68.00,102.00,Deducted,INR'
		);
	});

	it('shows No LWF State for states outside the LWF schedule', () => {
		const file = formatStatutoryFile(
			'lwf',
			[slip(snapshot({ employmentState: 'Bihar' }))],
			'2026-06',
			6
		);
		expect(csvRows(file.body)[1]).toBe(
			'ACC001,Engineering,Engineer,Bihar,,0.00,0.00,0.00,No LWF State,INR'
		);
	});

	it('refuses when the reviewed employment state was not frozen', () => {
		const error = thrown(() =>
			formatStatutoryFile(
				'lwf',
				[slip(snapshot({ employmentState: undefined }))],
				'2026-06',
				6
			)
		);
		expect(error.code).toBe('statutory_data_missing');
		expect(error.missing).toEqual(['employmentState']);
	});
});
