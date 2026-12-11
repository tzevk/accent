import { describe, expect, it } from 'vitest';
import casesFixture from '../../../scripts/payroll/reference/cases.json';
import expectedFixture from '../../../scripts/payroll/reference/expected.json';
import {
	buildEcrFile,
	buildEpfRegisterRow,
	buildEsicRegisterRow,
	buildLwfRegisterRow,
	formatEsicRegisterCsv,
	formatLwfRegisterCsv,
	type EpfEcrEvidence,
} from './statutory-files';

const outcomes = expectedFixture.outcomes as Record<
	string,
	{
		slip: {
			earnings: { component: string; amount: string }[];
			deductions: { component: string; amount: string }[];
			gross: string;
			workingDays: string;
			paymentDays: string;
			leaveWithoutPay: string;
		};
		ecr: { filename: string; content: string; row_count: number };
	}
>;
const caseById = new Map(casesFixture.cases.map((c) => [c.id, c]));

const MONTH_NAMES = [
	'January',
	'February',
	'March',
	'April',
	'May',
	'June',
	'July',
	'August',
	'September',
	'October',
	'November',
	'December',
] as const;

function lastDayOfMonth(yearMonth: string): string {
	const [year, month] = yearMonth.split('-').map(Number);
	const last = new Date(Date.UTC(year ?? 0, month ?? 0, 0));
	return last.toISOString().slice(0, 10);
}

/**
 * Evidence built only from the captured synthetic slip in expected.json.
 * `capture.py` gave statutory cases a zero-padded string UAN (`%012d`),
 * the employee name as pf_name, and one Basic earning (the PF wage), with
 * joining on the fiscal start (2026-04-01) and no relieving date.
 */
function capturedEvidence(
	caseId: string,
	index: number
): { evidence: EpfEcrEvidence; filters: Parameters<typeof buildEcrFile>[1] } {
	const outcome = outcomes[caseId];
	const payrollCase = caseById.get(caseId);
	if (!outcome || !payrollCase || payrollCase.kind !== 'statutory') {
		throw new Error(`no captured statutory case ${caseId}`);
	}
	const pfWage = outcome.slip.earnings.find((row) =>
		row.component.includes('Basic')
	)?.amount;
	const employeeEpf = outcome.slip.deductions.find(
		(row) => row.component === 'Provident Fund'
	)?.amount;
	if (!pfWage || !employeeEpf) throw new Error('captured slip lacks PF');
	const [year, month] = payrollCase.month.split('-');
	const evidence: EpfEcrEvidence = {
		employeeId: `Reference Case ${String(index).padStart(2, '0')}`,
		uan: String(index).padStart(12, '0'),
		pfName: `Reference Case ${String(index).padStart(2, '0')}`,
		grossWages: outcome.slip.gross,
		pfWage,
		employeeEpf,
		voluntaryPf: '0',
		epfApplicable: payrollCase.epfApplicable ?? false,
		contributeOnActualPfWage: payrollCase.contributeOnActualPfWage ?? false,
		periodStartDate: `${payrollCase.month}-01`,
		periodEndDate: lastDayOfMonth(payrollCase.month),
		dateOfJoining: '2026-04-01',
		dateOfRelieving: null,
		leaveWithoutPayDays: outcome.slip.leaveWithoutPay,
		absentDays: '0',
		paymentDays: outcome.slip.paymentDays,
		totalWorkingDays: outcome.slip.workingDays,
		refundOfAdvances: '0',
	};
	return {
		evidence,
		filters: {
			company: 'Reference 501 Payroll',
			month: MONTH_NAMES[(Number(month) - 1) % 12],
			year,
		},
	};
}

describe('EPF ECR file (pinned India Payroll get_ecr_file)', () => {
	it.each([
		['statutory-esi-at-ceiling', 6],
		['statutory-esi-above-ceiling', 7],
		['statutory-epf-revised-pt-at-threshold', 8],
	] as const)(
		'reproduces the captured %s ECR bytes, filename and row count',
		(caseId, index) => {
			const expected = outcomes[caseId]?.ecr;
			const { evidence, filters } = capturedEvidence(caseId, index);
			const file = buildEcrFile([evidence], filters);
			expect(file).toEqual({
				filename: expected?.filename,
				content: expected?.content,
				rowCount: expected?.row_count,
			});
			// Actual bytes: one line, eleven fields, no header, no newline.
			expect(file.content.split('\n')).toHaveLength(1);
			expect(file.content.split('#~#')).toHaveLength(11);
			expect(file.content.endsWith('\n')).toBe(false);
		}
	);

	it('joins multiple members with newlines and preserves string UANs', () => {
		const first = capturedEvidence('statutory-esi-at-ceiling', 6);
		const second = capturedEvidence('statutory-esi-above-ceiling', 7);
		const file = buildEcrFile([first.evidence, second.evidence], first.filters);
		expect(file.rowCount).toBe(2);
		expect(file.content).toBe(
			`${outcomes['statutory-esi-at-ceiling']?.ecr.content}\n${outcomes['statutory-esi-above-ceiling']?.ecr.content}`
		);
		expect(file.content.startsWith('000000000006#~#')).toBe(true);
	});

	it('hard-fails when a member UAN is missing, naming the employee', () => {
		const { evidence, filters } = capturedEvidence(
			'statutory-esi-at-ceiling',
			6
		);
		expect(() => buildEcrFile([{ ...evidence, uan: null }], filters)).toThrow(
			/Universal Account Number is missing.*Reference Case 06/
		);
		expect(() => buildEcrFile([{ ...evidence, uan: '   ' }], filters)).toThrow(
			/Universal Account Number is missing/
		);
	});

	it('hard-fails when the member name for the ECR is missing', () => {
		const { evidence, filters } = capturedEvidence(
			'statutory-esi-at-ceiling',
			6
		);
		expect(() => buildEcrFile([{ ...evidence, pfName: '' }], filters)).toThrow(
			/member name.*Reference Case 06/i
		);
	});

	it('rejects missing or negative wage evidence instead of inventing figures', () => {
		const { evidence } = capturedEvidence('statutory-esi-at-ceiling', 6);
		expect(() =>
			buildEpfRegisterRow({
				...evidence,
				pfWage: undefined as unknown as string,
			})
		).toThrow(/pf wage/i);
		expect(() =>
			buildEpfRegisterRow({ ...evidence, grossWages: '-1' })
		).toThrow(/gross wages.*negative/i);
		expect(() =>
			buildEpfRegisterRow({ ...evidence, periodStartDate: '2026-02-30' })
		).toThrow(/period start date/i);
	});

	it('excludes non-EPF-applicable rows and files an empty result', () => {
		const { evidence, filters } = capturedEvidence(
			'statutory-esi-at-ceiling',
			6
		);
		expect(buildEpfRegisterRow({ ...evidence, epfApplicable: false })).toBe(
			null
		);
		expect(
			buildEcrFile([{ ...evidence, epfApplicable: false }], filters)
		).toEqual({
			filename: 'ECR_Reference_501_Payroll_August_2026.txt',
			content: '',
			rowCount: 0,
		});
	});

	it('requires a company when multi-company payroll is enabled', () => {
		const { evidence } = capturedEvidence('statutory-esi-at-ceiling', 6);
		expect(() =>
			buildEcrFile([evidence], {
				month: 'August',
				year: '2026',
				multiCompanyEnabled: true,
			})
		).toThrow(/Select a Company/);
	});

	it('caps September 2026 PF wages per ceiling day-share, not by the weighted ceiling', () => {
		// Hand-derived from epf.py: ceilings [(15000,16/30),(25000,14/30)];
		// PF wage 20000 -> capped 15000*16/30 + 20000*14/30 = 17333.33;
		// EPS wage only under the 25000 ceiling: 20000*14/30 = 9333.33.
		const { evidence } = capturedEvidence('statutory-esi-above-ceiling', 7);
		const row = buildEpfRegisterRow({
			...evidence,
			grossWages: '20000',
			pfWage: '20000',
			employeeEpf: '2400',
		});
		expect(row?.edliWages.toString()).toBe('17333.33');
		expect(row?.epfWages.toString()).toBe('17333.33');
		expect(row?.epsWages.toString()).toBe('9333.33');
		// EPS: 9333.33 * 0.0833 = 777.466389 -> 777 (EPFO half-up).
		expect(row?.epsContribution.toString()).toBe('777');
		// Employer total 17333.33 * 0.12 = 2079.9996 -> 2080; diff 2080-777.
		expect(row?.employerEpfDiff.toString()).toBe('1303');
	});

	it('rounds EPS at ₹15,000 half-up to ₹1,250 (pinned _epfo_round comment)', () => {
		const { evidence } = capturedEvidence('statutory-esi-at-ceiling', 6);
		const row = buildEpfRegisterRow({
			...evidence,
			grossWages: '15000',
			pfWage: '15000',
			employeeEpf: '1800',
		});
		expect(row?.epsWages.toString()).toBe('15000');
		expect(row?.epsContribution.toString()).toBe('1250');
		expect(row?.employerEpfDiff.toString()).toBe('550');
	});

	it('formats ECR integers with Python round() half-even semantics', () => {
		// _fmt_int uses Python round(): 100.5 -> 100 (even), 101.5 -> 102.
		const { evidence, filters } = capturedEvidence(
			'statutory-esi-at-ceiling',
			6
		);
		const even = buildEcrFile(
			[{ ...evidence, grossWages: '100.5', pfWage: '0', employeeEpf: '0' }],
			filters
		).content.split('#~#');
		const odd = buildEcrFile(
			[{ ...evidence, grossWages: '101.5', pfWage: '0', employeeEpf: '0' }],
			filters
		).content.split('#~#');
		expect(even[2]).toBe('100');
		expect(odd[2]).toBe('102');
	});

	it('uses contribute-on-actual PF wage for EPF wages but capped EDLI wages', () => {
		const { evidence } = capturedEvidence('statutory-esi-at-ceiling', 6);
		const row = buildEpfRegisterRow({
			...evidence,
			grossWages: '25000',
			pfWage: '25000',
			employeeEpf: '3000',
			contributeOnActualPfWage: true,
		});
		expect(row?.epfWages.toString()).toBe('25000');
		expect(row?.edliWages.toString()).toBe('15000');
		expect(row?.epsWages.toString()).toBe('0');
		expect(row?.employerEpfDiff.toString()).toBe('3000');
	});

	it('derives NCP days from payment days only when LWP and absence are both zero', () => {
		const { evidence } = capturedEvidence('statutory-esi-at-ceiling', 6);
		const fallback = buildEpfRegisterRow({
			...evidence,
			paymentDays: '28',
			totalWorkingDays: '31',
		});
		expect(fallback?.ncpDays.toString()).toBe('3');
		const recorded = buildEpfRegisterRow({
			...evidence,
			leaveWithoutPayDays: '1.5',
			absentDays: '0.5',
			paymentDays: '28',
			totalWorkingDays: '31',
		});
		expect(recorded?.ncpDays.toString()).toBe('2');
	});
});

// No ESIC/LWF file bytes were captured in expected.json (ESIC slip amounts
// were; LWF was disabled). The literals below are hand-derived from the
// pinned esic_register.py/.js and lwf_register.py/.js sources.
describe('ESIC register CSV (pinned esic_register)', () => {
	const esicHeaders =
		'Employee,ESIC IP Number,Gross Wages,Employee Contribution (0.75%),Employer Contribution (3.25%),Total Contribution (4%),Coverage Status';

	it('reproduces the captured at-ceiling slip amounts as CSV bytes', () => {
		const row = buildEsicRegisterRow({
			employeeId: 'Reference Case 06',
			esicCardNo: null,
			esiWages: '21000',
			fullCycleEsiWages: '21000',
			isPersonWithDisability: false,
		});
		expect(row.coverageStatus).toBe('Covered');
		expect(row.employeeContribution.toString()).toBe('157.5');
		expect(row.employerContribution.toString()).toBe('682.5');
		expect(row.totalContribution.toString()).toBe('840');
		const file = formatEsicRegisterCsv([row], {
			company: 'Reference 501 Payroll',
			month: 'August',
			year: '2026',
		});
		expect(file).toEqual({
			filename: 'ESIC_Register_Reference_501_Payroll_August_2026.csv',
			content: `${esicHeaders}\nReference Case 06,,21000,157.5,682.5,840,Covered`,
			rowCount: 1,
		});
	});

	it('marks wages above ₹21,000 Exempt with zero shares (captured barrier)', () => {
		const row = buildEsicRegisterRow({
			employeeId: 'Reference Case 07',
			esicCardNo: null,
			esiWages: '21001',
			fullCycleEsiWages: '21001',
			isPersonWithDisability: false,
		});
		expect(row.coverageStatus).toBe('Exempt');
		const file = formatEsicRegisterCsv([row], {
			company: 'Reference 501 Payroll',
			month: 'September',
			year: '2026',
		});
		expect(file.content).toBe(
			`${esicHeaders}\nReference Case 07,,21001,0,0,0,Exempt`
		);
	});

	it('applies the ₹25,000 disability ceiling at and above the barrier', () => {
		const covered = buildEsicRegisterRow({
			employeeId: 'EMP-PWD-1',
			esicCardNo: '1234567890',
			esiWages: '25000',
			fullCycleEsiWages: '25000',
			isPersonWithDisability: true,
		});
		expect(covered.coverageStatus).toBe('PwD');
		expect(covered.employeeContribution.toString()).toBe('187.5');
		expect(covered.employerContribution.toString()).toBe('812.5');
		expect(covered.totalContribution.toString()).toBe('1000');
		const exempt = buildEsicRegisterRow({
			employeeId: 'EMP-PWD-1',
			esicCardNo: '1234567890',
			esiWages: '25001',
			fullCycleEsiWages: '25001',
			isPersonWithDisability: true,
		});
		expect(exempt.coverageStatus).toBe('Exempt');
		expect(exempt.totalContribution.toString()).toBe('0');
	});

	it('judges coverage on the full-cycle wage but levies on the paid wage', () => {
		const row = buildEsicRegisterRow({
			employeeId: 'EMP-1',
			esiWages: '10000',
			fullCycleEsiWages: '21001',
			isPersonWithDisability: false,
		});
		expect(row.coverageStatus).toBe('Exempt');
		const paid = buildEsicRegisterRow({
			employeeId: 'EMP-1',
			esiWages: '10000',
			fullCycleEsiWages: '20000',
			isPersonWithDisability: false,
		});
		expect(paid.coverageStatus).toBe('Covered');
		expect(paid.employeeContribution.toString()).toBe('75');
		expect(paid.employerContribution.toString()).toBe('325');
	});

	it('rejects missing wage evidence and a non-boolean PwD flag', () => {
		expect(() =>
			buildEsicRegisterRow({
				employeeId: 'EMP-1',
				esiWages: undefined as unknown as string,
				fullCycleEsiWages: '10000',
				isPersonWithDisability: false,
			})
		).toThrow(/ESI wage/i);
		expect(() =>
			buildEsicRegisterRow({
				employeeId: 'EMP-1',
				esiWages: '10000',
				fullCycleEsiWages: '10000',
				isPersonWithDisability: undefined as unknown as boolean,
			})
		).toThrow(/disability/i);
	});

	it('refuses an empty ESIC export, matching the pinned JS button', () => {
		expect(() => formatEsicRegisterCsv([], {})).toThrow(/No ESIC data/);
	});
});

describe('LWF register CSV (pinned lwf_register)', () => {
	const lwfHeaders =
		'Employee,Department,Designation,Work State,LWF Frequency,Employee LWF (₹),Employer LWF (₹),Total LWF (₹),Deduction Status';

	function lwfRow(overrides: Parameters<typeof buildLwfRegisterRow>[0]) {
		return buildLwfRegisterRow({
			employeeId: 'EMP-1',
			department: null,
			designation: null,
			workState: 'Karnataka',
			lwfExempted: false,
			periodStartDate: '2026-12-01',
			...overrides,
		});
	}

	it('deducts annual Karnataka LWF only in December', () => {
		const row = lwfRow({});
		expect(row).toMatchObject({
			frequency: 'Annual',
			deductionStatus: 'Deducted',
		});
		expect(row.employeeLwf.toString()).toBe('50');
		expect(row.employerLwf.toString()).toBe('100');
		expect(row.totalLwf.toString()).toBe('150');
		const file = formatLwfRegisterCsv([row], {
			company: 'Reference 501 Payroll',
			month: 'December',
			year: '2026',
		});
		expect(file).toEqual({
			filename: 'LWF_Register_Reference_501_Payroll_December_2026.csv',
			content: `${lwfHeaders}\nEMP-1,"","","Karnataka",Annual,50,100,150,Deducted`,
			rowCount: 1,
		});
		const october = lwfRow({ periodStartDate: '2026-10-01' });
		expect(october.deductionStatus).toBe('Non-Deduction Month');
		expect(october.frequency).toBe('Annual');
		expect(october.totalLwf.toString()).toBe('0');
	});

	it('applies monthly and half-yearly state frequencies from the pinned table', () => {
		const haryana = lwfRow({
			workState: 'Haryana',
			periodStartDate: '2026-10-01',
		});
		expect(haryana).toMatchObject({
			frequency: 'Monthly',
			deductionStatus: 'Deducted',
		});
		expect(haryana.totalLwf.toString()).toBe('102');
		const maharashtraJune = lwfRow({
			workState: 'Maharashtra',
			periodStartDate: '2026-06-01',
		});
		expect(maharashtraJune).toMatchObject({
			frequency: 'Half-Yearly',
			deductionStatus: 'Deducted',
		});
		expect(maharashtraJune.totalLwf.toString()).toBe('100');
		const maharashtraJuly = lwfRow({
			workState: 'Maharashtra',
			periodStartDate: '2026-07-01',
		});
		expect(maharashtraJuly.deductionStatus).toBe('Non-Deduction Month');
	});

	it('reports exempted and no-LWF-state rows with zero shares', () => {
		const exempted = lwfRow({ lwfExempted: true });
		expect(exempted).toMatchObject({
			frequency: 'Annual',
			deductionStatus: 'Exempted',
		});
		expect(exempted.totalLwf.toString()).toBe('0');
		const noState = lwfRow({ workState: null });
		expect(noState).toMatchObject({
			workState: '',
			frequency: '',
			deductionStatus: 'No LWF State',
		});
		const unknown = lwfRow({ workState: 'Bihar' });
		expect(unknown.workState).toBe('Bihar');
		expect(unknown.deductionStatus).toBe('No LWF State');
	});

	it('always quotes department, designation and work state with doubled quotes', () => {
		const row = lwfRow({
			employeeId: 'EMP-2',
			department: 'Ops "Core", West',
			designation: 'Lead',
			workState: 'Haryana',
			periodStartDate: '2026-01-01',
		});
		const file = formatLwfRegisterCsv([row], {
			company: 'Reference 501 Payroll',
			month: 'January',
			year: '2026',
		});
		expect(file.content).toBe(
			`${lwfHeaders}\nEMP-2,"Ops ""Core"", West","Lead","Haryana",Monthly,34,68,102,Deducted`
		);
	});

	it('rejects a missing period date and an empty export', () => {
		expect(() =>
			buildLwfRegisterRow({
				employeeId: 'EMP-1',
				workState: 'Karnataka',
				lwfExempted: false,
				periodStartDate: undefined as unknown as string,
			})
		).toThrow(/period start date/i);
		expect(() => formatLwfRegisterCsv([], {})).toThrow(/No LWF data/);
	});
});
