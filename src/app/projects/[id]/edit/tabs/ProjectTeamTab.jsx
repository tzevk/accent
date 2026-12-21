import { useState } from 'react';
import {
	UserIcon,
	PlusIcon,
	ChevronDownIcon,
	TrashIcon,
} from '@heroicons/react/24/outline';
import SearchableSelect from '@/components/ui/searchable-select';

const TEAM_ROLES = [
	'Team Member',
	'Project Lead',
	'Designer',
	'Engineer',
	'Drafter',
	'Coordinator',
	'QA/QC',
	'Site Supervisor',
];

function memberName(member) {
	return member?.name || member?.email || 'This team member';
}

function isExternalMember(member) {
	if (!member) return false;
	if (member.member_kind) return member.member_kind === 'external';
	return member.account_type === 'vendor' || Boolean(member.vendor_id);
}

function isExternalUser(user) {
	if (!user) return false;
	if (user.member_kind) return user.member_kind === 'external';
	return user.account_type === 'vendor' || Boolean(user.vendor_id);
}

function memberKey(member) {
	return member?.id ?? member?.user_id ?? member?.email ?? '';
}

function vendorNameFor(record) {
	return (
		record?.vendor_name ||
		record?.vendorName ||
		(record?.vendor_id ? `Vendor ${record.vendor_id}` : 'Vendor')
	);
}

function externalLabel(name, vendorName) {
	return `External — ${name} (${vendorName})`;
}

function LeadReplacementPrompt({
	leadReplacement,
	projectTeamMembers,
	teamSaving,
	onCancel,
	onConfirm,
}) {
	const [replacementId, setReplacementId] = useState('');
	const target = projectTeamMembers.find(
		(member) => String(memberKey(member)) === String(leadReplacement.memberId)
	);
	const candidates = projectTeamMembers.filter(
		(member) =>
			String(memberKey(member)) !== String(leadReplacement.memberId) &&
			!isExternalMember(member)
	);
	const action =
		leadReplacement.operation === 'remove_member' ? 'removing' : 'demoting';

	return (
		<div
			role="alertdialog"
			aria-labelledby="lead-replacement-title"
			className="rounded-lg border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900"
		>
			<p id="lead-replacement-title" className="font-semibold">
				A project must keep at least one Project Lead
			</p>
			<p className="mt-1 text-xs">
				{memberName(target)} is the last Project Lead. Choose a replacement lead
				from the current team before {action} them.
			</p>
			<label
				htmlFor="replacement-lead"
				className="mt-3 block text-xs font-semibold text-amber-900"
			>
				Replacement lead
			</label>
			<select
				id="replacement-lead"
				value={replacementId}
				onChange={(event) => setReplacementId(event.target.value)}
				disabled={teamSaving}
				className="mt-1 w-full rounded border border-amber-300 bg-white px-2 py-1 text-sm"
			>
				<option value="">Select a team member</option>
				{candidates.map((member) => (
					<option key={memberKey(member)} value={String(memberKey(member))}>
						{memberName(member)}
						{member.role ? ` — ${member.role}` : ''}
					</option>
				))}
			</select>
			{leadReplacement.error ? (
				<p role="alert" className="mt-2 text-xs font-medium text-red-700">
					{leadReplacement.error}
				</p>
			) : null}
			<div className="mt-3 flex items-center gap-2">
				<button
					type="button"
					onClick={() => onConfirm(replacementId)}
					disabled={teamSaving || !replacementId}
					className="rounded bg-[#64126D] px-3 py-1.5 text-xs font-semibold text-white hover:bg-[#52105a] disabled:cursor-not-allowed disabled:opacity-50"
				>
					Save replacement
				</button>
				<button
					type="button"
					onClick={onCancel}
					disabled={teamSaving}
					className="rounded border border-gray-300 bg-white px-3 py-1.5 text-xs font-semibold text-gray-700 hover:bg-gray-50 disabled:cursor-not-allowed disabled:opacity-50"
				>
					Cancel
				</button>
			</div>
		</div>
	);
}

export default function ProjectTeamTab({
	toggleSection,
	openSections,
	usersLoading,
	availableUsers,
	allUsers,
	addTeamMember,
	projectTeamMembers,
	updateTeamMemberRole,
	removeTeamMember,
	teamError,
	teamSaving,
	canManageTeam = false,
	leadReplacement = null,
	onCancelLeadReplacement,
	onConfirmLeadReplacement,
}) {
	const showReplacementPrompt = Boolean(
		canManageTeam && leadReplacement && onConfirmLeadReplacement
	);

	return (
		<section className="bg-white border border-gray-200 rounded-lg shadow-sm overflow-hidden">
			<div className="px-6 py-3 bg-gradient-to-r from-purple-25 to-white border-b border-purple-100">
				<div className="flex items-center gap-2">
					<UserIcon className="h-4 w-4 text-[#7F2487]" />
					<h2 className="text-sm font-bold text-gray-900">Project Team</h2>
				</div>
				<p className="text-xs text-gray-500 mt-0.5">
					{canManageTeam
						? 'Select team members from user master for this project'
						: 'You can view the project team. Only a project lead or team manager can change it.'}
				</p>
			</div>

			<div className="px-6 py-5 space-y-4">
				{teamError ? (
					<div
						role="alert"
						className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700"
					>
						{teamError}
					</div>
				) : null}
				{showReplacementPrompt ? (
					<LeadReplacementPrompt
						key={`${leadReplacement.operation}-${leadReplacement.memberId}`}
						leadReplacement={leadReplacement}
						projectTeamMembers={projectTeamMembers}
						teamSaving={teamSaving}
						onCancel={onCancelLeadReplacement}
						onConfirm={onConfirmLeadReplacement}
					/>
				) : null}
				{/* Add Team Member Section - Collapsible */}
				{canManageTeam ? (
					<div className="border border-purple-100 rounded-lg overflow-hidden">
						<button
							type="button"
							onClick={() => toggleSection('teamMemberAdd')}
							className="w-full bg-gradient-to-br from-purple-25 via-white to-purple-25 px-4 py-3 flex items-center justify-between hover:bg-purple-50 transition-colors"
						>
							<div className="flex items-center gap-2">
								<PlusIcon className="h-4 w-4 text-[#7F2487]" />
								<h4 className="text-sm font-semibold text-gray-700">
									Add Team Member
								</h4>
							</div>
							<ChevronDownIcon
								className={`h-4 w-4 text-gray-500 transition-transform duration-200 ${openSections.teamMemberAdd ? 'transform rotate-180' : ''}`}
							/>
						</button>

						{openSections.teamMemberAdd && (
							<div className="p-4 border-t border-purple-100">
								<label className="mb-1 block text-xs font-semibold text-gray-700">
									Search team members by name, email, or department
								</label>
								<SearchableSelect
									options={availableUsers.map((user) => {
										const name =
											user.employee_name ||
											user.full_name ||
											user.username ||
											user.email;
										return {
											id: user.id,
											value: String(user.id),
											label: isExternalUser(user)
												? externalLabel(name, vendorNameFor(user))
												: [
														name,
														user.email,
														user.employee_department || user.department,
													]
														.filter(Boolean)
														.join(' — '),
										};
									})}
									placeholder="Search users..."
									onChange={(val) => {
										const user = availableUsers.find(
											(u) => String(u.id) === val
										);
										if (user) addTeamMember(user);
									}}
								/>
								{usersLoading ? (
									<p className="mt-2 text-xs text-gray-500">Loading users...</p>
								) : availableUsers.length === 0 ? (
									<p className="mt-2 text-xs text-gray-500">
										{allUsers.length === 0
											? 'No users loaded. Please refresh the page.'
											: 'All users have been added to the team'}
									</p>
								) : null}
							</div>
						)}
					</div>
				) : null}

				{/* Current Team Members - Collapsible */}
				<div className="border border-gray-200 rounded-lg overflow-hidden">
					<button
						type="button"
						onClick={() => toggleSection('currentTeam')}
						className="w-full bg-gray-50 px-4 py-3 flex items-center justify-between hover:bg-gray-100 transition-colors"
					>
						<div className="flex items-center gap-2">
							<UserIcon className="h-4 w-4 text-[#7F2487]" />
							<h4 className="text-sm font-semibold text-gray-700">
								Current Team Members ({projectTeamMembers.length})
							</h4>
						</div>
						<ChevronDownIcon
							className={`h-4 w-4 text-gray-500 transition-transform duration-200 ${openSections.currentTeam ? 'transform rotate-180' : ''}`}
						/>
					</button>

					{openSections.currentTeam && (
						<div>
							{projectTeamMembers.length > 0 ? (
								<div className="overflow-x-auto">
									<table className="w-full text-xs">
										<thead className="bg-gray-50 border-b border-gray-200">
											<tr>
												<th className="px-3 py-2 text-left font-semibold text-gray-700">
													#
												</th>
												<th className="px-3 py-2 text-left font-semibold text-gray-700">
													Employee ID
												</th>
												<th className="px-3 py-2 text-left font-semibold text-gray-700">
													Name
												</th>
												<th className="px-3 py-2 text-left font-semibold text-gray-700">
													Email
												</th>
												<th className="px-3 py-2 text-left font-semibold text-gray-700">
													Department
												</th>
												<th className="px-3 py-2 text-left font-semibold text-gray-700">
													Position
												</th>
												<th className="px-3 py-2 text-left font-semibold text-gray-700">
													Project Role
												</th>
												{canManageTeam ? (
													<th className="px-3 py-2 text-center font-semibold text-gray-700">
														Actions
													</th>
												) : null}
											</tr>
										</thead>
										<tbody className="divide-y divide-gray-100">
											{projectTeamMembers.map((member, index) => {
												const external = isExternalMember(member);
												return (
													<tr
														key={memberKey(member)}
														className="hover:bg-gray-50 transition-colors"
													>
														<td className="px-3 py-2 text-gray-600">
															{index + 1}
														</td>
														<td className="px-3 py-2 text-gray-900 font-mono text-xs">
															{external ? '-' : member.employee_id || '-'}
														</td>
														<td className="px-3 py-2 text-gray-900 font-medium">
															<div className="flex flex-wrap items-center gap-1.5">
																<span>{member.name}</span>
																{external ? (
																	<span className="inline-flex items-center rounded-full border border-purple-200 bg-purple-50 px-1.5 py-0.5 text-[10px] font-semibold text-purple-800">
																		External
																	</span>
																) : null}
															</div>
															{external ? (
																<p className="mt-0.5 text-xs font-normal text-gray-600">
																	{vendorNameFor(member)}
																</p>
															) : null}
														</td>
														<td className="px-3 py-2 text-gray-600 text-xs">
															{member.email}
														</td>
														<td className="px-3 py-2 text-gray-600">
															{member.department || '-'}
														</td>
														<td className="px-3 py-2 text-gray-600">
															{member.position || '-'}
														</td>
														<td className="px-3 py-2">
															{canManageTeam ? (
																<select
																	aria-label={`Project role for ${memberName(member)}`}
																	value={external ? 'Team Member' : member.role}
																	disabled={teamSaving || external}
																	onChange={(e) =>
																		updateTeamMemberRole(
																			memberKey(member),
																			e.target.value
																		)
																	}
																	className="w-full px-2 py-1 border border-gray-300 rounded text-xs bg-white hover:border-blue-400 focus:border-blue-500 focus:outline-none cursor-pointer disabled:cursor-not-allowed disabled:bg-gray-50"
																>
																	{(external
																		? ['Team Member']
																		: TEAM_ROLES
																	).map((role) => (
																		<option key={role} value={role}>
																			{role}
																		</option>
																	))}
																</select>
															) : (
																<span className="text-gray-700">
																	{external ? 'Team Member' : member.role}
																</span>
															)}
														</td>
														{canManageTeam ? (
															<td className="px-3 py-2 text-center">
																<button
																	type="button"
																	onClick={() =>
																		removeTeamMember(memberKey(member))
																	}
																	disabled={teamSaving}
																	className="text-red-500 hover:text-red-700 p-1"
																	title="Remove from team"
																	aria-label={`Remove ${memberName(member)} from team`}
																>
																	<TrashIcon className="h-4 w-4" />
																</button>
															</td>
														) : null}
													</tr>
												);
											})}
										</tbody>
									</table>
								</div>
							) : (
								<div className="text-center py-12 text-gray-500">
									<UserIcon className="h-12 w-12 mx-auto text-gray-300 mb-3" />
									<p className="text-sm font-medium">
										No team members added yet
									</p>
									<p className="text-xs mt-1">
										{canManageTeam
											? 'Add team members from the user list above'
											: 'No team members are assigned to this project yet'}
									</p>
								</div>
							)}
						</div>
					)}
				</div>

				{/* Team Summary */}
				{projectTeamMembers.length > 0 && (
					<div className="bg-gradient-to-r from-purple-50 to-blue-50 rounded-lg p-4 border border-purple-100">
						<div className="flex items-center justify-between">
							<div>
								<h4 className="text-sm font-semibold text-gray-700">
									Team Summary
								</h4>
								<p className="text-xs text-gray-600 mt-0.5">
									Total members assigned to this project
								</p>
							</div>
							<div className="text-right">
								<div className="text-2xl font-bold text-[#7F2487]">
									{projectTeamMembers.length}
								</div>
								<div className="text-xs text-gray-600">Team Members</div>
							</div>
						</div>
					</div>
				)}
			</div>
		</section>
	);
}
