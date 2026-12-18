import { formatDateNumeric, formatMonth } from '@/lib/format';
import {
	normalizedSlipFigures,
	recordedSlipComponents,
	slipAbsentDaysLabel,
	tdsRoundingDetail,
} from '@/lib/payroll';

/** A recorded component amount at two decimals; zero/absent prints blank. */
const slipAmount = (v) => {
	const n = Number(v);
	return Number.isFinite(n) && n !== 0 ? n.toFixed(2) : '';
};

/**
 * What the document says when the slip's salary history cannot establish a
 * single agreement. The money below is still the slip's recorded snapshot, so
 * the notice explains the limitation without offering a repair or a guess.
 */
const SALARY_CONTEXT_NOTICE = {
	unavailable:
		'The salary agreement for this month could not be confirmed. The amounts below are the recorded Payroll Slip figures and are shown unchanged.',
	ambiguous:
		'More than one salary agreement covers this month. The amounts below are the recorded Payroll Slip figures and are shown unchanged.',
};

/**
 * The printable Payroll Slip document — company banner, earnings/deductions
 * tables and net-pay footer for one month's slip.
 *
 * Rendered by the /admin/payroll/slips/[id] detail route, so a slip has exactly
 * one rendering.
 */
export default function PayrollSlipDocument({ slip }) {
	if (!slip) return null;

	// GROSS / DEDUCTION / NET come from the shared derivation, so this document
	// prints the numbers the slips listing and the PDFs report. The cells used to
	// print the stored DECIMAL strings, so keep two decimals to hold the same
	// characters on screen. Every component row below reads the one recorded-
	// components derivation (#513): stored PT verbatim, the snapshot's
	// overtime amount and recoveries split, the signed adjustment
	// line, and employer costs — the figures the PDFs and Excel print.
	const figures = normalizedSlipFigures(slip);
	const components = recordedSlipComponents(slip, { figures });
	const { gross, deductionsTotal: deductions, net } = components;
	const tdsRounding = tdsRoundingDetail(slip);
	const lwfAmount = components.deductions.find((d) => d.code === 'lwf')?.amount;
	// Recorded basis earnings (#509): hourly regular pay / single-component
	// monthly earnings have no industry head column, so the document prints
	// the recorded-components line itself.
	const basisEarning = (code) =>
		components.earnings.find((row) => row.code === code);
	const hourlyRegular = basisEarning('hourly_regular');
	const monthlyEarningsLine = basisEarning('monthly_earnings');
	const salaryNotice = SALARY_CONTEXT_NOTICE[slip.salary_context?.state] ?? '';

	return (
		<div
			className="min-w-[740px] overflow-hidden rounded-md border-2 bg-[#ffffff] text-[#17121a] [color-scheme:light] [overflow-wrap:anywhere] print:min-w-0"
			style={{ borderColor: '#64126D' }}
		>
			{/* Company Header Banner */}
			<div
				className="flex items-center"
				style={{
					background: '#64126D',
					padding: '14px 20px',
				}}
			>
				<div className="w-[80px] mr-4 bg-[#ffffff] rounded-md p-1.5">
					<img
						src="/accent-logo.png"
						alt="Accent Logo"
						className="w-full h-auto"
					/>
				</div>
				<div className="flex-1 text-center">
					<h1 className="text-[20px] font-extrabold text-white">
						ACCENT TECHNO SOLUTIONS PVT LTD
					</h1>
					<p className="text-[10px] text-purple-200 font-medium leading-relaxed">
						17/130, ANAND NAGAR, NEHRU ROAD, VAKOLA, SANTACRUZ (E),
					</p>
					<p className="text-[10px] text-purple-200 font-medium leading-relaxed">
						MUMBAI,MAHARASHTRA - 400055
					</p>
					<p className="text-[10px] text-purple-200 font-medium leading-relaxed">
						Mobile: 9324670725
					</p>
				</div>
			</div>

			{/* Month Title Bar */}
			<div
				className="px-3 py-1.5 font-bold text-center text-xs"
				style={{
					background: '#f3e5f5',
					color: '#64126D',
					borderBottom: '2px solid #64126D',
				}}
			>
				PAYROLL SLIP FOR THE MONTH OF {formatMonth(slip.month).toUpperCase()}
			</div>

			{salaryNotice && (
				<div
					role="note"
					className="px-3 py-1.5 text-[10px] font-medium leading-snug"
					style={{
						background: '#fffbeb',
						color: '#92400e',
						borderBottom: '1px solid #fcd34d',
					}}
				>
					{salaryNotice}
				</div>
			)}

			{/* Employee Info Table */}
			<table className="w-full border-collapse text-xs">
				<colgroup>
					<col style={{ width: '12%' }} />
					<col style={{ width: '15%' }} />
					<col style={{ width: '12%' }} />
					<col style={{ width: '13%' }} />
					<col style={{ width: '13%' }} />
					<col style={{ width: '13%' }} />
					<col style={{ width: '11%' }} />
					<col style={{ width: '11%' }} />
				</colgroup>
				<tbody>
					<tr>
						<td
							className="px-2 py-1.5 font-bold text-[10px]"
							style={{
								border: '1px solid #d8b4fe',
								background: '#faf5ff',
								color: '#64126D',
							}}
						>
							NAME :
						</td>
						<td
							className="px-2 py-1.5 bg-[#ffffff]"
							style={{ border: '1px solid #d8b4fe' }}
						>
							{slip.employee_name || ''}
						</td>
						<td
							className="px-2 py-1.5 font-bold text-[10px]"
							style={{
								border: '1px solid #d8b4fe',
								background: '#faf5ff',
								color: '#64126D',
							}}
						>
							DESIGNATION :
						</td>
						<td
							className="px-2 py-1.5 bg-[#ffffff]"
							style={{ border: '1px solid #d8b4fe' }}
						>
							{slip.designation || slip.position || ''}
						</td>
						<td
							className="px-2 py-1.5 font-bold text-[10px]"
							style={{
								border: '1px solid #d8b4fe',
								background: '#faf5ff',
								color: '#64126D',
							}}
						>
							TOTAL DAYS :
						</td>
						<td
							className="px-2 py-1.5 bg-[#ffffff]"
							style={{ border: '1px solid #d8b4fe' }}
						>
							{slip.standard_working_days || ''}
						</td>
						<td
							className="px-2 py-1.5 font-bold text-[10px]"
							style={{
								border: '1px solid #d8b4fe',
								background: '#faf5ff',
								color: '#64126D',
							}}
						>
							TOTAL PAID LEAVES :
						</td>
						<td
							className="px-2 py-1.5 bg-[#ffffff]"
							style={{ border: '1px solid #d8b4fe' }}
						>
							{slip.pl_total || 21}
						</td>
					</tr>
					<tr>
						<td
							className="px-2 py-1.5 font-bold text-[10px]"
							style={{
								border: '1px solid #d8b4fe',
								background: '#faf5ff',
								color: '#64126D',
							}}
						>
							DEPARTMENT :
						</td>
						<td
							className="px-2 py-1.5 bg-[#ffffff]"
							style={{ border: '1px solid #d8b4fe' }}
						>
							{slip.department || ''}
						</td>
						<td
							className="px-2 py-1.5 font-bold text-[10px]"
							style={{
								border: '1px solid #d8b4fe',
								background: '#faf5ff',
								color: '#64126D',
							}}
						>
							DATE OF JOINING :
						</td>
						<td
							className="px-2 py-1.5 bg-[#ffffff]"
							style={{ border: '1px solid #d8b4fe' }}
						>
							{slip.joining_date ? formatDateNumeric(slip.joining_date) : ''}
						</td>
						<td
							className="px-2 py-1.5 font-bold text-[10px]"
							style={{
								border: '1px solid #d8b4fe',
								background: '#faf5ff',
								color: '#64126D',
							}}
						>
							PRESENT DAYS :
						</td>
						<td
							className="px-2 py-1.5 bg-[#ffffff]"
							style={{ border: '1px solid #d8b4fe' }}
						>
							{slip.payable_days || ''}
						</td>
						<td
							className="px-2 py-1.5 font-bold text-[10px]"
							style={{
								border: '1px solid #d8b4fe',
								background: '#faf5ff',
								color: '#64126D',
							}}
						>
							PL USED :
						</td>
						<td
							className="px-2 py-1.5 bg-[#ffffff]"
							style={{ border: '1px solid #d8b4fe' }}
						>
							{slip.pl_used || 0}
						</td>
					</tr>
					<tr>
						<td
							className="px-2 py-1.5 font-bold text-[10px]"
							style={{
								border: '1px solid #d8b4fe',
								background: '#faf5ff',
								color: '#64126D',
							}}
						>
							PF NUMBER :
						</td>
						<td
							className="px-2 py-1.5 bg-[#ffffff]"
							style={{ border: '1px solid #d8b4fe' }}
						>
							{slip.pf_number || ''}
						</td>
						<td
							className="px-2 py-1.5 font-bold text-[10px]"
							style={{
								border: '1px solid #d8b4fe',
								background: '#faf5ff',
								color: '#64126D',
							}}
						>
							ESIC NUMBER :
						</td>
						<td
							className="px-2 py-1.5 bg-[#ffffff]"
							style={{ border: '1px solid #d8b4fe' }}
						>
							{slip.esic_number || ''}
						</td>
						<td
							className="px-2 py-1.5 font-bold text-[10px]"
							style={{
								border: '1px solid #d8b4fe',
								background: '#faf5ff',
								color: '#64126D',
							}}
						>
							ABSENT DAYS :
						</td>
						<td
							className="px-2 py-1.5 bg-[#ffffff]"
							style={{ border: '1px solid #d8b4fe' }}
						>
							{slipAbsentDaysLabel(slip)}
						</td>
						<td
							className="px-2 py-1.5 font-bold text-[10px]"
							style={{
								border: '1px solid #d8b4fe',
								background: '#faf5ff',
								color: '#64126D',
							}}
						>
							BALANCE :
						</td>
						<td
							className="px-2 py-1.5 bg-[#ffffff]"
							style={{ border: '1px solid #d8b4fe' }}
						>
							{slip.pl_balance ?? 21 - (slip.pl_used || 0)}
						</td>
					</tr>
					<tr>
						<td
							className="px-2 py-1.5 font-bold text-[10px]"
							style={{
								border: '1px solid #d8b4fe',
								background: '#faf5ff',
								color: '#64126D',
							}}
						>
							UAN NUMBER :
						</td>
						<td
							className="px-2 py-1.5 bg-[#ffffff]"
							style={{ border: '1px solid #d8b4fe' }}
						>
							{slip.uan_number || ''}
						</td>
						<td
							className="px-2 py-1.5 font-bold text-[10px]"
							style={{
								border: '1px solid #d8b4fe',
								background: '#faf5ff',
								color: '#64126D',
							}}
						>
							PAN NO :
						</td>
						<td
							className="px-2 py-1.5 bg-[#ffffff]"
							style={{ border: '1px solid #d8b4fe' }}
						>
							{slip.pan_number || ''}
						</td>
						<td
							className="px-2 py-1.5 font-bold text-[10px]"
							style={{
								border: '1px solid #d8b4fe',
								background: '#faf5ff',
								color: '#64126D',
							}}
						>
							PAYMENT MODE :
						</td>
						<td
							className="px-2 py-1.5 bg-[#ffffff]"
							style={{ border: '1px solid #d8b4fe' }}
							colSpan={3}
						>
							{slip.payment_mode || ''}
						</td>
					</tr>
					{/* The hours basis: month CTC ÷ month hours = rate, paid at the hours logged. */}
					<tr>
						<td
							className="px-2 py-1.5 font-bold text-[10px]"
							style={{
								border: '1px solid #d8b4fe',
								background: '#faf5ff',
								color: '#64126D',
							}}
						>
							CTC :
						</td>
						<td
							className="px-2 py-1.5 bg-[#ffffff]"
							style={{ border: '1px solid #d8b4fe' }}
						>
							{slip.ctc_used || ''}
						</td>
						<td
							className="px-2 py-1.5 font-bold text-[10px]"
							style={{
								border: '1px solid #d8b4fe',
								background: '#faf5ff',
								color: '#64126D',
							}}
						>
							BASIS HOURS :
						</td>
						<td
							className="px-2 py-1.5 bg-[#ffffff]"
							style={{ border: '1px solid #d8b4fe' }}
						>
							{slip.basis_hours || ''}
						</td>
						<td
							className="px-2 py-1.5 font-bold text-[10px]"
							style={{
								border: '1px solid #d8b4fe',
								background: '#faf5ff',
								color: '#64126D',
							}}
						>
							HOURS LOGGED :
						</td>
						<td
							className="px-2 py-1.5 bg-[#ffffff]"
							style={{ border: '1px solid #d8b4fe' }}
						>
							{slip.logged_hours || ''}
						</td>
						<td
							className="px-2 py-1.5 font-bold text-[10px]"
							style={{
								border: '1px solid #d8b4fe',
								background: '#faf5ff',
								color: '#64126D',
							}}
						>
							HOURLY RATE :
						</td>
						<td
							className="px-2 py-1.5 bg-[#ffffff]"
							style={{ border: '1px solid #d8b4fe' }}
						>
							{slip.hourly_rate || ''}
						</td>
					</tr>
				</tbody>
			</table>

			{/* Earnings & Deductions Table */}
			<table className="w-full border-collapse text-xs">
				<colgroup>
					<col style={{ width: '25%' }} />
					<col style={{ width: '12.5%' }} />
					<col style={{ width: '12.5%' }} />
					<col style={{ width: '25%' }} />
					<col style={{ width: '25%' }} />
				</colgroup>
				<thead>
					<tr
						style={{
							background: 'linear-gradient(135deg, #64126D, #86288F)',
						}}
					>
						<th
							className="px-2 py-1.5 text-white text-xs"
							style={{ border: '1px solid #a855f7' }}
						>
							DESCRIPTION
						</th>
						<th
							className="px-2 py-1.5 text-white text-xs"
							style={{ border: '1px solid #a855f7' }}
						>
							GROSS
						</th>
						<th
							className="px-2 py-1.5 text-white text-xs"
							style={{ border: '1px solid #a855f7' }}
						>
							EARNING
						</th>
						<th
							className="px-2 py-1.5 text-white text-xs"
							style={{ border: '1px solid #a855f7' }}
						>
							DESCRIPTION
						</th>
						<th
							className="px-2 py-1.5 text-white text-xs"
							style={{ border: '1px solid #a855f7' }}
						>
							AMOUNT
						</th>
					</tr>
				</thead>
				<tbody>
					{hourlyRegular ? (
						<tr>
							<td
								className="px-2 py-1"
								style={{
									border: '1px solid #e9d5ff',
									background: '#f0fdf4',
								}}
							>
								HOURLY REGULAR PAY
							</td>
							<td
								className="px-2 py-1 text-right font-mono"
								style={{
									border: '1px solid #e9d5ff',
									background: '#f0fdf4',
								}}
							>
								{slipAmount(hourlyRegular.amount)}
							</td>
							<td
								className="px-2 py-1 text-right font-mono"
								style={{
									border: '1px solid #e9d5ff',
									background: '#f0fdf4',
								}}
							>
								{slipAmount(hourlyRegular.amount)}
							</td>
							<td
								className="px-2 py-1"
								style={{
									border: '1px solid #e9d5ff',
									background: '#fef2f2',
								}}
							/>
							<td
								className="px-2 py-1 text-right font-mono"
								style={{
									border: '1px solid #e9d5ff',
									background: '#fef2f2',
								}}
							/>
						</tr>
					) : null}
					{monthlyEarningsLine ? (
						<tr>
							<td
								className="px-2 py-1"
								style={{
									border: '1px solid #e9d5ff',
									background: '#f0fdf4',
								}}
							>
								MONTHLY EARNINGS
							</td>
							<td
								className="px-2 py-1 text-right font-mono"
								style={{
									border: '1px solid #e9d5ff',
									background: '#f0fdf4',
								}}
							>
								{slipAmount(monthlyEarningsLine.amount)}
							</td>
							<td
								className="px-2 py-1 text-right font-mono"
								style={{
									border: '1px solid #e9d5ff',
									background: '#f0fdf4',
								}}
							>
								{slipAmount(monthlyEarningsLine.amount)}
							</td>
							<td
								className="px-2 py-1"
								style={{
									border: '1px solid #e9d5ff',
									background: '#fef2f2',
								}}
							/>
							<td
								className="px-2 py-1 text-right font-mono"
								style={{
									border: '1px solid #e9d5ff',
									background: '#fef2f2',
								}}
							/>
						</tr>
					) : null}
					<tr>
						<td
							className="px-2 py-1"
							style={{
								border: '1px solid #e9d5ff',
								background: '#f0fdf4',
							}}
						>
							BASIC
						</td>
						<td
							className="px-2 py-1 text-right font-mono"
							style={{
								border: '1px solid #e9d5ff',
								background: '#f0fdf4',
							}}
						>
							{slip.basic || ''}
						</td>
						<td
							className="px-2 py-1 text-right font-mono"
							style={{
								border: '1px solid #e9d5ff',
								background: '#f0fdf4',
							}}
						>
							{slip.basic || ''}
						</td>
						<td
							className="px-2 py-1"
							style={{
								border: '1px solid #e9d5ff',
								background: '#fef2f2',
							}}
						>
							PROVIDENT FUND
						</td>
						<td
							className="px-2 py-1 text-right font-mono"
							style={{
								border: '1px solid #e9d5ff',
								background: '#fef2f2',
							}}
						>
							{slip.pf_employee || ''}
						</td>
					</tr>
					<tr>
						<td
							className="px-2 py-1"
							style={{
								border: '1px solid #e9d5ff',
								background: '#ecfdf5',
							}}
						>
							DA
						</td>
						<td
							className="px-2 py-1 text-right font-mono"
							style={{
								border: '1px solid #e9d5ff',
								background: '#ecfdf5',
							}}
						>
							{slip.da || ''}
						</td>
						<td
							className="px-2 py-1 text-right font-mono"
							style={{
								border: '1px solid #e9d5ff',
								background: '#ecfdf5',
							}}
						>
							{slip.da || ''}
						</td>
						<td
							className="px-2 py-1"
							style={{
								border: '1px solid #e9d5ff',
								background: '#fff1f2',
							}}
						>
							ESIC
						</td>
						<td
							className="px-2 py-1 text-right font-mono"
							style={{
								border: '1px solid #e9d5ff',
								background: '#fff1f2',
							}}
						>
							{slip.esic_employee || ''}
						</td>
					</tr>
					<tr>
						<td
							className="px-2 py-1"
							style={{
								border: '1px solid #e9d5ff',
								background: '#f0fdf4',
							}}
						>
							HRA
						</td>
						<td
							className="px-2 py-1 text-right font-mono"
							style={{
								border: '1px solid #e9d5ff',
								background: '#f0fdf4',
							}}
						>
							{slip.hra || ''}
						</td>
						<td
							className="px-2 py-1 text-right font-mono"
							style={{
								border: '1px solid #e9d5ff',
								background: '#f0fdf4',
							}}
						>
							{slip.hra || ''}
						</td>
						<td
							className="px-2 py-1"
							style={{
								border: '1px solid #e9d5ff',
								background: '#fef2f2',
							}}
						>
							PROFESSIONAL TAX
						</td>
						<td
							className="px-2 py-1 text-right font-mono"
							style={{
								border: '1px solid #e9d5ff',
								background: '#fef2f2',
							}}
						>
							{slipAmount(components.pt)}
						</td>
					</tr>
					<tr>
						<td
							className="px-2 py-1"
							style={{
								border: '1px solid #e9d5ff',
								background: '#ecfdf5',
							}}
						>
							CONVEYANCE ALLOWANCE
						</td>
						<td
							className="px-2 py-1 text-right font-mono"
							style={{
								border: '1px solid #e9d5ff',
								background: '#ecfdf5',
							}}
						>
							{slip.conveyance || ''}
						</td>
						<td
							className="px-2 py-1 text-right font-mono"
							style={{
								border: '1px solid #e9d5ff',
								background: '#ecfdf5',
							}}
						>
							{slip.conveyance || ''}
						</td>
						<td
							className="px-2 py-1"
							style={{
								border: '1px solid #e9d5ff',
								background: '#fff1f2',
							}}
						>
							LOAN
						</td>
						<td
							className="px-2 py-1 text-right font-mono"
							style={{
								border: '1px solid #e9d5ff',
								background: '#fff1f2',
							}}
						>
							{slipAmount(components.loanRecovery)}
						</td>
					</tr>
					<tr>
						<td
							className="px-2 py-1"
							style={{
								border: '1px solid #e9d5ff',
								background: '#f0fdf4',
							}}
						>
							CALL ALLOWANCE
						</td>
						<td
							className="px-2 py-1 text-right font-mono"
							style={{
								border: '1px solid #e9d5ff',
								background: '#f0fdf4',
							}}
						>
							{slip.call_allowance || ''}
						</td>
						<td
							className="px-2 py-1 text-right font-mono"
							style={{
								border: '1px solid #e9d5ff',
								background: '#f0fdf4',
							}}
						>
							{slip.call_allowance || ''}
						</td>
						<td
							className="px-2 py-1"
							style={{
								border: '1px solid #e9d5ff',
								background: '#fef2f2',
							}}
						>
							ADVANCE
						</td>
						<td
							className="px-2 py-1 text-right font-mono"
							style={{
								border: '1px solid #e9d5ff',
								background: '#fef2f2',
							}}
						>
							{slipAmount(components.advanceDeduction)}
						</td>
					</tr>
					<tr>
						<td
							className="px-2 py-1"
							style={{
								border: '1px solid #e9d5ff',
								background: '#ecfdf5',
							}}
						>
							OTHER ALLOWANCE
						</td>
						<td
							className="px-2 py-1 text-right font-mono"
							style={{
								border: '1px solid #e9d5ff',
								background: '#ecfdf5',
							}}
						>
							{slip.other_allowances || ''}
						</td>
						<td
							className="px-2 py-1 text-right font-mono"
							style={{
								border: '1px solid #e9d5ff',
								background: '#ecfdf5',
							}}
						>
							{slip.other_allowances || ''}
						</td>
						<td
							className="px-2 py-1"
							style={{
								border: '1px solid #e9d5ff',
								background: '#fff1f2',
							}}
						>
							TAX DEDUCTED AT SOURCE
						</td>
						<td
							className="px-2 py-1 text-right font-mono"
							style={{
								border: '1px solid #e9d5ff',
								background: '#fff1f2',
							}}
						>
							<div>{slip.tds || ''}</div>
							{tdsRounding !== null &&
								Math.abs(tdsRounding.unrounded - tdsRounding.applied) >=
									0.005 && (
									<div className="text-[8px] font-normal text-[#6b7280]">
										calc {tdsRounding.unrounded.toFixed(2)}
									</div>
								)}
						</td>
					</tr>
					<tr>
						<td
							className="px-2 py-1"
							style={{
								border: '1px solid #e9d5ff',
								background: '#f0fdf4',
							}}
						>
							PAID HOLIDAY AMOUNT
						</td>
						<td
							className="px-2 py-1 text-right font-mono"
							style={{
								border: '1px solid #e9d5ff',
								background: '#f0fdf4',
							}}
						>
							{slip.paid_holiday || ''}
						</td>
						<td
							className="px-2 py-1 text-right font-mono"
							style={{
								border: '1px solid #e9d5ff',
								background: '#f0fdf4',
							}}
						>
							{slip.paid_holiday || ''}
						</td>
						<td
							className="px-2 py-1"
							style={{
								border: '1px solid #e9d5ff',
								background: '#fef2f2',
							}}
						>
							RETENTION AMOUNT
						</td>
						<td
							className="px-2 py-1 text-right font-mono"
							style={{
								border: '1px solid #e9d5ff',
								background: '#fef2f2',
							}}
						>
							{slip.retention || ''}
						</td>
					</tr>
					<tr>
						<td
							className="px-2 py-1"
							style={{
								border: '1px solid #e9d5ff',
								background: '#ecfdf5',
							}}
						>
							BONUS
						</td>
						<td
							className="px-2 py-1 text-right font-mono"
							style={{
								border: '1px solid #e9d5ff',
								background: '#ecfdf5',
							}}
						>
							{slip.bonus || ''}
						</td>
						<td
							className="px-2 py-1 text-right font-mono"
							style={{
								border: '1px solid #e9d5ff',
								background: '#ecfdf5',
							}}
						>
							{slip.bonus || ''}
						</td>
						<td
							className="px-2 py-1"
							style={{
								border: '1px solid #e9d5ff',
								background: '#fff1f2',
							}}
						>
							MLWF
						</td>
						<td
							className="px-2 py-1 text-right font-mono"
							style={{
								border: '1px solid #e9d5ff',
								background: '#fff1f2',
							}}
						>
							{slip.mlwf || ''}
						</td>
					</tr>
					<tr>
						<td
							className="px-2 py-1"
							style={{
								border: '1px solid #e9d5ff',
								background: '#f0fdf4',
							}}
						>
							OT AMOUNT
						</td>
						<td
							className="px-2 py-1 text-right font-mono"
							style={{
								border: '1px solid #e9d5ff',
								background: '#f0fdf4',
							}}
						>
							{slipAmount(components.overtimeAmount)}
						</td>
						<td
							className="px-2 py-1 text-right font-mono"
							style={{
								border: '1px solid #e9d5ff',
								background: '#f0fdf4',
							}}
						>
							{slipAmount(components.overtimeAmount)}
						</td>
						<td
							className="px-2 py-1"
							style={{
								border: '1px solid #e9d5ff',
								background: '#fef2f2',
							}}
						></td>
						<td
							className="px-2 py-1"
							style={{
								border: '1px solid #e9d5ff',
								background: '#fef2f2',
							}}
						></td>
					</tr>
					<tr>
						<td
							className="px-2 py-1"
							style={{
								border: '1px solid #e9d5ff',
								background: '#ecfdf5',
							}}
						>
							INCENTIVE
						</td>
						<td
							className="px-2 py-1 text-right font-mono"
							style={{
								border: '1px solid #e9d5ff',
								background: '#ecfdf5',
							}}
						>
							{slip.incentive || ''}
						</td>
						<td
							className="px-2 py-1 text-right font-mono"
							style={{
								border: '1px solid #e9d5ff',
								background: '#ecfdf5',
							}}
						>
							{slip.incentive || ''}
						</td>
						<td
							className="px-2 py-1"
							style={{
								border: '1px solid #e9d5ff',
								background: '#fff1f2',
							}}
						></td>
						<td
							className="px-2 py-1"
							style={{
								border: '1px solid #e9d5ff',
								background: '#fff1f2',
							}}
						></td>
					</tr>
					<tr>
						<td
							className="px-2 py-1"
							style={{
								border: '1px solid #e9d5ff',
								background: '#f0fdf4',
							}}
						>
							ADJUSTMENTS
						</td>
						<td
							className="px-2 py-1 text-right font-mono"
							style={{
								border: '1px solid #e9d5ff',
								background: '#f0fdf4',
							}}
						>
							{slipAmount(components.adjustmentAmount)}
						</td>
						<td
							className="px-2 py-1 text-right font-mono"
							style={{
								border: '1px solid #e9d5ff',
								background: '#f0fdf4',
							}}
						>
							{slipAmount(components.adjustmentAmount)}
						</td>
						<td
							className="px-2 py-1"
							style={{
								border: '1px solid #e9d5ff',
								background: '#fef2f2',
							}}
						>
							LABOUR WELFARE FUND
						</td>
						<td
							className="px-2 py-1 text-right font-mono"
							style={{
								border: '1px solid #e9d5ff',
								background: '#fef2f2',
							}}
						>
							{slipAmount(lwfAmount)}
						</td>
					</tr>
					<tr>
						<td
							className="px-2 py-1"
							style={{
								border: '1px solid #e9d5ff',
								background: '#ecfdf5',
							}}
						></td>
						<td
							className="px-2 py-1 text-right font-mono"
							style={{
								border: '1px solid #e9d5ff',
								background: '#ecfdf5',
							}}
						></td>
						<td
							className="px-2 py-1 text-right font-mono"
							style={{
								border: '1px solid #e9d5ff',
								background: '#ecfdf5',
							}}
						></td>
						<td
							className="px-2 py-1"
							style={{
								border: '1px solid #e9d5ff',
								background: '#fff1f2',
							}}
						>
							OTHER DEDUCTIONS
						</td>
						<td
							className="px-2 py-1 text-right font-mono"
							style={{
								border: '1px solid #e9d5ff',
								background: '#fff1f2',
							}}
						>
							{slipAmount(components.otherDeductions)}
						</td>
					</tr>
					{/* Totals Row */}
					<tr
						className="font-bold"
						style={{
							background: 'linear-gradient(90deg, #e8f5e9, #f3e5f5, #fce4ec)',
						}}
					>
						<td
							className="px-2 py-1.5"
							style={{
								border: '1px solid #d8b4fe',
								borderTop: '2px solid #64126D',
							}}
						>
							GROSS EARNING
						</td>
						<td
							className="px-2 py-1.5 text-right font-mono"
							style={{
								border: '1px solid #d8b4fe',
								borderTop: '2px solid #64126D',
							}}
						></td>
						<td
							className="px-2 py-1.5 text-right font-mono"
							style={{
								border: '1px solid #d8b4fe',
								borderTop: '2px solid #64126D',
								color: '#15803d',
							}}
						>
							{gross.toFixed(2)}
						</td>
						<td
							className="px-2 py-1.5"
							style={{
								border: '1px solid #d8b4fe',
								borderTop: '2px solid #64126D',
							}}
						>
							TOTAL DEDUCTION
						</td>
						<td
							className="px-2 py-1.5 text-right font-mono"
							style={{
								border: '1px solid #d8b4fe',
								borderTop: '2px solid #64126D',
								color: '#b91c1c',
							}}
						>
							{deductions.toFixed(2)}
						</td>
					</tr>
					{/* Net Salary Row */}
					<tr
						style={{
							background: 'linear-gradient(135deg, #64126D, #86288F)',
						}}
					>
						<td
							className="px-2 py-2 text-white"
							style={{ border: '1px solid #a855f7' }}
							colSpan={3}
						></td>
						<td
							className="px-2 py-2 text-white font-extrabold text-[12px]"
							style={{ border: '1px solid #a855f7' }}
						>
							NET SALARY PAYABLE
						</td>
						<td
							className="px-2 py-2 text-right text-white font-extrabold text-[13px] font-mono"
							style={{ border: '1px solid #a855f7' }}
						>
							{net.toFixed(2)}
						</td>
					</tr>
				</tbody>
			</table>

			{/* Employer costs row — recorded employer contributions and cost. */}
			<table className="w-full border-collapse text-xs">
				<tbody>
					<tr
						style={{
							background: 'linear-gradient(135deg, #64126D, #86288F)',
						}}
					>
						<td
							className="px-2 py-1.5 text-white"
							style={{ border: '1px solid #a855f7' }}
							colSpan={3}
						></td>
						<td
							className="px-2 py-1.5 text-white font-bold text-xs"
							style={{ border: '1px solid #a855f7' }}
						>
							EMPLOYER CONTRIBUTION
						</td>
						<td
							className="px-2 py-1.5 text-right text-white font-bold text-[12px] font-mono"
							style={{ border: '1px solid #a855f7' }}
						>
							{slipAmount(components.totalEmployerContributions)}
						</td>
					</tr>
					<tr
						style={{
							background: 'linear-gradient(135deg, #64126D, #86288F)',
						}}
					>
						<td
							className="px-2 py-1.5 text-white"
							style={{ border: '1px solid #a855f7' }}
							colSpan={3}
						></td>
						<td
							className="px-2 py-1.5 text-white font-bold text-xs"
							style={{ border: '1px solid #a855f7' }}
						>
							EMPLOYER COST
						</td>
						<td
							className="px-2 py-1.5 text-right text-white font-bold text-[12px] font-mono"
							style={{ border: '1px solid #a855f7' }}
						>
							{slipAmount(components.employerCost)}
						</td>
					</tr>
				</tbody>
			</table>

			{/* Footer */}
			<div
				className="text-center text-[10px] font-medium pt-2 pb-2"
				style={{
					background: '#f3e5f5',
					color: '#64126D',
					borderTop: '2px solid #64126D',
				}}
			>
				<p>
					NOTE: THIS IS A COMPUTER GENERATED PAYROLL SLIP HENCE DOESN&apos;T
					REQUIRE SIGNATURE
				</p>
			</div>
		</div>
	);
}
