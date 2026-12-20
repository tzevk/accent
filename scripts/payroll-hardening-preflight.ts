import type { Connection, RowDataPacket } from 'mysql2/promise';

export const PAYROLL_HARDENING_MIGRATION_NAME =
	'20261217095914_salary_profile_hardening';

const EMPLOYMENT_STATES = [
	'Andhra Pradesh',
	'Assam',
	'Bihar',
	'Chandigarh',
	'Chhattisgarh',
	'Delhi',
	'Goa',
	'Gujarat',
	'Haryana',
	'Jharkhand',
	'Karnataka',
	'Kerala',
	'Madhya Pradesh',
	'Maharashtra',
	'Meghalaya',
	'Odisha',
	'Punjab',
	'Sikkim',
	'Tamil Nadu',
	'Telangana',
	'Tripura',
	'West Bengal',
] as const;

const FLAG_COLUMNS = [
	'is_active',
	'is_manual_override',
	'pf_applicable',
	'esic_applicable',
	'pt_applicable',
	'mlwf_applicable',
	'retention_applicable',
	'bonus_applicable',
	'monthly_bonus',
	'incentive_applicable',
	'insurance_applicable',
] as const;

const NULLABLE_FLAG_COLUMNS = [
	'eps_member',
	'contribute_on_actual_pf_wage',
	'is_person_with_disability',
	'lwf_exempted',
	'pt_exempted',
] as const;

const NONNEGATIVE_COLUMNS = [
	'gross',
	'gross_salary',
	'employer_cost',
	'basic_plus_da',
	'basic',
	'da',
	'hra',
	'conveyance',
	'call_allowance',
	'other_allowances',
	'monthly_earnings',
	'hourly_wage',
	'pf_employee',
	'esic_employee',
	'pf_employer',
	'esic_employer',
	'pt',
	'mlwf',
	'mlwf_employer',
	'retention',
	'insurance',
	'bonus',
	'incentive',
	'daily_rate',
	'hourly_rate',
	'contract_amount',
	'lumpsum_amount',
	'loan_amount',
	'loan_amount_per_month',
	'loan_total_amount',
	'advance_amount',
] as const;

function column(name: string): string {
	return `\`${name}\``;
}

function sqlStringList(values: readonly string[]): string {
	return values.map((value) => `'${value.replaceAll("'", "''")}'`).join(', ');
}

interface CheckDefinition {
	name: string;
	predicate: string;
}

const CHECK_DEFINITIONS: readonly CheckDefinition[] = [
	{
		name: 'chk_employee_salary_profile_pay_basis',
		predicate: `${column('pay_basis')} IS NULL OR ${column('pay_basis')} IN ('monthly', 'hourly')`,
	},
	{
		name: 'chk_employee_salary_profile_pay_terms',
		predicate: [
			`(${column('pay_basis')} IS NULL AND ${column('monthly_earnings')} IS NULL AND ${column('hourly_wage')} IS NULL)`,
			`(${column('pay_basis')} = 'monthly' AND ${column('monthly_earnings')} IS NOT NULL AND ${column('hourly_wage')} IS NULL)`,
			`(${column('pay_basis')} = 'hourly' AND ${column('hourly_wage')} IS NOT NULL AND ${column('monthly_earnings')} IS NULL)`,
		].join(' OR '),
	},
	{
		name: 'chk_employee_salary_profile_effective_range',
		predicate: `${column('effective_to')} IS NULL OR ${column('effective_to')} >= ${column('effective_from')}`,
	},
	{
		name: 'chk_employee_salary_profile_employment_state',
		predicate: `${column('employment_state')} IS NULL OR ${column('employment_state')} IN (${sqlStringList(EMPLOYMENT_STATES)})`,
	},
	{
		name: 'chk_employee_salary_profile_gender',
		predicate: `${column('employee_gender')} IS NULL OR ${column('employee_gender')} IN ('Male', 'Female', 'Other')`,
	},
	{
		name: 'chk_employee_salary_profile_flags',
		predicate: [
			...FLAG_COLUMNS.map((name) => `(${column(name)} IN (0, 1))`),
			...NULLABLE_FLAG_COLUMNS.map(
				(name) => `(${column(name)} IS NULL OR ${column(name)} IN (0, 1))`
			),
		].join(' AND '),
	},
	{
		name: 'chk_employee_salary_profile_nonnegative',
		predicate: NONNEGATIVE_COLUMNS.map(
			(name) => `(${column(name)} IS NULL OR ${column(name)} >= 0)`
		).join(' AND '),
	},
	{
		name: 'chk_employee_salary_profile_tds_percentage',
		predicate: `${column('tds_percentage')} IS NULL OR (${column('tds_percentage')} >= 0 AND ${column('tds_percentage')} <= 100)`,
	},
];

export const PAYROLL_HARDENING_CHECK_NAMES = CHECK_DEFINITIONS.map(
	(definition) => definition.name
);

interface DuplicateKeyDefinition {
	name: string;
	expression: string;
}

const DUPLICATE_KEY_DEFINITIONS: readonly DuplicateKeyDefinition[] = [
	{
		name: 'uq_employees_pan_normalized',
		expression: `NULLIF(UPPER(TRIM(${column('pan')})), '')`,
	},
	{
		name: 'uq_employees_esi_no_normalized',
		expression: `NULLIF(TRIM(${column('esi_no')}), '')`,
	},
	{
		name: 'uq_employees_smartoffice_code_normalized',
		expression: `NULLIF(TRIM(${column('smartoffice_code')}), '')`,
	},
];

export const PAYROLL_HARDENING_UNIQUE_KEY_NAMES = DUPLICATE_KEY_DEFINITIONS.map(
	(definition) => definition.name
);

export interface PayrollHardeningCheckResult {
	name: string;
	violations: number;
}

export interface PayrollHardeningDuplicateKeyResult {
	name: string;
	duplicateGroups: number;
	duplicateRows: number;
}

export interface PayrollHardeningPreflightReport {
	checks: PayrollHardeningCheckResult[];
	duplicateKeys: PayrollHardeningDuplicateKeyResult[];
}

const CHECK_QUERY = `
SELECT
  ${CHECK_DEFINITIONS.map(
		({ name, predicate }) =>
			`COUNT(CASE WHEN (${predicate}) = 0 THEN 1 END) AS ${column(name)}`
	).join(',\n  ')}
FROM ${column('employee_salary_profile')}`;

const DUPLICATE_KEY_QUERY = DUPLICATE_KEY_DEFINITIONS.map(
	({ name, expression }, index) => `
SELECT
  '${name}' AS ${column('key_name')},
  COUNT(*) AS ${column('duplicate_groups')},
  COALESCE(SUM(${column('row_count')}), 0) AS ${column('duplicate_rows')}
FROM (
  SELECT COUNT(*) AS ${column('row_count')}
  FROM ${column('employees')}
  WHERE ${expression} IS NOT NULL
  GROUP BY ${expression}
  HAVING COUNT(*) > 1
) AS ${column(`duplicate_group_${String(index)}`)}`
).join('\nUNION ALL');

function parseCount(value: unknown, label: string): number {
	let numeric = Number.NaN;
	if (typeof value === 'number') {
		numeric = value;
	} else if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
		numeric = Number(value.trim());
	}
	if (!Number.isSafeInteger(numeric) || numeric < 0) {
		throw new Error(
			`Payroll hardening preflight could not verify ${label}: ` +
				'the database returned an invalid count; refusing to treat it as zero.'
		);
	}
	return numeric;
}

async function queryRows(
	connection: Connection,
	query: string,
	label: string
): Promise<RowDataPacket[]> {
	let rows: RowDataPacket[];
	try {
		const result = await connection.query<RowDataPacket[]>(query);
		rows = result[0];
	} catch (error) {
		throw new Error(
			`Payroll hardening preflight could not read ${label}: ` +
				(error instanceof Error ? error.message : String(error)),
			{ cause: error }
		);
	}
	if (!Array.isArray(rows)) {
		throw new Error(
			`Payroll hardening preflight could not verify ${label}: ` +
				'the database returned an invalid row set; refusing to assume it is clean.'
		);
	}
	return rows;
}

export async function inspectPayrollHardeningPreflight(
	connection: Connection
): Promise<PayrollHardeningPreflightReport> {
	const [checkRow] = await queryRows(
		connection,
		CHECK_QUERY,
		'employee_salary_profile CHECK constraints'
	);
	if (checkRow === undefined) {
		throw new Error(
			'Payroll hardening preflight could not verify employee_salary_profile ' +
				'CHECK constraints: the database returned no row; refusing to assume it is clean.'
		);
	}

	const checks = CHECK_DEFINITIONS.map(({ name }) => ({
		name,
		violations: parseCount(checkRow[name], `CHECK ${name} violations`),
	}));

	const duplicateRows = await queryRows(
		connection,
		DUPLICATE_KEY_QUERY,
		'employees normalized unique keys'
	);
	const rowsByKey = new Map<string, RowDataPacket>();
	for (const row of duplicateRows) {
		const keyName = row.key_name;
		if (
			typeof keyName !== 'string' ||
			!PAYROLL_HARDENING_UNIQUE_KEY_NAMES.includes(keyName) ||
			rowsByKey.has(keyName)
		) {
			throw new Error(
				'Payroll hardening preflight could not verify employees normalized ' +
					'unique keys: the database returned an unexpected duplicate-key result; ' +
					'refusing to assume it is clean.'
			);
		}
		rowsByKey.set(keyName, row);
	}

	const duplicateKeys = DUPLICATE_KEY_DEFINITIONS.map(({ name }) => {
		const row = rowsByKey.get(name);
		if (row === undefined) {
			throw new Error(
				`Payroll hardening preflight could not verify duplicate key ${name}: ` +
					'the database omitted the result; refusing to assume it is clean.'
			);
		}
		const duplicateGroups = parseCount(
			row.duplicate_groups,
			`duplicate key ${name} group count`
		);
		const duplicateRowsCount = parseCount(
			row.duplicate_rows,
			`duplicate key ${name} row count`
		);
		if (
			duplicateGroups === 0
				? duplicateRowsCount !== 0
				: duplicateRowsCount < duplicateGroups * 2
		) {
			throw new Error(
				`Payroll hardening preflight could not verify duplicate key ${name}: ` +
					'the database returned inconsistent group and row counts; ' +
					'refusing to assume it is clean.'
			);
		}
		return {
			name,
			duplicateGroups,
			duplicateRows: duplicateRowsCount,
		};
	});

	return { checks, duplicateKeys };
}

function preflightFailureMessage(
	report: PayrollHardeningPreflightReport
): string | null {
	const failedChecks = report.checks.filter((check) => check.violations > 0);
	const failedKeys = report.duplicateKeys.filter(
		(key) => key.duplicateGroups > 0
	);
	if (failedChecks.length === 0 && failedKeys.length === 0) {
		return null;
	}

	const lines = [
		`Payroll hardening preflight failed before ${PAYROLL_HARDENING_MIGRATION_NAME}; no migration SQL was executed.`,
		'Correct the affected rows identified below and rerun the migration. This preflight reports only counts (no personal identifiers or salary values) and never modifies rows, ledgers, or migration files.',
	];
	if (failedChecks.length > 0) {
		lines.push('CHECK constraint violations in employee_salary_profile:');
		lines.push(
			...failedChecks.map(
				(check) => `- ${check.name}: ${String(check.violations)} row(s)`
			)
		);
	}
	if (failedKeys.length > 0) {
		lines.push('Duplicate normalized unique keys in employees:');
		lines.push(
			...failedKeys.map(
				(key) =>
					`- ${key.name}: ${String(key.duplicateGroups)} duplicate group(s), ` +
					`${String(key.duplicateRows)} row(s)`
			)
		);
	}
	return lines.join('\n');
}

export async function assertPayrollHardeningPreflight(
	connection: Connection
): Promise<PayrollHardeningPreflightReport> {
	const report = await inspectPayrollHardeningPreflight(connection);
	const failure = preflightFailureMessage(report);
	if (failure !== null) {
		throw new Error(failure);
	}
	return report;
}
