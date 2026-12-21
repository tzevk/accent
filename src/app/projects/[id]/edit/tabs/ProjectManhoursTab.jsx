import { useState } from 'react';
import {
	PlusIcon,
	XMarkIcon,
	PencilIcon,
	CheckIcon,
} from '@heroicons/react/24/outline';
import { add, sub, mul, toNumber } from '@/lib/money';

/**
 * A stored employee rate is known when it is present, including an explicit
 * zero. Unlike `||`, this keeps a resolved zero distinct from missing pay.
 */
function hasKnownEmployeeRate(value) {
	return (
		value !== null &&
		value !== undefined &&
		!(typeof value === 'string' && value.trim() === '')
	);
}

function isExternalTeamMember(member) {
	if (!member) return false;
	if (member.member_kind) return member.member_kind === 'external';
	return member.account_type === 'vendor' || Boolean(member.vendor_id);
}

export default function ProjectManhoursTab({
	projectManhours,
	setProjectManhours,
	employeesLoading,
	employeesWithRates,
	projectTeamMembers,
	fetchAttendanceHours,
	// Payroll figures (employee rate, employee cost, P&L) render only with
	// payroll read (`rights.payroll.read` in EditProjectForm). Fails closed:
	// omitting the prop hides them.
	canReadPayroll = false,
}) {
	const [editingRowId, setEditingRowId] = useState(null);

	const normalizeKey = (value) =>
		value === null || value === undefined
			? ''
			: String(value).trim().toLowerCase();

	const matchesTeamMember = (emp) => {
		const employeePk = normalizeKey(emp.id);
		const employeeCode = normalizeKey(emp.employee_id);
		const employeeEmail = normalizeKey(emp.email);
		const employeeName = normalizeKey(emp.name);

		return (projectTeamMembers || []).some((member) => {
			if (isExternalTeamMember(member)) return false;
			const memberEmployeeIds = [
				member.employee_id,
				member.employeeId,
				member.employee_pk,
				member.employeeMasterId,
			]
				.map(normalizeKey)
				.filter(Boolean);

			const memberEmployeeCodes = [
				member.employee_code,
				member.employeeCode,
				member.employee_no,
				member.employee_number,
			]
				.map(normalizeKey)
				.filter(Boolean);

			return (
				memberEmployeeIds.includes(employeePk) ||
				memberEmployeeIds.includes(employeeCode) ||
				memberEmployeeCodes.includes(employeeCode) ||
				(employeeEmail && normalizeKey(member.email) === employeeEmail) ||
				(employeeName && normalizeKey(member.name) === employeeName)
			);
		});
	};

	const teamEmployees = employeesWithRates
		.filter(matchesTeamMember)
		.map((emp) => {
			return {
				...emp,
				option_id: String(emp.id),
				display_name: emp.name,
				is_external_team_member: false,
			};
		});

	const externalTeamMembers = (projectTeamMembers || [])
		.filter((member) => {
			if (isExternalTeamMember(member)) return true;

			const memberEmail = normalizeKey(member.email);
			const memberName = normalizeKey(member.name);
			const memberEmployeeIds = [
				member.employee_id,
				member.employee_pk,
				member.employeeMasterId,
			]
				.map(normalizeKey)
				.filter(Boolean);
			const memberEmployeeCodes = [
				member.employee_code,
				member.employeeCode,
				member.employee_no,
				member.employee_number,
			]
				.map(normalizeKey)
				.filter(Boolean);

			const hasEmployeeMatch = teamEmployees.some((emp) => {
				const idOrCodeMatches =
					memberEmployeeIds.includes(normalizeKey(emp.id)) ||
					memberEmployeeIds.includes(normalizeKey(emp.employee_id)) ||
					memberEmployeeCodes.includes(normalizeKey(emp.employee_id));
				const emailMatches =
					memberEmail && memberEmail === normalizeKey(emp.email);
				const nameMatches = memberName && memberName === normalizeKey(emp.name);

				if (memberEmail || memberName) {
					return emailMatches || nameMatches || (idOrCodeMatches && !member.id);
				}
				return idOrCodeMatches;
			});

			return !hasEmployeeMatch;
		})
		.map((member) => {
			const memberId = member.id ?? member.user_id;
			const name =
				member.name ||
				member.full_name ||
				member.email ||
				`Team member ${memberId}`;
			const external =
				member.member_kind === 'external' ||
				member.account_type === 'vendor' ||
				Boolean(member.vendor_id);
			const vendorName = member.vendor_name || 'Vendor';
			return {
				id: `team:${memberId}`,
				option_id: `team:${memberId}`,
				employee_id: member.employee_id || '',
				name,
				display_name: external ? `External — ${name} (${vendorName})` : name,
				email: member.email || '',
				department: member.department || '',
				workplace: external ? 'Vendor' : 'Project Team',
				rate: 0,
				salary_type: 'custom',
				is_external_team_member: true,
			};
		});

	const teamManhourPeople = [...teamEmployees, ...externalTeamMembers];
	const unknownEmployeeRateCount = projectManhours.filter(
		(emp) => !hasKnownEmployeeRate(emp.rate_employee)
	).length;

	// FY Apr–Mar ordering for the month columns
	const fyMonths = [
		'Apr',
		'May',
		'Jun',
		'Jul',
		'Aug',
		'Sep',
		'Oct',
		'Nov',
		'Dec',
		'Jan',
		'Feb',
		'Mar',
	];
	const fyMonthKeys = fyMonths.map((m) => m.toLowerCase());

	const totals = projectManhours.reduce(
		(acc, emp) => {
			const hrs = add(...Object.values(emp.monthly_hours || {}));
			acc.hours = add(acc.hours, hrs);
			acc.employee = add(acc.employee, mul(emp.rate_employee, hrs));
			acc.client = add(acc.client, mul(emp.rate_client, hrs));
			return acc;
		},
		{ hours: add(), employee: add(), client: add() }
	);
	const totalPl = sub(totals.client, totals.employee);

	const inrFormat = (value) =>
		toNumber(value).toLocaleString('en-IN', {
			minimumFractionDigits: 2,
			maximumFractionDigits: 2,
		});
	return (
		<section className="bg-white border border-gray-200 rounded-lg shadow-sm overflow-hidden">
			<div className="px-4 py-4 bg-gradient-to-r from-purple-25 to-white border-b border-purple-100">
				<div className="flex items-center justify-between flex-wrap gap-3">
					<div className="flex items-center gap-2">
						<svg
							className="h-4 w-4 text-[#7F2487]"
							fill="none"
							stroke="currentColor"
							viewBox="0 0 24 24"
						>
							<path
								strokeLinecap="round"
								strokeLinejoin="round"
								strokeWidth={2}
								d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z"
							/>
						</svg>
						<h2 className="text-sm font-bold text-gray-900">
							Project Manhours
						</h2>
						<span className="text-[10px] text-gray-400 ml-2">
							• Track team hours by month
						</span>
					</div>
					{/* Add Employee & Month Range */}
					<div className="flex items-center gap-2 flex-wrap">
						<button
							type="button"
							onClick={() => {
								const newId = Date.now();
								setProjectManhours((prev) => [
									...prev,
									{
										id: newId,
										employee_id: '',
										employee_name: '',
										salary_type: '',
										rate_employee: '',
										rate_client: '',
										monthly_hours: {},
									},
								]);
								setEditingRowId(newId);
							}}
							className="text-xs px-3 py-1.5 bg-[#7F2487] text-white rounded hover:bg-purple-700 font-medium flex items-center gap-1"
						>
							<PlusIcon className="h-3 w-3" />
							Add Row
						</button>
					</div>
				</div>
				<div className="mt-2 text-[10px] text-gray-400">
					{employeesLoading
						? 'Loading employees...'
						: `${teamManhourPeople.length} team members available • ${projectManhours.length} added`}
				</div>
			</div>

			<div className="px-4 py-4">
				<div className="overflow-x-auto border border-gray-200 rounded-lg">
					<table className="w-full text-xs border-collapse">
						<thead>
							<tr className="bg-gradient-to-r from-purple-50 to-gray-50">
								<th
									className="text-left py-2 px-2 font-semibold text-gray-700 border-b border-gray-200 sticky left-0 bg-purple-50 z-10"
									style={{ minWidth: '140px' }}
								>
									Team Member
								</th>
								<th
									className="text-center py-2 px-2 font-semibold text-gray-700 border-b border-gray-200 bg-green-50"
									style={{ minWidth: '80px' }}
								>
									Salary Type
								</th>
								{canReadPayroll && (
									<th
										className="text-center py-2 px-2 font-semibold text-gray-700 border-b border-gray-200 bg-blue-50"
										style={{ minWidth: '90px' }}
									>
										RT/HR (Employee)
									</th>
								)}
								<th
									className="text-center py-2 px-2 font-semibold text-gray-700 border-b border-gray-200 bg-blue-50"
									style={{ minWidth: '90px' }}
								>
									RT/HR (Company)
								</th>
								{fyMonths.map((month) => (
									<th
										key={month}
										className="text-center py-2 px-1 font-semibold text-gray-700 border-b border-gray-200 bg-amber-50/50"
										style={{ minWidth: '50px' }}
									>
										{month}
									</th>
								))}
								<th
									className="text-center py-2 px-2 font-semibold text-gray-700 border-b border-gray-200 bg-purple-100"
									style={{ minWidth: '70px' }}
								>
									Total Hrs
								</th>
								{canReadPayroll && (
									<th
										className="text-center py-2 px-2 font-semibold text-gray-700 border-b border-gray-200 bg-green-100"
										style={{ minWidth: '100px' }}
									>
										Employee Cost
									</th>
								)}
								<th
									className="text-center py-2 px-2 font-semibold text-gray-700 border-b border-gray-200 bg-blue-100"
									style={{ minWidth: '100px' }}
								>
									Company Billing
								</th>
								{canReadPayroll && (
									<th
										className="text-center py-2 px-2 font-semibold text-gray-700 border-b border-gray-200 bg-gray-100"
										style={{ minWidth: '100px' }}
										title="Profit & Loss (Company Billing − Employee Cost)"
									>
										P&L
									</th>
								)}
								<th
									className="text-center py-2 px-2 font-semibold text-gray-700 border-b border-gray-200"
									style={{ width: '60px' }}
								>
									Actions
								</th>
							</tr>
						</thead>
						<tbody>
							{projectManhours.map((empData, idx) => {
								const monthlyHours = empData.monthly_hours || {};
								const totalHrs = add(...Object.values(monthlyHours));
								const employeeRateKnown = hasKnownEmployeeRate(
									empData.rate_employee
								);
								const employeeCost = employeeRateKnown
									? mul(empData.rate_employee, totalHrs)
									: null;
								const clientBilling = mul(empData.rate_client, totalHrs);
								const pl = sub(
									clientBilling,
									employeeCost === null ? 0 : employeeCost
								);

								return (
									<tr
										key={empData.id}
										className="border-b border-gray-100 hover:bg-gray-50/50"
									>
										<td className="py-2 px-2 font-medium text-gray-800 sticky left-0 bg-white z-10 border-r border-gray-100">
											<div className="flex items-center gap-1">
												<span className="text-gray-400 text-[10px]">
													{idx + 1}.
												</span>
												{editingRowId !== empData.id ? (
													<span className="text-xs truncate max-w-[120px]">
														{empData.employee_name || (
															<span className="text-gray-400">
																Select Team Member
															</span>
														)}
													</span>
												) : (
													<select
														value={empData.employee_id || ''}
														onChange={async (e) => {
															const selectedEmp = teamManhourPeople.find(
																(emp) =>
																	String(emp.option_id) ===
																	String(e.target.value)
															);
															if (selectedEmp) {
																const salaryType =
																	selectedEmp.salary_type || 'monthly';
																let monthlyHoursData =
																	empData.monthly_hours || {};

																// If monthly salary type, fetch attendance hours
																if (
																	salaryType === 'monthly' &&
																	!selectedEmp.is_external_team_member
																) {
																	const attendanceHours =
																		await fetchAttendanceHours(selectedEmp.id);
																	if (attendanceHours) {
																		monthlyHoursData = attendanceHours;
																	}
																}

																setProjectManhours((prev) =>
																	prev.map((m) =>
																		m.id === empData.id
																			? {
																					...m,
																					employee_id: selectedEmp.option_id,
																					employee_name:
																						selectedEmp.display_name ||
																						selectedEmp.name,
																					source_employee_id:
																						selectedEmp.is_external_team_member
																							? ''
																							: selectedEmp.id,
																					salary_type: salaryType,
																					// Without payroll read the roster carries no salary
																					// rate; keep any stored row rate untouched instead
																					// of overwriting it with a blank on save.
																					rate_employee: canReadPayroll
																						? (selectedEmp.rate ?? '')
																						: (m.rate_employee ?? ''),
																					rate_client: m.rate_client || '',
																					monthly_hours: monthlyHoursData,
																				}
																			: m
																	)
																);
															}
														}}
														className="text-xs px-1 py-0.5 border border-gray-200 rounded focus:ring-1 focus:ring-purple-400 bg-transparent max-w-[120px] truncate"
													>
														<option value="">Select Team Member</option>
														{teamManhourPeople.map((emp) => (
															<option key={emp.option_id} value={emp.option_id}>
																{emp.display_name}
																{emp.is_external_team_member ? ' (manual)' : ''}
															</option>
														))}
													</select>
												)}
											</div>
										</td>
										<td className="py-2 px-2 text-center bg-green-50/30">
											<span
												className={`inline-block px-2 py-0.5 rounded text-[10px] font-medium ${
													empData.salary_type === 'hourly'
														? 'bg-orange-100 text-orange-700'
														: empData.salary_type === 'daily'
															? 'bg-green-100 text-green-700'
															: empData.salary_type === 'custom'
																? 'bg-yellow-100 text-yellow-700'
																: 'bg-blue-100 text-blue-700'
												}`}
											>
												{empData.salary_type || 'monthly'}
											</span>
										</td>
										{canReadPayroll && (
											<td className="py-2 px-1 text-center bg-blue-50/30">
												<input
													type="number"
													value={empData.rate_employee ?? ''}
													onChange={(e) =>
														setProjectManhours((prev) =>
															prev.map((m) =>
																m.id === empData.id
																	? {
																			...m,
																			rate_employee: e.target.value,
																		}
																	: m
															)
														)
													}
													className="w-full text-[10px] px-1 py-0.5 border border-gray-200 rounded text-center focus:ring-1 focus:ring-blue-400 disabled:bg-transparent disabled:border-transparent"
													placeholder="—"
													min="0"
													step="0.01"
													disabled={editingRowId !== empData.id}
												/>
											</td>
										)}
										<td className="py-2 px-1 text-center bg-blue-50/30">
											<input
												type="number"
												value={empData.rate_client || ''}
												onChange={(e) =>
													setProjectManhours((prev) =>
														prev.map((m) =>
															m.id === empData.id
																? {
																		...m,
																		rate_client: e.target.value,
																	}
																: m
														)
													)
												}
												className="w-full text-[10px] px-1 py-0.5 border border-gray-200 rounded text-center focus:ring-1 focus:ring-blue-400 disabled:bg-transparent disabled:border-transparent"
												placeholder="—"
												min="0"
												step="0.01"
												disabled={editingRowId !== empData.id}
											/>
										</td>
										{fyMonthKeys.map((month) => (
											<td
												key={month}
												className="py-2 px-0.5 text-center bg-amber-50/20"
											>
												<input
													type="number"
													value={monthlyHours[month] || ''}
													onChange={(e) =>
														setProjectManhours((prev) =>
															prev.map((m) => {
																if (m.id === empData.id) {
																	return {
																		...m,
																		monthly_hours: {
																			...m.monthly_hours,
																			[month]: e.target.value,
																		},
																	};
																}
																return m;
															})
														)
													}
													className={`w-full text-[10px] px-0.5 py-0.5 border border-gray-200 rounded text-center focus:ring-1 focus:ring-amber-400 disabled:bg-transparent disabled:border-transparent ${empData.salary_type === 'monthly' ? 'bg-blue-50/50' : ''}`}
													placeholder="–"
													min="0"
													step="0.5"
													disabled={editingRowId !== empData.id}
													title={
														empData.salary_type === 'monthly'
															? 'Auto-fetched from Attendance (editable)'
															: ''
													}
												/>
											</td>
										))}
										<td className="py-2 px-2 text-center font-semibold text-purple-700 bg-purple-50/50">
											{totalHrs.toFixed(1)}
										</td>
										{canReadPayroll && (
											<td className="py-2 px-2 text-center font-semibold text-green-700 bg-green-50/50">
												{employeeRateKnown ? (
													`₹${inrFormat(employeeCost)}`
												) : (
													<span
														className="text-amber-700"
														title="No usable salary rate for the project date; employee cost is unavailable, not zero."
													>
														—
													</span>
												)}
											</td>
										)}
										<td className="py-2 px-2 text-center font-semibold text-blue-700 bg-blue-50/50">
											₹{inrFormat(clientBilling)}
										</td>
										{canReadPayroll && (
											<td className="py-2 px-2 text-center bg-gray-50/50">
												<span
													className={`font-semibold ${
														pl.gt(0)
															? 'text-green-700'
															: pl.lt(0)
																? 'text-red-600'
																: 'text-gray-400'
													}`}
												>
													₹{inrFormat(pl)}
												</span>
											</td>
										)}
										<td className="py-2 px-1 text-center">
											<div className="flex items-center justify-center gap-1">
												{editingRowId === empData.id ? (
													<button
														type="button"
														onClick={() => setEditingRowId(null)}
														className="p-1 rounded bg-green-50 text-green-600 hover:bg-green-100"
														title="Done editing"
													>
														<CheckIcon className="h-3.5 w-3.5" />
													</button>
												) : (
													<button
														type="button"
														onClick={() => setEditingRowId(empData.id)}
														className="p-1 rounded hover:bg-blue-50 text-gray-400 hover:text-blue-600"
														title="Edit row"
													>
														<PencilIcon className="h-3.5 w-3.5" />
													</button>
												)}
												<button
													type="button"
													onClick={() =>
														setProjectManhours((prev) =>
															prev.filter((m) => m.id !== empData.id)
														)
													}
													className="text-red-400 hover:text-red-600"
													title="Remove employee"
												>
													<XMarkIcon className="h-4 w-4" />
												</button>
											</div>
										</td>
									</tr>
								);
							})}
							{/* Totals Row */}
							<tr className="bg-gradient-to-r from-purple-100 to-gray-100 font-semibold">
								<td className="py-2 px-2 text-gray-800 sticky left-0 bg-purple-100 z-10 border-r border-gray-200">
									Grand Total
								</td>
								<td className="py-2 px-2 bg-green-100/50"></td>
								{canReadPayroll && (
									<td className="py-2 px-2 bg-blue-100/50"></td>
								)}
								<td className="py-2 px-2 bg-blue-100/50"></td>
								{fyMonthKeys.map((month) => {
									const monthTotal = add(
										...projectManhours.map((emp) => emp.monthly_hours?.[month])
									);
									return (
										<td
											key={month}
											className="py-2 px-1 text-center text-gray-700 bg-amber-100/50"
										>
											{monthTotal.gt(0) ? monthTotal.toFixed(1) : '–'}
										</td>
									);
								})}
								<td className="py-2 px-2 text-center text-purple-800 bg-purple-200/50">
									{totals.hours.toFixed(1)}
								</td>
								{canReadPayroll && (
									<td className="py-2 px-2 text-center text-green-800 bg-green-200/50">
										₹{inrFormat(totals.employee)}
										{unknownEmployeeRateCount > 0 && (
											<span className="block text-[10px] font-normal text-amber-700">
												Partial
											</span>
										)}
									</td>
								)}
								<td className="py-2 px-2 text-center text-blue-800 bg-blue-200/50">
									₹{inrFormat(totals.client)}
								</td>
								{canReadPayroll && (
									<td className="py-2 px-2 text-center bg-gray-100/50">
										<span
											className={`font-semibold ${
												totalPl.gt(0)
													? 'text-green-800'
													: totalPl.lt(0)
														? 'text-red-700'
														: 'text-gray-500'
											}`}
										>
											₹{inrFormat(totalPl)}
										</span>
									</td>
								)}
								<td className="py-2 px-1"></td>
							</tr>
						</tbody>
					</table>
				</div>

				{canReadPayroll && unknownEmployeeRateCount > 0 && (
					<p
						role="status"
						className="mt-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-[11px] leading-relaxed text-amber-900"
					>
						<span className="font-semibold">Employee Cost is partial.</span>{' '}
						{unknownEmployeeRateCount === 1
							? '1 row has no usable salary rate; its cost is shown as unavailable (—), not zero. The total excludes it.'
							: `${unknownEmployeeRateCount} rows have no usable salary rate; their costs are shown as unavailable (—), not zero. The total excludes them.`}{' '}
						Hours and Company Billing are unchanged.
					</p>
				)}
			</div>
		</section>
	);
}
