'use client';

import { Suspense, useEffect, useState } from 'react';

import Navbar from '@/components/Navbar';
import LoadingSpinner from '@/components/LoadingSpinner';
import { useRouter, useSearchParams } from 'next/navigation';
import { apiGet, apiPost, apiPut } from '@/lib/api-client';
import { useSessionRBAC } from '@/utils/client-rbac';
import {
	RESOURCES as RBAC_RESOURCES,
	PERMISSIONS as RBAC_PERMISSIONS,
} from '@/utils/rbac';
import Modal from '@/components/ui/modal';
import {
	UsersIcon,
	ClockIcon,
	MagnifyingGlassIcon,
	PlusIcon,
	LockClosedIcon,
	LockOpenIcon,
	LinkIcon,
	XMarkIcon,
	ChevronRightIcon,
	InformationCircleIcon,
	KeyIcon,
	PencilIcon,
	ShieldCheckIcon,
} from '@heroicons/react/24/outline';

// Tab configuration
const TABS = [
	{
		id: 'users',
		label: 'Users',
		icon: UsersIcon,
		description: 'Manage user accounts and their permissions',
	},
	{
		id: 'audit',
		label: 'Audit Log',
		icon: ClockIcon,
		description: 'View permission change history',
	},
];

export default function UserMasterPage() {
	const { loading: rbacLoading, can } = useSessionRBAC();
	const canUsersRead =
		!rbacLoading && can(RBAC_RESOURCES.USERS, RBAC_PERMISSIONS.READ);

	const [activeTab, setActiveTab] = useState('users');
	const [loading, setLoading] = useState(true);

	useEffect(() => {
		const timer = setTimeout(() => setLoading(false), 500);
		return () => clearTimeout(timer);
	}, []);

	if (rbacLoading || loading) {
		return (
			<div className="min-h-screen bg-gradient-to-br from-gray-50 to-gray-100">
				<Navbar />
				<LoadingSpinner
					message="Loading Users"
					subMessage="Fetching user data..."
					fullScreen={false}
				/>
			</div>
		);
	}

	if (!canUsersRead) {
		return (
			<div className="min-h-screen bg-gradient-to-br from-gray-50 to-gray-100">
				<Navbar />
				<div className="px-4 sm:px-6 lg:px-8 xl:px-12 2xl:px-16 py-8 pt-16 max-w-[1800px] mx-auto">
					<div className="flex items-center justify-center h-[calc(100vh-120px)]">
						<div className="text-center">
							<LockClosedIcon className="h-16 w-16 text-gray-400 mx-auto mb-4" />
							<h2 className="text-xl font-semibold text-gray-700">
								Access Denied
							</h2>
							<p className="text-gray-500 mt-2">
								You don&apos;t have permission to view this page.
							</p>
						</div>
					</div>
				</div>
			</div>
		);
	}

	return (
		<div className="min-h-screen bg-gradient-to-br from-gray-50 to-gray-100">
			<Navbar />

			<div className="px-4 sm:px-6 lg:px-8 xl:px-12 2xl:px-16 py-8 pt-16 max-w-[1800px] mx-auto">
				{/* Header */}
				<div className="mb-6 flex flex-col md:flex-row md:items-center md:justify-between gap-3">
					<div>
						<nav className="text-xs text-gray-500 mb-1" aria-label="Breadcrumb">
							<ol className="inline-flex items-center gap-2">
								<li>Home</li>
								<li className="text-gray-300">/</li>
								<li>Masters</li>
								<li className="text-gray-300">/</li>
								<li className="text-gray-700">User Management</li>
							</ol>
						</nav>
						<h1 className="text-3xl font-bold text-gray-900">
							User Management
						</h1>
					</div>
				</div>

				{/* Tab Navigation */}
				<div className="bg-white rounded-xl border border-gray-200 shadow-sm">
					<div className="border-b border-gray-200">
						<nav className="flex -mb-px" aria-label="Tabs">
							{TABS.map((tab) => {
								const Icon = tab.icon;
								const isActive = activeTab === tab.id;

								return (
									<button
										key={tab.id}
										onClick={() => setActiveTab(tab.id)}
										className={`
                      group relative flex-1 py-4 px-6 text-center border-b-2 font-medium text-sm transition-all
                      ${
												isActive
													? 'border-[#64126D] text-[#64126D] bg-purple-50/50'
													: 'border-transparent text-gray-500 hover:text-gray-700 hover:border-gray-300 hover:bg-gray-50'
											}
                    `}
									>
										<div className="flex items-center justify-center gap-2">
											<Icon
												className={`h-5 w-5 ${isActive ? 'text-[#64126D]' : 'text-gray-400 group-hover:text-gray-500'}`}
											/>
											<span>{tab.label}</span>
										</div>
									</button>
								);
							})}
						</nav>
					</div>

					{/* Tab Description */}
					<div className="px-6 py-3 bg-gray-50 border-b border-gray-200">
						<p className="text-sm text-gray-600">
							{TABS.find((t) => t.id === activeTab)?.description}
						</p>
					</div>

					{/* Tab Content Area */}
					<div className="min-w-0 p-3 sm:p-4 lg:p-5 min-h-[500px]">
						{activeTab === 'users' && (
							<Suspense
								fallback={
									<div className="py-12 text-center text-gray-500">
										Loading user accounts...
									</div>
								}
							>
								<UsersTabContent />
							</Suspense>
						)}
						{activeTab === 'audit' && <AuditTabContent />}
					</div>
				</div>
			</div>
		</div>
	);
}

// Users Tab - Shows only users (employees with user accounts)
function UsersTabContent() {
	const router = useRouter();
	const searchParams = useSearchParams();
	const { user: sessionUser, can } = useSessionRBAC();
	const canRepairLinks =
		!!sessionUser?.is_super_admin &&
		can(RBAC_RESOURCES.USERS, RBAC_PERMISSIONS.UPDATE);
	const [employees, setEmployees] = useState([]);
	const [vendors, setVendors] = useState([]);
	const [users, setUsers] = useState([]);
	const [loading, setLoading] = useState(true);
	const [searchQuery, setSearchQuery] = useState('');
	const [filterStatus, setFilterStatus] = useState('all');
	const [showCreateModal, setShowCreateModal] = useState(false);
	const [selectedEmployee, setSelectedEmployee] = useState(null);
	const [showResetPasswordModal, setShowResetPasswordModal] = useState(false);
	const [selectedUserForReset, setSelectedUserForReset] = useState(null);
	const [showEditModal, setShowEditModal] = useState(false);
	const [selectedUserForEdit, setSelectedUserForEdit] = useState(null);
	const [focusedAccountId, setFocusedAccountId] = useState('');
	const [accountActionError, setAccountActionError] = useState('');
	const [accountActionMessage, setAccountActionMessage] = useState('');
	const [repairingUser, setRepairingUser] = useState(null);
	const [accountLoadError, setAccountLoadError] = useState('');
	const [auxiliaryLoadErrors, setAuxiliaryLoadErrors] = useState([]);

	useEffect(() => {
		fetchData();
	}, []);

	useEffect(() => {
		const accountId = searchParams.get('account') || '';
		setFocusedAccountId(accountId);
		if (accountId) {
			setFilterStatus('all');
			setSearchQuery('');
		}
	}, [searchParams]);

	useEffect(() => {
		if (!focusedAccountId || loading) return;
		const row = Array.from(document.querySelectorAll('[data-account-id]')).find(
			(element) => element.dataset.accountId === focusedAccountId
		);
		row?.scrollIntoView?.({ block: 'center' });
		row?.focus();
	}, [focusedAccountId, loading, users]);

	const fetchData = async () => {
		setLoading(true);
		setAccountLoadError('');
		setAuxiliaryLoadErrors([]);
		const auxiliaryErrors = [];
		try {
			const accountPromise = (async () => {
				const allAccounts = [];
				let page = 1;
				let totalPages = 1;
				do {
					const response = await apiGet('/api/users/list', {
						page,
						limit: 1000,
					});
					allAccounts.push(...(response.data || []));
					totalPages = Number(response.pagination?.total) || 1;
					page = (Number(response.pagination?.current) || page) + 1;
				} while (page <= totalPages);
				setUsers(allAccounts);
			})().catch((error) => {
				setAccountLoadError(error.message || 'Could not load user accounts.');
			});
			const employeePromise = apiGet('/api/employees/list', { limit: 1000 })
				.then((data) => setEmployees(data.employees || data.data || []))
				.catch((error) =>
					auxiliaryErrors.push(
						`Employee candidates could not be loaded: ${error.message || 'Permission denied.'}`
					)
				);
			const vendorPromise = apiGet('/api/vendors')
				.then((data) => setVendors(data.data || []))
				.catch((error) =>
					auxiliaryErrors.push(
						`Vendor candidates could not be loaded: ${error.message || 'Permission denied.'}`
					)
				);
			await Promise.all([accountPromise, employeePromise, vendorPromise]);
		} finally {
			setAuxiliaryLoadErrors(auxiliaryErrors);
			setLoading(false);
		}
	};

	const unavailableCandidates = auxiliaryLoadErrors.length > 0;

	const employeesWithoutAccount = employees.filter((emp) => {
		if (!emp.id) return false;
		const empIdStr = String(emp.id);
		const hasAccountLink = users.some(
			(user) =>
				user.employee_id != null && String(user.employee_id) === empIdStr
		);
		const hasEmployeeLink =
			emp.linked_user_id != null && String(emp.linked_user_id) !== '';
		return !hasAccountLink && !hasEmployeeLink;
	});

	const changeAccess = async (user, status) => {
		setAccountActionError('');
		setAccountActionMessage('');
		try {
			await apiPut('/api/users', {
				id: user.id,
				status,
				is_active: status === 'active' ? 1 : 0,
			});
			setAccountActionMessage(
				status === 'active' ? 'Access restored.' : 'Access disabled.'
			);
			await fetchData();
		} catch (error) {
			setAccountActionError(error.message || 'Could not update access.');
		}
	};

	const repairEmployeeLink = async (user, employeeId, reason) => {
		setAccountActionError('');
		setAccountActionMessage('');
		await apiPost(`/api/users/${user.id}/employee-link-repair`, {
			employee_id: employeeId === '' ? null : Number(employeeId),
			reason,
		});
		setRepairingUser(null);
		await fetchData();
	};

	const getEmployeeForUser = (employeeId) => {
		return employees.find((e) => e.id === employeeId);
	};

	const getVendorForUser = (vendorId) => {
		return vendors.find((v) => v.id === vendorId);
	};

	// Get vendors without user accounts (for create user modal)
	const vendorsWithoutAccount = vendors.filter((vnd) => {
		if (!vnd.id) return false; // Skip vendors without valid id
		const vndIdStr = String(vnd.id);
		const hasUser = users.some(
			(u) => u.vendor_id && String(u.vendor_id) === vndIdStr
		);
		return !hasUser;
	});

	// Filter users based on search
	const filteredUsers = users.filter((user) => {
		const employee = getEmployeeForUser(user.employee_id);
		const vendor = getVendorForUser(user.vendor_id);
		const fullName = user.employee_id
			? (user.employee_name || user.full_name || user.username).toLowerCase()
			: employee
				? `${employee.first_name || ''} ${employee.last_name || ''}`.toLowerCase()
				: vendor
					? vendor.vendor_name?.toLowerCase()
					: '';
		const matchesSearch =
			!searchQuery ||
			user.username?.toLowerCase().includes(searchQuery.toLowerCase()) ||
			user.email?.toLowerCase().includes(searchQuery.toLowerCase()) ||
			user.employee_code?.toLowerCase().includes(searchQuery.toLowerCase()) ||
			fullName.includes(searchQuery.toLowerCase());

		const matchesFilter =
			filterStatus === 'all' ||
			(filterStatus === 'active' && user.status === 'active') ||
			(filterStatus === 'inactive' && user.status !== 'active');
		return matchesSearch && matchesFilter;
	});

	const totalUsers = users.length;
	const activeUsers = users.filter((u) => u.status === 'active').length;
	const inactiveUsers = totalUsers - activeUsers;

	// Count permissions for a user
	const getPermissionCount = (user) => {
		if (!user?.permissions) return 0;
		try {
			const perms =
				typeof user.permissions === 'string'
					? JSON.parse(user.permissions)
					: user.permissions;
			return Array.isArray(perms) ? perms.length : 0;
		} catch {
			return 0;
		}
	};

	// Navigate to permissions page
	const goToPermissions = (userId) => {
		router.push(`/masters/users/${userId}/permissions`);
	};

	if (loading) {
		return (
			<div className="flex items-center justify-center py-12">
				<div className="animate-spin rounded-full h-8 w-8 border-b-2 border-[#64126D]" />
			</div>
		);
	}

	return (
		<div className="space-y-6">
			{!repairingUser && accountLoadError && (
				<p
					role="alert"
					className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800"
				>
					User accounts could not be loaded: {accountLoadError}
				</p>
			)}
			{!repairingUser &&
				auxiliaryLoadErrors.map((message) => (
					<p
						key={message}
						role="alert"
						className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-800"
					>
						{message}
					</p>
				))}
			{!repairingUser && accountActionError && (
				<p
					role="alert"
					className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800"
				>
					{accountActionError}
				</p>
			)}

			{/* Stats Cards */}
			<div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
				<div className="bg-gradient-to-br from-purple-50 to-white rounded-lg border border-purple-100 p-4">
					<div className="text-sm text-gray-600">Total Users</div>
					<div className="text-2xl font-bold text-gray-900">{totalUsers}</div>
				</div>
				<div className="bg-gradient-to-br from-green-50 to-white rounded-lg border border-green-100 p-4">
					<div className="text-sm text-gray-600">Active Users</div>
					<div className="text-2xl font-bold text-green-600">{activeUsers}</div>
				</div>
				<div className="bg-gradient-to-br from-orange-50 to-white rounded-lg border border-orange-100 p-4">
					<div className="text-sm text-gray-600">Inactive Users</div>
					<div className="text-2xl font-bold text-orange-600">
						{inactiveUsers}
					</div>
				</div>
			</div>

			{/* Search and Filters */}
			<div className="flex flex-col sm:flex-row gap-4 justify-between">
				<div className="flex min-w-0 flex-col sm:flex-row gap-3 flex-1">
					<div className="relative min-w-0 flex-1 max-w-md">
						<MagnifyingGlassIcon className="h-5 w-5 text-gray-400 absolute left-3 top-1/2 -translate-y-1/2" />
						<input
							type="text"
							placeholder="Search by username, email, or name..."
							value={searchQuery}
							onChange={(e) => setSearchQuery(e.target.value)}
							className="w-full pl-10 pr-4 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-[#64126D] focus:border-[#64126D]"
						/>
					</div>
					<select
						value={filterStatus}
						onChange={(e) => setFilterStatus(e.target.value)}
						className="px-4 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-[#64126D] focus:border-[#64126D]"
					>
						<option value="all">All Users</option>
						<option value="active">Active</option>
						<option value="inactive">Inactive</option>
					</select>
				</div>
				<button
					onClick={() => setShowCreateModal(true)}
					disabled={
						!!accountLoadError ||
						unavailableCandidates ||
						(employeesWithoutAccount.length === 0 &&
							vendorsWithoutAccount.length === 0)
					}
					className="inline-flex items-center gap-2 px-4 py-2 bg-[#64126D] text-white rounded-lg hover:bg-[#4a0d52] transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
				>
					<PlusIcon className="h-5 w-5" />
					Create User
				</button>
			</div>

			{/* Users Table */}
			<div className="@container/users min-w-0 overflow-hidden bg-white rounded-lg border border-gray-200">
				<div className="min-w-0">
					<table
						aria-label="User accounts"
						className="block w-full @min-[52rem]/users:table @min-[52rem]/users:table-fixed"
					>
						<colgroup className="hidden @min-[52rem]/users:table-column-group">
							<col className="w-[24%]" />
							<col className="w-[23%]" />
							<col className="w-[13%]" />
							<col className="w-[12%]" />
							<col className="w-[10%]" />
							<col className="w-[18%]" />
						</colgroup>
						<thead className="sr-only bg-gray-50 @min-[52rem]/users:not-sr-only">
							<tr>
								<th
									scope="col"
									className="px-3 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider"
								>
									User
								</th>
								<th
									scope="col"
									className="px-3 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider"
								>
									Employee Details
								</th>
								<th
									scope="col"
									className="px-2 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider"
								>
									Permissions
								</th>
								<th
									scope="col"
									className="px-3 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider"
								>
									Last Login
								</th>
								<th
									scope="col"
									className="px-3 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider"
								>
									Status
								</th>
								<th
									scope="col"
									className="px-3 py-3 text-right text-xs font-medium text-gray-500 uppercase tracking-wider"
								>
									Actions
								</th>
							</tr>
						</thead>
						<tbody className="block divide-y divide-gray-200 @min-[52rem]/users:table-row-group">
							{accountActionError && (
								<tr className="block @min-[52rem]/users:table-row">
									<td
										colSpan={6}
										className="block @min-[52rem]/users:table-cell"
									>
										<p role="alert" className="px-6 py-2 text-sm text-red-700">
											{accountActionError}
										</p>
									</td>
								</tr>
							)}
							{accountActionMessage && (
								<tr className="block @min-[52rem]/users:table-row">
									<td
										colSpan={6}
										className="block @min-[52rem]/users:table-cell"
									>
										<p
											role="status"
											className="px-6 py-2 text-sm text-green-700"
										>
											{accountActionMessage}
										</p>
									</td>
								</tr>
							)}
							{filteredUsers.length === 0 ? (
								<tr className="block @min-[52rem]/users:table-row">
									<td
										colSpan={6}
										className="block px-6 py-12 text-center text-gray-500 @min-[52rem]/users:table-cell"
									>
										{accountLoadError
											? 'User accounts are unavailable.'
											: users.length === 0
												? 'No users found. Create a user from an employee.'
												: 'No users match your search.'}
									</td>
								</tr>
							) : (
								filteredUsers.map((user) => {
									const employee = getEmployeeForUser(user.employee_id);
									const fullName = user.employee_id
										? user.employee_name || user.full_name || user.username
										: employee
											? `${employee.first_name || ''} ${employee.last_name || ''}`.trim()
											: user.full_name || user.username;
									const permCount = getPermissionCount(user);
									return (
										<tr
											key={user.id}
											className={`grid min-w-0 grid-cols-2 hover:bg-gray-50 @min-[52rem]/users:table-row ${String(user.id) === focusedAccountId ? 'bg-purple-50 ring-2 ring-inset ring-[#64126D]' : ''}`}
											data-account-id={user.id}
											tabIndex={
												String(user.id) === focusedAccountId ? -1 : undefined
											}
										>
											<td className="col-span-2 block min-w-0 px-3 py-3 align-top @min-[52rem]/users:table-cell">
												<span
													aria-hidden="true"
													className="mb-1 block text-xs font-medium text-gray-500 @min-[52rem]/users:hidden"
												>
													User
												</span>
												<div className="flex min-w-0 items-start gap-2">
													<div className="h-8 w-8 shrink-0 rounded-full bg-[#64126D] flex items-center justify-center text-white font-medium">
														{fullName.charAt(0).toUpperCase()}
													</div>
													<div className="min-w-0 flex-1 [overflow-wrap:anywhere]">
														<div className="text-sm font-medium leading-5 text-gray-900">
															{user.username}
														</div>
														<div className="text-sm text-gray-500">
															{user.email}
														</div>
													</div>
												</div>
											</td>
											<td className="col-span-2 block min-w-0 px-3 py-3 align-top [overflow-wrap:anywhere] @min-[52rem]/users:table-cell">
												<span
													aria-hidden="true"
													className="mb-1 block text-xs font-medium text-gray-500 @min-[52rem]/users:hidden"
												>
													Employee Details
												</span>
												{user.employee_id ? (
													<div>
														<div className="text-sm font-medium text-gray-900">
															{fullName}
														</div>
														<div className="text-sm text-gray-500">
															{user.employee_code ||
																`Employee #${user.employee_id}`}
														</div>
													</div>
												) : employee ? (
													<div>
														<div className="text-sm font-medium text-gray-900">
															{fullName}
														</div>
														<div className="text-sm text-gray-500">
															{employee.department || '-'} •{' '}
															{employee.position || '-'}
														</div>
													</div>
												) : (
													<span className="text-sm text-gray-400 italic">
														No linked employee
													</span>
												)}
											</td>
											<td className="col-span-2 block min-w-0 px-3 py-3 align-top @min-[52rem]/users:table-cell @min-[52rem]/users:px-2">
												<span
													aria-hidden="true"
													className="mb-1 block text-xs font-medium text-gray-500 @min-[52rem]/users:hidden"
												>
													Permissions
												</span>
												<button
													type="button"
													onClick={() => goToPermissions(user.id)}
													aria-label={`${permCount} permissions`}
													title={`View ${permCount} permissions`}
													className="inline-flex min-h-8 min-w-8 items-center justify-center rounded-full bg-purple-100 px-2 py-1 text-xs font-medium tabular-nums text-purple-800 hover:bg-purple-200 transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-[#64126D] focus-visible:ring-offset-1"
												>
													{permCount}
												</button>
											</td>
											<td className="block min-w-0 px-3 py-3 align-top [overflow-wrap:anywhere] @min-[52rem]/users:table-cell">
												<span
													aria-hidden="true"
													className="mb-1 block text-xs font-medium text-gray-500 @min-[52rem]/users:hidden"
												>
													Last Login
												</span>
												<div className="text-sm text-gray-600">
													{user.last_login
														? new Date(user.last_login).toLocaleDateString()
														: 'Never'}
												</div>
											</td>
											<td className="block min-w-0 px-3 py-3 align-top @min-[52rem]/users:table-cell">
												<span
													aria-hidden="true"
													className="mb-1 block text-xs font-medium text-gray-500 @min-[52rem]/users:hidden"
												>
													Status
												</span>
												<span
													className={`inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-medium ${
														user.status === 'active'
															? 'bg-green-100 text-green-800'
															: 'bg-red-100 text-red-800'
													}`}
												>
													{user.status || 'Active'}
												</span>
											</td>
											<td className="col-span-2 block min-w-0 px-3 py-3 text-sm font-medium align-top @min-[52rem]/users:table-cell @min-[52rem]/users:text-right">
												<span
													aria-hidden="true"
													className="mb-1 block text-xs font-medium text-gray-500 @min-[52rem]/users:hidden"
												>
													Actions
												</span>
												<div className="flex min-w-0 flex-wrap items-center gap-1.5 @min-[52rem]/users:justify-end">
													<button
														type="button"
														onClick={() => {
															setSelectedUserForEdit(user);
															setShowEditModal(true);
														}}
														aria-label="Edit User"
														title="Edit User"
														className="inline-flex h-8 w-8 items-center justify-center rounded-lg border border-blue-200 bg-blue-50 text-blue-700 hover:bg-blue-100 transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-[#64126D] focus-visible:ring-offset-1"
													>
														<PencilIcon
															aria-hidden="true"
															className="h-4 w-4"
														/>
													</button>
													<button
														type="button"
														onClick={() => {
															setSelectedUserForReset(user);
															setShowResetPasswordModal(true);
														}}
														aria-label="Reset Password"
														title="Reset Password"
														className="inline-flex h-8 w-8 items-center justify-center rounded-lg border border-amber-200 bg-amber-50 text-amber-700 hover:bg-amber-100 transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-[#64126D] focus-visible:ring-offset-1"
													>
														<KeyIcon aria-hidden="true" className="h-4 w-4" />
													</button>
													<button
														type="button"
														onClick={() => goToPermissions(user.id)}
														aria-label="Manage Permissions"
														title="Manage Permissions"
														className="inline-flex h-8 w-8 items-center justify-center rounded-lg border border-[#64126D] bg-[#64126D] text-white shadow-sm hover:bg-[#4a0d52] transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-[#64126D] focus-visible:ring-offset-1"
													>
														<ShieldCheckIcon
															aria-hidden="true"
															className="h-4 w-4"
														/>
													</button>
													<button
														type="button"
														onClick={() =>
															changeAccess(
																user,
																user.status === 'active' ? 'inactive' : 'active'
															)
														}
														aria-label={
															user.status === 'active'
																? 'Disable Access'
																: 'Restore Access'
														}
														title={
															user.status === 'active'
																? 'Disable Access'
																: 'Restore Access'
														}
														className="inline-flex h-8 w-8 items-center justify-center rounded-lg bg-gray-700 text-white hover:bg-gray-800 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#64126D] focus-visible:ring-offset-1"
													>
														{user.status === 'active' ? (
															<LockClosedIcon
																aria-hidden="true"
																className="h-4 w-4"
															/>
														) : (
															<LockOpenIcon
																aria-hidden="true"
																className="h-4 w-4"
															/>
														)}
													</button>
													{canRepairLinks &&
														user.status !== 'active' &&
														Number(user.is_active) === 0 && (
															<button
																type="button"
																onClick={() => setRepairingUser(user)}
																aria-label="Repair Employee Link"
																title="Repair Employee Link"
																className="inline-flex h-8 w-8 items-center justify-center rounded-lg border border-amber-200 bg-amber-50 text-amber-800 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#64126D] focus-visible:ring-offset-1"
															>
																<LinkIcon
																	aria-hidden="true"
																	className="h-4 w-4"
																/>
															</button>
														)}
												</div>
											</td>
										</tr>
									);
								})
							)}
						</tbody>
					</table>
				</div>
			</div>

			{/* Create User Modal */}
			{showCreateModal && (
				<SelectEmployeeModal
					employees={employeesWithoutAccount}
					vendors={vendorsWithoutAccount}
					onSelect={(emp) => {
						setSelectedEmployee(emp);
					}}
					onClose={() => {
						setShowCreateModal(false);
						setSelectedEmployee(null);
					}}
					selectedEmployee={selectedEmployee}
					onSuccess={() => {
						setShowCreateModal(false);
						setSelectedEmployee(null);
						fetchData();
					}}
				/>
			)}

			{/* Reset Password Modal */}
			{showResetPasswordModal && selectedUserForReset && (
				<ResetPasswordModal
					user={selectedUserForReset}
					onClose={() => {
						setShowResetPasswordModal(false);
						setSelectedUserForReset(null);
					}}
					onSuccess={() => {
						setShowResetPasswordModal(false);
						setSelectedUserForReset(null);
						fetchData();
					}}
				/>
			)}

			{/* Edit User Modal */}
			{showEditModal && selectedUserForEdit && (
				<EditUserModal
					user={selectedUserForEdit}
					vendorName={
						getVendorForUser(selectedUserForEdit.vendor_id)?.vendor_name
					}
					onClose={() => {
						setShowEditModal(false);
						setSelectedUserForEdit(null);
					}}
					onSuccess={() => {
						setShowEditModal(false);
						setSelectedUserForEdit(null);
						fetchData();
					}}
				/>
			)}
			{repairingUser && (
				<EmployeeLinkRepairModal
					user={repairingUser}
					employees={employees}
					onClose={() => setRepairingUser(null)}
					onSubmit={(employeeId, reason) =>
						repairEmployeeLink(repairingUser, employeeId, reason)
					}
				/>
			)}
		</div>
	);
}

// Select Employee/Vendor Modal - First step to create a user
function SelectEmployeeModal({
	employees,
	vendors = [],
	onSelect,
	onClose,
	selectedEmployee,
	onSuccess,
}) {
	const router = useRouter();
	const [searchQuery, setSearchQuery] = useState('');
	const [accountType, setAccountType] = useState('employee'); // 'employee' or 'vendor'
	const [selectedEntity, setSelectedEntity] = useState(null); // Selected employee or vendor
	const [formData, setFormData] = useState({
		username: '',
		password: '',
		confirmPassword: '',
	});
	const [saving, setSaving] = useState(false);
	const [error, setError] = useState('');

	// Update form when entity is selected
	useEffect(() => {
		if (selectedEntity) {
			const email =
				accountType === 'employee'
					? selectedEntity.email
					: selectedEntity.email;
			setFormData((prev) => ({
				...prev,
				username: email?.split('@')[0] || '',
			}));
		}
	}, [selectedEntity, accountType]);

	// Filter employees based on search
	const filteredEmployees = employees.filter((emp) => {
		const fullName =
			`${emp.first_name || ''} ${emp.last_name || ''}`.toLowerCase();
		const empId = String(emp.employee_id || '').toLowerCase();
		return (
			!searchQuery ||
			fullName.includes(searchQuery.toLowerCase()) ||
			emp.email?.toLowerCase().includes(searchQuery.toLowerCase()) ||
			empId.includes(searchQuery.toLowerCase())
		);
	});

	// Filter vendors based on search
	const filteredVendors = vendors.filter((vnd) => {
		return (
			!searchQuery ||
			vnd.vendor_name?.toLowerCase().includes(searchQuery.toLowerCase()) ||
			vnd.email?.toLowerCase().includes(searchQuery.toLowerCase()) ||
			vnd.contact_person?.toLowerCase().includes(searchQuery.toLowerCase()) ||
			vnd.vendor_id?.toLowerCase().includes(searchQuery.toLowerCase())
		);
	});

	const handleSubmit = async (e) => {
		e.preventDefault();
		setError('');

		if (!selectedEntity) {
			setError(
				`Please select ${accountType === 'employee' ? 'an employee' : 'a vendor'} first`
			);
			return;
		}

		if (!formData.username || !formData.password) {
			setError('Username and password are required');
			return;
		}

		if (formData.password !== formData.confirmPassword) {
			setError('Passwords do not match');
			return;
		}

		if (formData.password.length < 6) {
			setError('Password must be at least 6 characters');
			return;
		}

		setSaving(true);
		try {
			const payload = {
				username: formData.username,
				password: formData.password,
				account_type: accountType,
				permissions: [],
			};

			if (accountType === 'employee') {
				payload.employee_id = selectedEntity.id;
				payload.email = selectedEntity.email;
				payload.full_name =
					`${selectedEntity.first_name || ''} ${selectedEntity.last_name || ''}`.trim();
			} else {
				payload.vendor_id = selectedEntity.id;
				payload.email = selectedEntity.email;
				payload.full_name =
					selectedEntity.contact_person || selectedEntity.vendor_name;
			}

			const data = await apiPost('/api/users', payload);
			if (data.success) {
				if (data.data?.id) {
					router.push(`/masters/users/${data.data.id}/permissions`);
				} else {
					onSuccess();
				}
			} else {
				setError(data.error || 'Failed to create user');
			}
		} catch {
			setError('Failed to create user');
		} finally {
			setSaving(false);
		}
	};

	const handleSelectEntity = (entity) => {
		setSelectedEntity(entity);
	};

	const handleBack = () => {
		setSelectedEntity(null);
		setFormData({ username: '', password: '', confirmPassword: '' });
		setError('');
	};

	return (
		<div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50">
			<div className="bg-white rounded-xl shadow-xl max-w-2xl w-full mx-4 max-h-[90vh] overflow-hidden flex flex-col">
				<div className="px-6 py-4 border-b border-gray-200 bg-gray-50 flex items-center justify-between">
					<div>
						<h3 className="text-lg font-semibold text-gray-900">Create User</h3>
						<p className="text-sm text-gray-500 mt-0.5">
							{selectedEntity
								? 'Set up login credentials'
								: `Select ${accountType === 'employee' ? 'an employee' : 'a vendor'} to create a user account`}
						</p>
					</div>
					<button
						onClick={onClose}
						className="p-1 hover:bg-gray-200 rounded-lg transition-colors"
					>
						<XMarkIcon className="h-5 w-5 text-gray-500" />
					</button>
				</div>

				{!selectedEntity ? (
					// Step 1: Select Employee or Vendor
					<div className="flex-1 overflow-hidden flex flex-col">
						{/* Account Type Toggle */}
						<div className="p-4 border-b border-gray-200 bg-gray-50">
							<div className="flex gap-2">
								<button
									type="button"
									onClick={() => {
										setAccountType('employee');
										setSearchQuery('');
									}}
									className={`flex-1 py-2 px-4 rounded-lg text-sm font-medium transition-colors ${
										accountType === 'employee'
											? 'bg-[#64126D] text-white'
											: 'bg-white text-gray-700 border border-gray-300 hover:bg-gray-50'
									}`}
								>
									Employee Account
								</button>
								<button
									type="button"
									onClick={() => {
										setAccountType('vendor');
										setSearchQuery('');
									}}
									className={`flex-1 py-2 px-4 rounded-lg text-sm font-medium transition-colors ${
										accountType === 'vendor'
											? 'bg-[#64126D] text-white'
											: 'bg-white text-gray-700 border border-gray-300 hover:bg-gray-50'
									}`}
								>
									Vendor Account
								</button>
							</div>
						</div>

						{/* Search */}
						<div className="p-4 border-b border-gray-200">
							<div className="relative">
								<MagnifyingGlassIcon className="h-5 w-5 text-gray-400 absolute left-3 top-1/2 -translate-y-1/2" />
								<input
									type="text"
									placeholder={
										accountType === 'employee'
											? 'Search employees...'
											: 'Search vendors...'
									}
									value={searchQuery}
									onChange={(e) => setSearchQuery(e.target.value)}
									className="w-full pl-10 pr-4 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-[#64126D] focus:border-[#64126D]"
								/>
							</div>
						</div>

						{/* List */}
						<div className="flex-1 overflow-y-auto p-4">
							{accountType === 'employee' ? (
								// Employee List
								filteredEmployees.length === 0 ? (
									<div className="text-center py-8 text-gray-500">
										{employees.length === 0
											? 'All employees already have user accounts'
											: 'No employees match your search'}
									</div>
								) : (
									<div className="space-y-2">
										{filteredEmployees.map((emp) => {
											const fullName =
												`${emp.first_name || ''} ${emp.last_name || ''}`.trim();
											return (
												<button
													key={emp.id}
													onClick={() => handleSelectEntity(emp)}
													className="w-full flex items-center gap-4 p-4 rounded-lg border border-gray-200 hover:border-[#64126D] hover:bg-purple-50 transition-all text-left"
												>
													<div className="h-12 w-12 rounded-full bg-[#64126D] flex items-center justify-center text-white font-medium text-lg">
														{fullName.charAt(0).toUpperCase()}
													</div>
													<div className="flex-1">
														<div className="font-medium text-gray-900">
															{fullName}
														</div>
														<div className="text-sm text-gray-500">
															{emp.email}
														</div>
														<div className="text-xs text-gray-400 mt-0.5">
															{emp.department || '-'} • {emp.position || '-'}
														</div>
													</div>
													<ChevronRightIcon className="h-5 w-5 text-gray-400" />
												</button>
											);
										})}
									</div>
								)
							) : // Vendor List
							filteredVendors.length === 0 ? (
								<div className="text-center py-8 text-gray-500">
									{vendors.length === 0
										? 'All vendors already have user accounts'
										: 'No vendors match your search'}
								</div>
							) : (
								<div className="space-y-2">
									{filteredVendors.map((vnd) => (
										<button
											key={vnd.id}
											onClick={() => handleSelectEntity(vnd)}
											className="w-full flex items-center gap-4 p-4 rounded-lg border border-gray-200 hover:border-[#64126D] hover:bg-purple-50 transition-all text-left"
										>
											<div className="h-12 w-12 rounded-full bg-blue-600 flex items-center justify-center text-white font-medium text-lg">
												{(vnd.vendor_name || 'V').charAt(0).toUpperCase()}
											</div>
											<div className="flex-1">
												<div className="font-medium text-gray-900">
													{vnd.vendor_name}
												</div>
												<div className="text-sm text-gray-500">
													{vnd.email || vnd.contact_person || '-'}
												</div>
												<div className="text-xs text-gray-400 mt-0.5">
													{vnd.vendor_type || '-'} • {vnd.status || 'Active'}
												</div>
											</div>
											<ChevronRightIcon className="h-5 w-5 text-gray-400" />
										</button>
									))}
								</div>
							)}
						</div>
					</div>
				) : (
					// Step 2: Set Credentials
					<form onSubmit={handleSubmit} className="p-6 space-y-4">
						{/* Selected Entity Info */}
						<div
							className={`rounded-lg p-4 border ${accountType === 'employee' ? 'bg-purple-50 border-purple-100' : 'bg-blue-50 border-blue-100'}`}
						>
							<div className="flex items-center gap-3">
								<div
									className={`h-12 w-12 rounded-full flex items-center justify-center text-white font-medium text-lg ${accountType === 'employee' ? 'bg-[#64126D]' : 'bg-blue-600'}`}
								>
									{accountType === 'employee'
										? `${selectedEntity.first_name || ''} ${selectedEntity.last_name || ''}`
												.charAt(0)
												.toUpperCase()
										: (selectedEntity.vendor_name || 'V')
												.charAt(0)
												.toUpperCase()}
								</div>
								<div className="flex-1">
									<div className="font-medium text-gray-900">
										{accountType === 'employee'
											? `${selectedEntity.first_name || ''} ${selectedEntity.last_name || ''}`.trim()
											: selectedEntity.vendor_name}
									</div>
									<div className="text-sm text-gray-500">
										{selectedEntity.email || '-'}
									</div>
									<div className="text-xs text-gray-400">
										{accountType === 'employee'
											? `${selectedEntity.department || '-'} • ${selectedEntity.position || '-'}`
											: `${selectedEntity.vendor_type || '-'} • ${selectedEntity.contact_person || '-'}`}
									</div>
								</div>
								<button
									type="button"
									onClick={handleBack}
									className="text-sm text-[#64126D] hover:underline"
								>
									Change
								</button>
							</div>
						</div>

						{/* Account Type Badge */}
						<div className="flex items-center gap-2">
							<span
								className={`px-2 py-1 text-xs font-medium rounded-full ${
									accountType === 'employee'
										? 'bg-purple-100 text-purple-700'
										: 'bg-blue-100 text-blue-700'
								}`}
							>
								{accountType === 'employee'
									? 'Employee Account'
									: 'Vendor Account'}
							</span>
						</div>

						{/* Username */}
						<div>
							<label className="block text-sm font-medium text-gray-700 mb-1">
								Username <span className="text-red-500">*</span>
							</label>
							<input
								type="text"
								value={formData.username}
								onChange={(e) =>
									setFormData({ ...formData, username: e.target.value })
								}
								className="w-full px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-[#64126D] focus:border-[#64126D]"
								placeholder="Enter username"
							/>
						</div>

						{/* Password */}
						<div>
							<label className="block text-sm font-medium text-gray-700 mb-1">
								Password <span className="text-red-500">*</span>
							</label>
							<input
								type="password"
								value={formData.password}
								onChange={(e) =>
									setFormData({ ...formData, password: e.target.value })
								}
								className="w-full px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-[#64126D] focus:border-[#64126D]"
								placeholder="Enter password (min 6 characters)"
							/>
						</div>

						{/* Confirm Password */}
						<div>
							<label className="block text-sm font-medium text-gray-700 mb-1">
								Confirm Password <span className="text-red-500">*</span>
							</label>
							<input
								type="password"
								value={formData.confirmPassword}
								onChange={(e) =>
									setFormData({ ...formData, confirmPassword: e.target.value })
								}
								className="w-full px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-[#64126D] focus:border-[#64126D]"
								placeholder="Confirm password"
							/>
						</div>

						<div className="bg-blue-50 rounded-lg p-3 border border-blue-100">
							<div className="flex gap-2">
								<InformationCircleIcon className="h-5 w-5 text-blue-500 flex-shrink-0 mt-0.5" />
								<p className="text-sm text-blue-700">
									After creating the account, you&apos;ll be redirected to
									assign permissions.
								</p>
							</div>
						</div>

						{/* Error Message */}
						{error && (
							<div className="bg-red-50 text-red-600 px-4 py-2 rounded-lg text-sm">
								{error}
							</div>
						)}

						{/* Actions */}
						<div className="flex justify-end gap-3 pt-4">
							<button
								type="button"
								onClick={onClose}
								className="px-4 py-2 text-gray-700 hover:bg-gray-100 rounded-lg transition-colors"
							>
								Cancel
							</button>
							<button
								type="submit"
								disabled={saving}
								className="px-4 py-2 bg-[#64126D] text-white rounded-lg hover:bg-[#4a0d52] transition-colors disabled:opacity-50 flex items-center gap-2"
							>
								{saving ? (
									<>
										<div className="animate-spin rounded-full h-4 w-4 border-b-2 border-white" />
										Creating...
									</>
								) : (
									'Create User'
								)}
							</button>
						</div>
					</form>
				)}
			</div>
		</div>
	);
}

// Create User Modal Component
function CreateUserModal({ employee, onClose, onSuccess }) {
	const router = useRouter();
	const [formData, setFormData] = useState({
		username: employee.email?.split('@')[0] || '',
		password: '',
		confirmPassword: '',
		role_id: '',
	});
	const [roles, setRoles] = useState([]);

	useEffect(() => {
		apiGet('/api/roles/list')
			.then((d) => {
				if (d.success) setRoles(d.data || []);
			})
			.catch(() => {});
	}, []);
	const [saving, setSaving] = useState(false);
	const [error, setError] = useState('');

	const handleSubmit = async (e) => {
		e.preventDefault();
		setError('');

		if (!formData.username || !formData.password) {
			setError('Username and password are required');
			return;
		}

		if (formData.password !== formData.confirmPassword) {
			setError('Passwords do not match');
			return;
		}

		if (formData.password.length < 6) {
			setError('Password must be at least 6 characters');
			return;
		}

		setSaving(true);
		try {
			const data = await apiPost('/api/users', {
				username: formData.username,
				password: formData.password,
				email: employee.email,
				employee_id: employee.id,
				permissions: [],
				role_id: formData.role_id || null,
			});
			if (data.success) {
				if (data.data?.id) {
					router.push(`/masters/users/${data.data.id}/permissions`);
				} else {
					onSuccess();
				}
			} else {
				setError(data.error || 'Failed to create user');
			}
		} catch {
			setError('Failed to create user');
		} finally {
			setSaving(false);
		}
	};

	const fullName =
		`${employee.first_name || ''} ${employee.last_name || ''}`.trim();

	return (
		<div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50">
			<div className="bg-white rounded-xl shadow-xl max-w-md w-full mx-4 overflow-hidden">
				<div className="px-6 py-4 border-b border-gray-200 bg-gray-50 flex items-center justify-between">
					<div>
						<h3 className="text-lg font-semibold text-gray-900">
							Create User Account
						</h3>
						<p className="text-sm text-gray-500 mt-0.5">for {fullName}</p>
					</div>
					<button
						onClick={onClose}
						className="p-1 hover:bg-gray-200 rounded-lg transition-colors"
					>
						<XMarkIcon className="h-5 w-5 text-gray-500" />
					</button>
				</div>

				<form onSubmit={handleSubmit} className="p-6 space-y-4">
					{/* Employee Info */}
					<div className="bg-purple-50 rounded-lg p-4 border border-purple-100">
						<div className="flex items-center gap-3">
							<div className="h-12 w-12 rounded-full bg-[#64126D] flex items-center justify-center text-white font-medium text-lg">
								{fullName.charAt(0).toUpperCase()}
							</div>
							<div>
								<div className="font-medium text-gray-900">{fullName}</div>
								<div className="text-sm text-gray-500">{employee.email}</div>
								<div className="text-xs text-gray-400">
									{employee.department} • {employee.position}
								</div>
							</div>
						</div>
					</div>

					{/* Username */}
					<div>
						<label className="block text-sm font-medium text-gray-700 mb-1">
							Username <span className="text-red-500">*</span>
						</label>
						<input
							type="text"
							value={formData.username}
							onChange={(e) =>
								setFormData({ ...formData, username: e.target.value })
							}
							className="w-full px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-[#64126D] focus:border-[#64126D]"
							placeholder="Enter username"
						/>
					</div>

					{/* Password */}
					<div>
						<label className="block text-sm font-medium text-gray-700 mb-1">
							Password <span className="text-red-500">*</span>
						</label>
						<input
							type="password"
							value={formData.password}
							onChange={(e) =>
								setFormData({ ...formData, password: e.target.value })
							}
							className="w-full px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-[#64126D] focus:border-[#64126D]"
							placeholder="Enter password"
						/>
					</div>

					{/* Confirm Password */}
					<div>
						<label className="block text-sm font-medium text-gray-700 mb-1">
							Confirm Password <span className="text-red-500">*</span>
						</label>
						<input
							type="password"
							value={formData.confirmPassword}
							onChange={(e) =>
								setFormData({ ...formData, confirmPassword: e.target.value })
							}
							className="w-full px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-[#64126D] focus:border-[#64126D]"
							placeholder="Confirm password"
						/>
					</div>

					{roles.length > 0 && (
						<div>
							<label className="block text-sm font-medium text-gray-700 mb-1">
								Role
							</label>
							<select
								value={formData.role_id}
								onChange={(e) =>
									setFormData({ ...formData, role_id: e.target.value })
								}
								className="w-full px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-[#64126D] focus:border-[#64126D]"
							>
								<option value="">No role (set permissions manually)</option>
								{roles.map((r) => (
									<option key={r.id} value={r.id}>
										{r.role_name} {r.role_code ? `(${r.role_code})` : ''}
									</option>
								))}
							</select>
						</div>
					)}

					<div className="bg-blue-50 rounded-lg p-3 border border-blue-100">
						<div className="flex gap-2">
							<InformationCircleIcon className="h-5 w-5 text-blue-500 flex-shrink-0 mt-0.5" />
							<p className="text-sm text-blue-700">
								After creating the account, you&apos;ll be redirected to assign
								permissions.
							</p>
						</div>
					</div>

					{/* Error Message */}
					{error && (
						<div className="bg-red-50 text-red-600 px-4 py-2 rounded-lg text-sm">
							{error}
						</div>
					)}

					{/* Actions */}
					<div className="flex justify-end gap-3 pt-4">
						<button
							type="button"
							onClick={onClose}
							className="px-4 py-2 text-gray-700 hover:bg-gray-100 rounded-lg transition-colors"
						>
							Cancel
						</button>
						<button
							type="submit"
							disabled={saving}
							className="px-4 py-2 bg-[#64126D] text-white rounded-lg hover:bg-[#4a0d52] transition-colors disabled:opacity-50 flex items-center gap-2"
						>
							{saving ? (
								<>
									<div className="animate-spin rounded-full h-4 w-4 border-b-2 border-white" />
									Creating...
								</>
							) : (
								'Create & Set Permissions'
							)}
						</button>
					</div>
				</form>
			</div>
		</div>
	);
}

// Reset Password Modal
function ResetPasswordModal({ user, onClose, onSuccess }) {
	const [formData, setFormData] = useState({
		newPassword: '',
		confirmPassword: '',
	});
	const [saving, setSaving] = useState(false);
	const [error, setError] = useState('');
	const [success, setSuccess] = useState('');

	const handleSubmit = async (e) => {
		e.preventDefault();
		setError('');
		setSuccess('');

		if (!formData.newPassword) {
			setError('New password is required');
			return;
		}

		if (formData.newPassword.length < 6) {
			setError('Password must be at least 6 characters');
			return;
		}

		if (formData.newPassword !== formData.confirmPassword) {
			setError('Passwords do not match');
			return;
		}

		setSaving(true);
		try {
			const data = await apiPost('/api/users/reset-password', {
				user_id: user.id,
				new_password: formData.newPassword,
			});
			if (data.success) {
				setSuccess(data.message || 'Password reset successfully');
				setTimeout(() => {
					onSuccess();
				}, 1500);
			} else {
				setError(data.error || 'Failed to reset password');
			}
		} catch {
			setError('Failed to reset password');
		} finally {
			setSaving(false);
		}
	};

	const fullName = user.full_name || user.username;

	return (
		<div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50">
			<div className="bg-white rounded-xl shadow-xl max-w-md w-full mx-4">
				<div className="px-6 py-4 border-b border-gray-200 bg-gray-50 flex items-center justify-between rounded-t-xl">
					<div>
						<h3 className="text-lg font-semibold text-gray-900">
							Reset Password
						</h3>
						<p className="text-sm text-gray-500 mt-0.5">For user: {fullName}</p>
					</div>
					<button
						onClick={onClose}
						className="text-gray-400 hover:text-gray-600"
					>
						<XMarkIcon className="h-6 w-6" />
					</button>
				</div>

				<form onSubmit={handleSubmit} className="p-6 space-y-4">
					<div className="bg-amber-50 rounded-lg p-3 border border-amber-100">
						<div className="flex gap-2">
							<KeyIcon className="h-5 w-5 text-amber-500 flex-shrink-0 mt-0.5" />
							<p className="text-sm text-amber-700">
								This will reset the password for{' '}
								<strong>{user.username}</strong>. The user will need to use the
								new password on their next login.
							</p>
						</div>
					</div>

					<div>
						<label className="block text-sm font-medium text-gray-700 mb-1">
							New Password <span className="text-red-500">*</span>
						</label>
						<input
							type="password"
							value={formData.newPassword}
							onChange={(e) =>
								setFormData({ ...formData, newPassword: e.target.value })
							}
							className="w-full px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-[#64126D] focus:border-[#64126D]"
							placeholder="Enter new password"
							minLength={6}
						/>
					</div>

					<div>
						<label className="block text-sm font-medium text-gray-700 mb-1">
							Confirm Password <span className="text-red-500">*</span>
						</label>
						<input
							type="password"
							value={formData.confirmPassword}
							onChange={(e) =>
								setFormData({ ...formData, confirmPassword: e.target.value })
							}
							className="w-full px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-[#64126D] focus:border-[#64126D]"
							placeholder="Confirm new password"
						/>
					</div>

					{/* Success Message */}
					{success && (
						<div className="bg-green-50 text-green-600 px-4 py-2 rounded-lg text-sm flex items-center gap-2">
							<svg
								className="h-5 w-5"
								fill="none"
								viewBox="0 0 24 24"
								stroke="currentColor"
							>
								<path
									strokeLinecap="round"
									strokeLinejoin="round"
									strokeWidth={2}
									d="M5 13l4 4L19 7"
								/>
							</svg>
							{success}
						</div>
					)}

					{/* Error Message */}
					{error && (
						<div className="bg-red-50 text-red-600 px-4 py-2 rounded-lg text-sm">
							{error}
						</div>
					)}

					{/* Actions */}
					<div className="flex justify-end gap-3 pt-4">
						<button
							type="button"
							onClick={onClose}
							className="px-4 py-2 text-gray-700 hover:bg-gray-100 rounded-lg transition-colors"
						>
							Cancel
						</button>
						<button
							type="submit"
							disabled={saving || success}
							className="px-4 py-2 bg-amber-600 text-white rounded-lg hover:bg-amber-700 transition-colors disabled:opacity-50 flex items-center gap-2"
						>
							{saving ? (
								<>
									<div className="animate-spin rounded-full h-4 w-4 border-b-2 border-white" />
									Resetting...
								</>
							) : (
								<>
									<KeyIcon className="h-4 w-4" />
									Reset Password
								</>
							)}
						</button>
					</div>
				</form>
			</div>
		</div>
	);
}

// Edit User Modal
function EditUserModal({ user, vendorName, onClose, onSuccess }) {
	const [formData, setFormData] = useState({
		username: user.username || '',
		email: user.email || '',
		full_name: vendorName || user.full_name || '',
		status: user.status || 'active',
		department: user.department || '',
		role_id: user.role_id || '',
	});
	const [roles, setRoles] = useState([]);
	const [saving, setSaving] = useState(false);
	const [error, setError] = useState('');
	const [success, setSuccess] = useState('');

	useEffect(() => {
		apiGet('/api/roles/list')
			.then((d) => {
				if (d.success) setRoles(d.data || []);
			})
			.catch(() => {});
	}, []);

	const handleSubmit = async (e) => {
		e.preventDefault();
		setError('');
		setSuccess('');

		if (!formData.username) {
			setError('Username is required');
			return;
		}

		setSaving(true);
		try {
			const data = await apiPut('/api/users', {
				id: user.id,
				username: formData.username,
				email: formData.email,
				full_name: formData.full_name,
				status: formData.status,
				department: formData.department,
				role_id: formData.role_id || null,
			});
			if (data.success) {
				setSuccess('User updated successfully');
				setTimeout(() => {
					onSuccess();
				}, 1000);
			} else {
				setError(data.error || 'Failed to update user');
			}
		} catch {
			setError('Failed to update user');
		} finally {
			setSaving(false);
		}
	};

	return (
		<div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50">
			<div className="bg-white rounded-xl shadow-xl max-w-lg w-full mx-4">
				<div className="px-6 py-4 border-b border-gray-200 bg-gradient-to-r from-blue-50 to-white flex items-center justify-between rounded-t-xl">
					<div>
						<h3 className="text-lg font-semibold text-gray-900">Edit User</h3>
						<p className="text-sm text-gray-500 mt-0.5">
							Update user account details
						</p>
					</div>
					<button
						onClick={onClose}
						className="text-gray-400 hover:text-gray-600"
					>
						<XMarkIcon className="h-6 w-6" />
					</button>
				</div>

				<form onSubmit={handleSubmit} className="p-6 space-y-4">
					{/* Linked Employee Info */}
					{user.employee_id && (
						<div className="bg-purple-50 rounded-lg p-3 border border-purple-100">
							<p className="font-medium text-gray-900">
								{user.employee_name || user.full_name || user.username}
							</p>
							<p className="text-xs text-gray-500">
								{user.employee_code || `Employee #${user.employee_id}`}
							</p>
							<p className="text-xs text-gray-600">
								Ownership cannot be changed while editing this account.
							</p>
						</div>
					)}

					<div className="grid grid-cols-2 gap-4">
						<div>
							<label className="block text-sm font-medium text-gray-700 mb-1">
								Username <span className="text-red-500">*</span>
							</label>
							<input
								type="text"
								value={formData.username}
								onChange={(e) =>
									setFormData({ ...formData, username: e.target.value })
								}
								className="w-full px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-blue-500"
								placeholder="Enter username"
							/>
						</div>

						<div>
							<label className="block text-sm font-medium text-gray-700 mb-1">
								Email
							</label>
							<input
								type="email"
								value={formData.email}
								onChange={(e) =>
									setFormData({ ...formData, email: e.target.value })
								}
								className="w-full px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-blue-500"
								placeholder="Enter email"
							/>
						</div>
					</div>

					<div>
						<label className="block text-sm font-medium text-gray-700 mb-1">
							Full Name
						</label>
						<input
							type="text"
							value={formData.full_name}
							onChange={(e) =>
								setFormData({ ...formData, full_name: e.target.value })
							}
							className="w-full px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-blue-500"
							placeholder="Enter full name"
						/>
					</div>

					<div className="grid grid-cols-2 gap-4">
						<div>
							<label className="block text-sm font-medium text-gray-700 mb-1">
								Department
							</label>
							<input
								type="text"
								value={formData.department}
								onChange={(e) =>
									setFormData({ ...formData, department: e.target.value })
								}
								className="w-full px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-blue-500"
								placeholder="Enter department"
							/>
						</div>

						<div>
							<label className="block text-sm font-medium text-gray-700 mb-1">
								Status
							</label>
							<select
								value={formData.status}
								onChange={(e) =>
									setFormData({ ...formData, status: e.target.value })
								}
								className="w-full px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-blue-500"
							>
								<option value="active">Active</option>
								<option value="inactive">Inactive</option>
							</select>
						</div>
					</div>

					{roles.length > 0 && (
						<div>
							<label className="block text-sm font-medium text-gray-700 mb-1">
								Role
							</label>
							<select
								value={formData.role_id}
								onChange={(e) =>
									setFormData({ ...formData, role_id: e.target.value })
								}
								className="w-full px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-blue-500"
							>
								<option value="">No role (permissions set manually)</option>
								{roles.map((r) => (
									<option key={r.id} value={r.id}>
										{r.role_name} {r.role_code ? `(${r.role_code})` : ''}
									</option>
								))}
							</select>
							<p className="text-xs text-gray-400 mt-1">
								Role-based permissions are merged with user-specific
								permissions.
							</p>
						</div>
					)}

					{/* Success Message */}
					{success && (
						<div className="bg-green-50 text-green-600 px-4 py-2 rounded-lg text-sm flex items-center gap-2">
							<svg
								className="h-5 w-5"
								fill="none"
								viewBox="0 0 24 24"
								stroke="currentColor"
							>
								<path
									strokeLinecap="round"
									strokeLinejoin="round"
									strokeWidth={2}
									d="M5 13l4 4L19 7"
								/>
							</svg>
							{success}
						</div>
					)}

					{/* Error Message */}
					{error && (
						<div className="bg-red-50 text-red-600 px-4 py-2 rounded-lg text-sm">
							{error}
						</div>
					)}

					{/* Actions */}
					<div className="flex justify-end gap-3 pt-4 border-t border-gray-200">
						<button
							type="button"
							onClick={onClose}
							className="px-4 py-2 text-gray-700 hover:bg-gray-100 rounded-lg transition-colors"
						>
							Cancel
						</button>
						<button
							type="submit"
							disabled={saving || !!success}
							className="px-4 py-2 bg-blue-600 text-white rounded-lg hover:bg-blue-700 transition-colors disabled:opacity-50 flex items-center gap-2"
						>
							{saving ? (
								<>
									<div className="animate-spin rounded-full h-4 w-4 border-b-2 border-white" />
									Saving...
								</>
							) : (
								<>
									<PencilIcon className="h-4 w-4" />
									Save Changes
								</>
							)}
						</button>
					</div>
				</form>
			</div>
		</div>
	);
}

function EmployeeLinkRepairModal({ user, employees, onClose, onSubmit }) {
	const [employeeId, setEmployeeId] = useState('');
	const [reason, setReason] = useState('');
	const [error, setError] = useState('');
	const [pending, setPending] = useState(false);
	const selectedEmployee = employees.find(
		(employee) => String(employee.id) === String(employeeId)
	);
	const ownerName = user.employee_name || user.full_name || user.username;
	const ownerCode = user.employee_code;
	const submit = async (event) => {
		event.preventDefault();
		if (pending) return;
		if (!reason.trim()) {
			setError('Enter a reason for this repair.');
			event.currentTarget.elements.namedItem('reason')?.focus();
			return;
		}
		setError('');
		setPending(true);
		try {
			await onSubmit(employeeId, reason.trim());
		} catch (submitError) {
			setError(submitError.message || 'Could not repair Employee link.');
		} finally {
			setPending(false);
		}
	};
	return (
		<Modal
			open
			onClose={pending ? () => {} : onClose}
			title="Repair Employee Link"
			size="md"
		>
			<form onSubmit={submit} className="space-y-4">
				<p className="text-sm text-gray-700">
					Confirming repair for <strong>{ownerName}</strong>
					{ownerCode ? ` (${ownerCode})` : ''}. Choose the correct Employee.
					This is available only for inactive accounts; the reason is recorded.
				</p>
				<p className="text-sm font-medium text-gray-800">
					{selectedEmployee
						? `Confirm link to ${selectedEmployee.first_name} ${selectedEmployee.last_name} (${selectedEmployee.employee_id}).`
						: 'Confirm that this account should have no linked Employee.'}
				</p>
				<div>
					<label
						htmlFor="repair-employee"
						className="block text-sm font-medium"
					>
						Employee
					</label>
					<select
						id="repair-employee"
						value={employeeId}
						onChange={(event) => setEmployeeId(event.target.value)}
						className="mt-1 w-full rounded border px-3 py-2"
					>
						<option value="">Unlink account</option>
						{employees.map((employee) => (
							<option key={employee.id} value={employee.id}>
								{employee.first_name} {employee.last_name} (
								{employee.employee_id})
							</option>
						))}
					</select>
				</div>
				<div>
					<label htmlFor="repair-reason" className="block text-sm font-medium">
						Reason (required)
					</label>
					<textarea
						id="repair-reason"
						name="reason"
						required
						value={reason}
						onChange={(event) => setReason(event.target.value)}
						className="mt-1 w-full rounded border px-3 py-2"
					/>
				</div>
				{error && (
					<p
						role="alert"
						className="rounded border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800"
					>
						{error}
					</p>
				)}
				<div className="flex justify-end gap-3">
					<button
						type="button"
						disabled={pending}
						onClick={onClose}
						className="rounded border px-4 py-2 disabled:opacity-50"
					>
						Cancel
					</button>
					<button
						type="submit"
						disabled={pending}
						className="rounded bg-[#64126D] px-4 py-2 text-white disabled:opacity-50"
					>
						{pending ? 'Repairing…' : 'Confirm Repair'}
					</button>
				</div>
			</form>
		</Modal>
	);
}

function AuditTabContent() {
	return (
		<div className="space-y-4">
			<div className="bg-gray-50 rounded-lg border-2 border-dashed border-gray-300 p-12 text-center">
				<ClockIcon className="h-12 w-12 text-gray-400 mx-auto mb-4" />
				<h3 className="text-lg font-medium text-gray-900 mb-2">Audit Log</h3>
				<p className="text-gray-500">
					Permission change history will be displayed here.
				</p>
			</div>
		</div>
	);
}
