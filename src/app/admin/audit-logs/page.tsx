'use client';

import {
	Fragment,
	Suspense,
	useCallback,
	useEffect,
	useId,
	useRef,
	useState,
	type ReactNode,
} from 'react';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import {
	ArrowPathIcon,
	ChevronDownIcon,
	DocumentTextIcon,
	FunnelIcon,
	MagnifyingGlassIcon,
} from '@heroicons/react/24/outline';

import AccessGuard from '@/components/AccessGuard';
import Navbar from '@/components/Navbar';
import { Button } from '@/components/ui/button';
import { FieldGroup, Input, Select } from '@/components/ui/form-fields';
import { apiGet } from '@/lib/api-client';
import {
	AUDIT_ACTION_LABELS,
	AUDIT_SOURCE_LABELS,
	auditActionLabel,
	auditResourceLabel,
	type AuditLogEntry,
	type AuditLogResponse,
} from '@/lib/audit-log';
import { cn } from '@/lib/cn';
import { formatDateTime } from '@/lib/format';
import { useSessionRBAC } from '@/utils/client-rbac';

const PAGE_SIZE = 20;
const SEARCH_DEBOUNCE_MS = 300;
const TABLE_COLUMN_COUNT = 8;
const DEFAULT_PATHNAME = '/admin/audit-logs';

interface AuditQuery {
	source: string;
	action: string;
	resource: string;
	start_date: string;
	end_date: string;
	search: string;
	page: number;
}

function parseQuery(params: URLSearchParams): AuditQuery {
	const pageValue = Number(params.get('page'));
	return {
		source: params.get('source') ?? '',
		action: params.get('action') ?? '',
		resource: params.get('resource') ?? '',
		start_date: params.get('start_date') ?? '',
		end_date: params.get('end_date') ?? '',
		search: params.get('search') ?? '',
		page: Number.isInteger(pageValue) && pageValue > 0 ? pageValue : 1,
	};
}

function serializeQuery(query: AuditQuery): string {
	const params = new URLSearchParams();
	if (query.source) params.set('source', query.source);
	if (query.action) params.set('action', query.action);
	if (query.resource) params.set('resource', query.resource);
	if (query.start_date) params.set('start_date', query.start_date);
	if (query.end_date) params.set('end_date', query.end_date);
	if (query.search) params.set('search', query.search);
	if (query.page > 1) params.set('page', String(query.page));
	return params.toString();
}

function queriesEqual(a: AuditQuery, b: AuditQuery): boolean {
	return (
		a.source === b.source &&
		a.action === b.action &&
		a.resource === b.resource &&
		a.start_date === b.start_date &&
		a.end_date === b.end_date &&
		a.search === b.search &&
		a.page === b.page
	);
}

function hasActiveFilters(query: AuditQuery): boolean {
	return Boolean(
		query.source ||
		query.action ||
		query.resource ||
		query.start_date ||
		query.end_date ||
		query.search
	);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function valuesEqual(a: unknown, b: unknown): boolean {
	if (a === b) return true;
	if (a === null || b === null || typeof a !== typeof b) return false;
	if (Array.isArray(a) || Array.isArray(b)) {
		if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) {
			return false;
		}
		return a.every((item, index) => valuesEqual(item, b[index]));
	}
	if (isPlainObject(a) && isPlainObject(b)) {
		const keys = Object.keys(a);
		if (keys.length !== Object.keys(b).length) return false;
		return keys.every(
			(key) =>
				Object.prototype.hasOwnProperty.call(b, key) &&
				valuesEqual(a[key], b[key])
		);
	}
	return false;
}

function safeStringify(value: unknown): string {
	try {
		const text = JSON.stringify(value, null, 2);
		return text === undefined ? String(value) : text;
	} catch {
		return String(value);
	}
}

function formatFieldLabel(key: string): string {
	const spaced = key
		.replace(/_/g, ' ')
		.replace(/([a-z0-9])([A-Z])/g, '$1 $2')
		.trim();
	if (!spaced) return key;
	return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

function permissionsOf(value: unknown): string[] | null {
	if (!isPlainObject(value) || !Array.isArray(value.permissions)) return null;
	return value.permissions.map((item) =>
		typeof item === 'string' ? item : safeStringify(item)
	);
}

const ACTION_TONES: Record<string, string> = {
	update_permissions: 'bg-purple-100 text-purple-800',
	create: 'bg-green-100 text-green-800',
	update: 'bg-blue-100 text-blue-800',
	delete: 'bg-red-100 text-red-800',
	approve: 'bg-green-100 text-green-800',
	reject: 'bg-red-100 text-red-800',
	assign: 'bg-indigo-100 text-indigo-800',
	upload: 'bg-cyan-100 text-cyan-800',
	finalize: 'bg-blue-100 text-blue-800',
	lock: 'bg-gray-100 text-gray-800',
	reopen: 'bg-amber-100 text-amber-800',
	correct: 'bg-amber-100 text-amber-800',
	revise: 'bg-amber-100 text-amber-800',
	cancel: 'bg-gray-100 text-gray-800',
	login: 'bg-cyan-100 text-cyan-800',
	logout: 'bg-gray-100 text-gray-800',
};

const STATUS_TONES: Record<string, string> = {
	success: 'border-green-200 bg-green-100 text-green-800',
	failed: 'border-red-200 bg-red-100 text-red-800',
	pending: 'border-amber-200 bg-amber-100 text-amber-800',
};

function ActionBadge({ action }: { action: string }) {
	return (
		<span
			className={cn(
				'inline-flex whitespace-nowrap rounded-full px-2.5 py-0.5 text-xs font-semibold',
				ACTION_TONES[action] ?? 'bg-gray-100 text-gray-800'
			)}
		>
			{auditActionLabel(action)}
		</span>
	);
}

function StatusBadge({ status }: { status: string }) {
	const normalized = status.toLowerCase();
	const label = normalized
		? normalized.charAt(0).toUpperCase() + normalized.slice(1)
		: status;
	return (
		<span
			className={cn(
				'inline-flex items-center rounded-md border px-1.5 py-0.5 text-[11px] font-semibold',
				STATUS_TONES[normalized] ??
					'border-border bg-muted text-muted-foreground'
			)}
		>
			{label}
		</span>
	);
}

function ValueView({
	value,
	present = true,
}: {
	value: unknown;
	present?: boolean;
}) {
	if (!present) {
		return <span className="text-xs text-muted-foreground">Not set</span>;
	}
	if (value === null || value === undefined) {
		return <span className="text-xs text-muted-foreground">None</span>;
	}
	if (typeof value === 'string') {
		if (value === '') {
			return <span className="text-xs text-muted-foreground">Empty text</span>;
		}
		return (
			<pre className="whitespace-pre-wrap break-words rounded-md border border-border bg-card/60 p-2 font-mono text-xs text-foreground">
				{value}
			</pre>
		);
	}
	if (Array.isArray(value)) {
		if (value.length === 0) {
			return <span className="text-xs text-muted-foreground">Empty list</span>;
		}
		return (
			<pre className="whitespace-pre-wrap break-words rounded-md border border-border bg-card/60 p-2 font-mono text-xs text-foreground">
				{safeStringify(value)}
			</pre>
		);
	}
	if (isPlainObject(value)) {
		if (Object.keys(value).length === 0) {
			return (
				<span className="text-xs text-muted-foreground">Empty object</span>
			);
		}
		return (
			<pre className="whitespace-pre-wrap break-words rounded-md border border-border bg-card/60 p-2 font-mono text-xs text-foreground">
				{safeStringify(value)}
			</pre>
		);
	}
	return (
		<code className="rounded bg-muted px-1.5 py-0.5 font-mono text-xs text-foreground">
			{String(value)}
		</code>
	);
}

function PermissionPanel({
	title,
	permissions,
	rawPermissions,
	otherSide,
	side,
	hasValue,
}: {
	title: string;
	permissions: string[];
	rawPermissions?: unknown;
	otherSide: Set<string>;
	side: 'previous' | 'updated';
	hasValue: boolean;
}) {
	return (
		<div className="rounded-lg border border-border bg-background p-3">
			<p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
				{title}
			</p>
			{permissions.length === 0 ? (
				rawPermissions !== undefined ? (
					<div className="mt-2">
						<ValueView value={rawPermissions} />
					</div>
				) : (
					<p className="mt-2 text-xs text-muted-foreground">
						{hasValue ? 'No permissions.' : 'None recorded.'}
					</p>
				)
			) : (
				<ul className="mt-2 flex flex-wrap gap-1.5">
					{permissions.map((permission, index) => {
						const changed = !otherSide.has(permission);
						const marker =
							changed && side === 'previous'
								? 'Removed'
								: changed && side === 'updated'
									? 'Added'
									: null;
						return (
							<li
								key={`${permission}-${index}`}
								className={cn(
									'inline-flex max-w-full items-center gap-1.5 rounded-md border px-2 py-1 text-xs font-medium',
									changed
										? side === 'previous'
											? 'border-red-200 bg-red-100 text-red-800'
											: 'border-green-200 bg-green-100 text-green-800'
										: 'border-border bg-muted text-foreground'
								)}
							>
								<code className="break-all font-mono">{permission}</code>
								{marker ? (
									<span
										className={cn(
											'rounded px-1 text-[10px] font-semibold uppercase tracking-wide',
											side === 'previous'
												? 'bg-red-200 text-red-900'
												: 'bg-green-200 text-green-900'
										)}
									>
										{marker}
									</span>
								) : null}
							</li>
						);
					})}
				</ul>
			)}
		</div>
	);
}

function PermissionChanges({
	oldValue,
	newValue,
}: {
	oldValue: unknown;
	newValue: unknown;
}) {
	const previousList = permissionsOf(oldValue);
	const updatedList = permissionsOf(newValue);
	const previous = previousList ?? [];
	const updated = updatedList ?? [];
	const previousSet = new Set(previous);
	const updatedSet = new Set(updated);
	const previousRaw =
		previousList === null
			? isPlainObject(oldValue)
				? 'permissions' in oldValue
					? oldValue.permissions
					: undefined
				: oldValue !== null && oldValue !== undefined
					? oldValue
					: undefined
			: undefined;
	const updatedRaw =
		updatedList === null
			? isPlainObject(newValue)
				? 'permissions' in newValue
					? newValue.permissions
					: undefined
				: newValue !== null && newValue !== undefined
					? newValue
					: undefined
			: undefined;
	return (
		<section className="space-y-2" aria-label="Module permissions">
			<h3 className="text-sm font-semibold text-foreground">
				Module Permissions
			</h3>
			<div className="grid gap-3 md:grid-cols-2">
				<PermissionPanel
					title="Previous"
					permissions={previous}
					rawPermissions={previousRaw}
					otherSide={updatedSet}
					side="previous"
					hasValue={oldValue !== null && oldValue !== undefined}
				/>
				<PermissionPanel
					title="Updated"
					permissions={updated}
					rawPermissions={updatedRaw}
					otherSide={previousSet}
					side="updated"
					hasValue={newValue !== null && newValue !== undefined}
				/>
			</div>
		</section>
	);
}

function FieldComparison({
	oldValue,
	newValue,
	title,
	excludeKeys = [],
}: {
	oldValue: unknown;
	newValue: unknown;
	title: string;
	excludeKeys?: string[];
}) {
	if (!isPlainObject(oldValue) || !isPlainObject(newValue)) return null;
	const excluded = new Set(excludeKeys);
	const keys = Array.from(
		new Set([...Object.keys(oldValue), ...Object.keys(newValue)])
	).filter((key) => !excluded.has(key));
	if (keys.length === 0) return null;
	const changedKeys = keys
		.filter((key) => !valuesEqual(oldValue[key], newValue[key]))
		.sort();
	return (
		<section className="space-y-2" aria-label={title}>
			<h3 className="text-sm font-semibold text-foreground">{title}</h3>
			{changedKeys.length === 0 ? (
				<p className="text-xs text-muted-foreground">No changes recorded.</p>
			) : (
				<dl className="space-y-2">
					{changedKeys.map((key) => (
						<div
							key={key}
							className="rounded-lg border border-border bg-background p-3"
						>
							<dt className="text-xs font-semibold text-foreground">
								{formatFieldLabel(key)}{' '}
								<code className="ml-1 font-mono text-[11px] font-normal text-muted-foreground">
									{key}
								</code>
							</dt>
							<dd className="mt-2 grid gap-2 sm:grid-cols-2">
								<div>
									<p className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
										Before
									</p>
									<div className="mt-1">
										<ValueView
											value={oldValue[key]}
											present={Object.prototype.hasOwnProperty.call(
												oldValue,
												key
											)}
										/>
									</div>
								</div>
								<div>
									<p className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
										After
									</p>
									<div className="mt-1">
										<ValueView
											value={newValue[key]}
											present={Object.prototype.hasOwnProperty.call(
												newValue,
												key
											)}
										/>
									</div>
								</div>
							</dd>
						</div>
					))}
				</dl>
			)}
		</section>
	);
}

function ValueComparison({
	oldValue,
	newValue,
}: {
	oldValue: unknown;
	newValue: unknown;
}) {
	const hasOld = oldValue !== null && oldValue !== undefined;
	const hasNew = newValue !== null && newValue !== undefined;
	if (!hasOld && !hasNew) {
		return (
			<p className="text-sm text-muted-foreground">
				No extra details recorded.
			</p>
		);
	}
	return (
		<div className={cn('grid gap-3', hasOld && hasNew && 'md:grid-cols-2')}>
			{hasOld ? (
				<div className="rounded-lg border border-border bg-background p-3">
					<p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
						Previous value
					</p>
					<div className="mt-2">
						<ValueView value={oldValue} />
					</div>
				</div>
			) : null}
			{hasNew ? (
				<div className="rounded-lg border border-border bg-background p-3">
					<p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
						New value
					</p>
					<div className="mt-2">
						<ValueView value={newValue} />
					</div>
				</div>
			) : null}
		</div>
	);
}

function ActivityDetails({ entry }: { entry: AuditLogEntry }) {
	const hasDetails = entry.new_value !== null && entry.new_value !== undefined;
	const description =
		typeof entry.description === 'string' && entry.description.trim()
			? entry.description
			: null;
	return (
		<div className="space-y-4">
			{hasDetails ? (
				<div>
					<h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
						Details
					</h3>
					<div className="mt-1">
						<ValueView value={entry.new_value} />
					</div>
				</div>
			) : null}
			{description ? (
				<div>
					<h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
						Description
					</h3>
					<p className="mt-1 whitespace-pre-wrap break-words text-sm text-foreground">
						{description}
					</p>
				</div>
			) : null}
			{!hasDetails && !description ? (
				<p className="text-sm text-muted-foreground">
					No extra details recorded.
				</p>
			) : null}
		</div>
	);
}

function ChangeDetails({ entry }: { entry: AuditLogEntry }) {
	const isActivity = entry.source === 'activity';
	const permissionChange =
		entry.action === 'update_permissions' &&
		((isPlainObject(entry.old_value) &&
			Array.isArray(entry.old_value.permissions)) ||
			(isPlainObject(entry.new_value) &&
				Array.isArray(entry.new_value.permissions)));
	const objectComparison =
		!isActivity &&
		!permissionChange &&
		isPlainObject(entry.old_value) &&
		isPlainObject(entry.new_value);
	const description =
		!isActivity &&
		typeof entry.description === 'string' &&
		entry.description.trim()
			? entry.description
			: null;
	return (
		<section aria-label="Change details" className="space-y-4 text-sm">
			<h2 className="text-sm font-semibold text-foreground">Change Details</h2>
			{isActivity ? (
				<ActivityDetails entry={entry} />
			) : permissionChange ? (
				<>
					<PermissionChanges
						oldValue={entry.old_value}
						newValue={entry.new_value}
					/>
					<FieldComparison
						oldValue={entry.old_value}
						newValue={entry.new_value}
						excludeKeys={['permissions']}
						title="Other changes"
					/>
				</>
			) : objectComparison ? (
				<FieldComparison
					oldValue={entry.old_value}
					newValue={entry.new_value}
					title="Changed fields"
				/>
			) : (
				<ValueComparison
					oldValue={entry.old_value}
					newValue={entry.new_value}
				/>
			)}
			{description ? (
				<div>
					<h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
						Description
					</h3>
					<p className="mt-1 whitespace-pre-wrap break-words text-sm text-foreground">
						{description}
					</p>
				</div>
			) : null}
			{entry.user_agent ? (
				<div className="text-xs text-muted-foreground">
					<span className="font-semibold text-foreground">User agent:</span>{' '}
					<span className="break-all">{entry.user_agent}</span>
				</div>
			) : null}
		</section>
	);
}

function EntryRow({
	entry,
	expanded,
	onToggle,
}: {
	entry: AuditLogEntry;
	expanded: boolean;
	onToggle: () => void;
}) {
	const person = entry.username || 'Unknown user';
	const detailsId = `audit-details-${entry.source}-${entry.id}`;
	const expandLabel = `${expanded ? 'Hide' : 'Show'} details for ${person}, ${auditActionLabel(entry.action)}`;
	return (
		<Fragment>
			<tr
				className={cn(
					'cursor-pointer align-top transition-colors hover:bg-muted/60',
					expanded && 'bg-muted/60'
				)}
				onClick={onToggle}
			>
				<td className="px-2 py-3 text-center align-middle">
					<button
						type="button"
						aria-expanded={expanded}
						aria-controls={expanded ? detailsId : undefined}
						aria-label={expandLabel}
						onClick={(event) => {
							event.stopPropagation();
							onToggle();
						}}
						className="inline-flex size-9 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
					>
						<ChevronDownIcon
							className={cn(
								'h-4 w-4 transition-transform motion-reduce:transition-none',
								expanded && 'rotate-180'
							)}
							aria-hidden="true"
						/>
					</button>
				</td>
				<td className="whitespace-nowrap px-4 py-3 text-sm text-foreground">
					{formatDateTime(entry.created_at)}
				</td>
				<td className="px-4 py-3 text-sm">
					<div className="font-medium text-foreground">{person}</div>
					<div className="text-xs text-muted-foreground">
						ID {entry.user_id}
					</div>
				</td>
				<td className="px-4 py-3 text-sm">
					<div className="flex flex-col items-start gap-1">
						<ActionBadge action={entry.action} />
						{entry.status ? <StatusBadge status={entry.status} /> : null}
					</div>
				</td>
				<td className="whitespace-nowrap px-4 py-3 text-sm">
					<span className="inline-flex rounded-full bg-secondary px-2 py-0.5 text-xs font-medium text-secondary-foreground">
						{AUDIT_SOURCE_LABELS[entry.source] ?? entry.source}
					</span>
				</td>
				<td className="px-4 py-3 text-sm text-foreground">
					{auditResourceLabel(entry.resource)}
				</td>
				<td className="whitespace-nowrap px-4 py-3 text-sm tabular-nums text-muted-foreground">
					{entry.resource_id ?? '—'}
				</td>
				<td className="whitespace-nowrap px-4 py-3 text-sm text-muted-foreground">
					{entry.ip_address || '—'}
				</td>
			</tr>
			{expanded ? (
				<tr id={detailsId}>
					<td
						colSpan={TABLE_COLUMN_COUNT}
						className="bg-muted/40 px-4 py-4 sm:px-6"
					>
						<ChangeDetails entry={entry} />
					</td>
				</tr>
			) : null}
		</Fragment>
	);
}

function Pagination({
	page,
	totalPages,
	total,
	limit,
	isFetching,
	onPage,
}: {
	page: number;
	totalPages: number;
	total: number;
	limit: number;
	isFetching: boolean;
	onPage: (page: number) => void;
}) {
	const safeTotalPages = Math.max(1, totalPages);
	const start = total === 0 ? 0 : (page - 1) * limit + 1;
	const end = Math.min(total, page * limit);
	const range = total === 0 ? '0' : `${start}–${end}`;
	return (
		<div className="flex flex-col gap-3 border-t border-border px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
			<p role="status" className="text-xs text-muted-foreground">
				Showing {range} of {total}
				{safeTotalPages > 1 ? ` · Page ${page} of ${safeTotalPages}` : ''}
			</p>
			<div className="flex items-center gap-2">
				<Button
					variant="outline"
					size="sm"
					onClick={() => onPage(page - 1)}
					disabled={isFetching || page <= 1}
				>
					Previous
				</Button>
				<Button
					variant="outline"
					size="sm"
					onClick={() => onPage(page + 1)}
					disabled={isFetching || page >= safeTotalPages}
				>
					Next
				</Button>
			</div>
		</div>
	);
}

function AuditLogsAccess({ children }: { children: ReactNode }) {
	const { loading, user, can } = useSessionRBAC();
	const allowed =
		!loading &&
		(Boolean(user?.is_super_admin) ||
			can('users', 'read') ||
			can('admin_audit_logs', 'read'));
	if (allowed) return children;
	return (
		<AccessGuard resource="users" permission="read" fallback={undefined}>
			{children}
		</AccessGuard>
	);
}

function AuditLogsContent() {
	const router = useRouter();
	const pathname = usePathname() || DEFAULT_PATHNAME;
	const searchParams = useSearchParams();
	const searchParamsString = searchParams.toString();
	const [auditQuery, setAuditQuery] = useState<AuditQuery>(() =>
		parseQuery(new URLSearchParams(searchParamsString))
	);
	const [showFilters, setShowFilters] = useState<boolean>(() =>
		hasActiveFilters(auditQuery)
	);
	const [searchInput, setSearchInput] = useState(auditQuery.search);
	const [expandedKey, setExpandedKey] = useState<string | null>(null);
	const queryRef = useRef(auditQuery);

	const filtersId = useId();
	const searchId = useId();
	const categoryId = useId();
	const actionId = useId();
	const resourceId = useId();
	const fromId = useId();
	const toId = useId();

	const applyQuery = useCallback(
		(next: AuditQuery) => {
			queryRef.current = next;
			setAuditQuery(next);
			const queryString = serializeQuery(next);
			router.replace(queryString ? `${pathname}?${queryString}` : pathname, {
				scroll: false,
			});
		},
		[pathname, router]
	);

	const patchQuery = useCallback(
		(patch: Partial<AuditQuery>, options: { resetPage?: boolean } = {}) => {
			const previous = queryRef.current;
			const next: AuditQuery = {
				...previous,
				...patch,
				page: options.resetPage === false ? (patch.page ?? previous.page) : 1,
			};
			if (next.page < 1) next.page = 1;
			setExpandedKey(null);
			applyQuery(next);
		},
		[applyQuery]
	);

	useEffect(() => {
		const onPopState = () => {
			const incoming = parseQuery(new URLSearchParams(window.location.search));
			if (queriesEqual(incoming, queryRef.current)) return;
			queryRef.current = incoming;
			setAuditQuery(incoming);
			setSearchInput(incoming.search);
			setExpandedKey(null);
		};
		window.addEventListener('popstate', onPopState);
		return () => window.removeEventListener('popstate', onPopState);
	}, []);

	useEffect(() => {
		const trimmed = searchInput.trim();
		if (trimmed === auditQuery.search) return;
		const timer = window.setTimeout(() => {
			patchQuery({ search: trimmed });
		}, SEARCH_DEBOUNCE_MS);
		return () => window.clearTimeout(timer);
	}, [searchInput, auditQuery.search, patchQuery]);

	const logsQuery = useQuery({
		queryKey: [
			'audit-logs',
			auditQuery.page,
			auditQuery.source,
			auditQuery.action,
			auditQuery.resource,
			auditQuery.start_date,
			auditQuery.end_date,
			auditQuery.search,
		],
		queryFn: () =>
			apiGet<AuditLogResponse>('/api/audit-logs', {
				page: auditQuery.page,
				limit: PAGE_SIZE,
				source: auditQuery.source,
				action: auditQuery.action,
				resource: auditQuery.resource,
				start_date: auditQuery.start_date,
				end_date: auditQuery.end_date,
				search: auditQuery.search,
			}),
		placeholderData: keepPreviousData,
	});

	const clearFilters = () => {
		setSearchInput('');
		patchQuery({
			source: '',
			action: '',
			resource: '',
			start_date: '',
			end_date: '',
			search: '',
		});
	};

	const response = logsQuery.data;
	const sources = response?.sources ?? [];
	const resources = response?.resources ?? [];
	const showCategory = sources.length > 1;
	const resourceOptions =
		auditQuery.resource && !resources.includes(auditQuery.resource)
			? [...resources, auditQuery.resource]
			: resources;
	const activeFilters = hasActiveFilters(auditQuery);
	const errorMessage =
		logsQuery.error instanceof Error && logsQuery.error.message
			? logsQuery.error.message
			: 'Could not load audit logs.';

	return (
		<div className="min-h-screen bg-background">
			<Navbar />
			<div className="mx-auto w-full max-w-[1600px] px-4 pb-8 pt-6 sm:px-6 lg:px-8">
				<header className="mb-4 flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
					<div>
						<nav
							aria-label="Breadcrumb"
							className="mb-1 text-xs text-muted-foreground"
						>
							<ol className="flex items-center gap-2">
								<li>Admin</li>
								<li aria-hidden="true">/</li>
								<li className="text-foreground" aria-current="page">
									Audit Logs
								</li>
							</ol>
						</nav>
						<h1 className="text-2xl font-bold text-foreground sm:text-3xl">
							Audit Logs
						</h1>
						<p className="mt-0.5 text-sm text-muted-foreground">
							Who changed what, and when.
						</p>
					</div>
					<div className="flex flex-wrap items-center gap-2">
						<span
							role="status"
							aria-live="polite"
							className="text-xs text-muted-foreground"
						>
							{logsQuery.isFetching && !logsQuery.isLoading ? 'Updating…' : ''}
						</span>
						<Button
							variant="outline"
							aria-expanded={showFilters}
							aria-controls={filtersId}
							onClick={() => setShowFilters((value) => !value)}
						>
							<FunnelIcon className="h-4 w-4" aria-hidden="true" />
							Filters
						</Button>
						<Button
							variant="outline"
							onClick={() => logsQuery.refetch()}
							disabled={logsQuery.isFetching}
						>
							<ArrowPathIcon
								className={cn(
									'h-4 w-4',
									logsQuery.isFetching &&
										'animate-spin motion-reduce:animate-none'
								)}
								aria-hidden="true"
							/>
							Refresh
						</Button>
					</div>
				</header>

				{showFilters ? (
					<section
						id={filtersId}
						aria-label="Audit filters"
						className="mb-4 rounded-xl border border-border bg-card p-4"
					>
						<div className="flex flex-wrap items-end gap-3">
							<FieldGroup
								label="Search by person"
								htmlFor={searchId}
								className="w-full sm:w-64"
							>
								<div className="relative">
									<MagnifyingGlassIcon
										className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground"
										aria-hidden="true"
									/>
									<Input
										id={searchId}
										name="search"
										type="search"
										placeholder="Search..."
										autoComplete="off"
										className="pl-9"
										value={searchInput}
										onChange={(event) => setSearchInput(event.target.value)}
									/>
								</div>
							</FieldGroup>

							{showCategory ? (
								<FieldGroup
									label="Category"
									htmlFor={categoryId}
									className="w-full sm:w-44"
								>
									<Select
										id={categoryId}
										name="source"
										value={auditQuery.source}
										onChange={(event) =>
											patchQuery({ source: event.target.value })
										}
									>
										<option value="">All Categories</option>
										{sources.map((source) => (
											<option key={source} value={source}>
												{AUDIT_SOURCE_LABELS[source] ?? source}
											</option>
										))}
									</Select>
								</FieldGroup>
							) : null}

							<FieldGroup
								label="Action"
								htmlFor={actionId}
								className="w-full sm:w-48"
							>
								<Select
									id={actionId}
									name="action"
									value={auditQuery.action}
									onChange={(event) =>
										patchQuery({ action: event.target.value })
									}
								>
									<option value="">All Actions</option>
									{Object.entries(AUDIT_ACTION_LABELS).map(([value, label]) => (
										<option key={value} value={value}>
											{label}
										</option>
									))}
									{auditQuery.action &&
									!(auditQuery.action in AUDIT_ACTION_LABELS) ? (
										<option value={auditQuery.action}>
											{auditActionLabel(auditQuery.action)}
										</option>
									) : null}
								</Select>
							</FieldGroup>

							<FieldGroup
								label="Resource"
								htmlFor={resourceId}
								className="w-full sm:w-52"
							>
								<Select
									id={resourceId}
									name="resource"
									value={auditQuery.resource}
									onChange={(event) =>
										patchQuery({ resource: event.target.value })
									}
								>
									<option value="">All Resources</option>
									{resourceOptions.map((resource) => (
										<option key={resource} value={resource}>
											{auditResourceLabel(resource)}
										</option>
									))}
								</Select>
							</FieldGroup>

							<FieldGroup
								label="From"
								htmlFor={fromId}
								className="w-full sm:w-40"
							>
								<Input
									id={fromId}
									name="start_date"
									type="date"
									value={auditQuery.start_date}
									onChange={(event) =>
										patchQuery({ start_date: event.target.value })
									}
								/>
							</FieldGroup>

							<FieldGroup label="To" htmlFor={toId} className="w-full sm:w-40">
								<Input
									id={toId}
									name="end_date"
									type="date"
									value={auditQuery.end_date}
									onChange={(event) =>
										patchQuery({ end_date: event.target.value })
									}
								/>
							</FieldGroup>

							<Button
								variant="outline"
								onClick={clearFilters}
								className="sm:ml-auto"
							>
								Clear
							</Button>
						</div>
					</section>
				) : null}

				<div className="overflow-hidden rounded-xl border border-border bg-card">
					{logsQuery.isLoading ? (
						<p
							role="status"
							className="px-4 py-12 text-center text-sm text-muted-foreground"
						>
							Loading audit logs…
						</p>
					) : logsQuery.isError ? (
						<div className="flex flex-col items-center gap-3 px-4 py-12 text-center">
							<p role="alert" className="text-sm font-medium text-destructive">
								{errorMessage}
							</p>
							<Button
								variant="outline"
								size="sm"
								loading={logsQuery.isFetching}
								onClick={() => logsQuery.refetch()}
							>
								Retry
							</Button>
						</div>
					) : response ? (
						<>
							{response.data.length === 0 ? (
								<div className="flex flex-col items-center gap-2 px-4 py-12 text-center">
									<DocumentTextIcon
										className="h-8 w-8 text-muted-foreground"
										aria-hidden="true"
									/>
									{activeFilters ? (
										<>
											<p className="text-sm text-muted-foreground">
												No audit logs match these filters.
											</p>
											<Button
												variant="outline"
												size="sm"
												onClick={clearFilters}
											>
												Clear filters
											</Button>
										</>
									) : (
										<p className="text-sm text-muted-foreground">
											No audit logs yet.
										</p>
									)}
								</div>
							) : (
								<div className="overflow-x-auto">
									<table className="w-full min-w-[980px] border-collapse text-left text-sm">
										<caption className="sr-only">Audit log entries</caption>
										<thead className="border-b border-border bg-muted/50">
											<tr>
												<th scope="col" className="w-12 px-2 py-3">
													<span className="sr-only">Details</span>
												</th>
												<th
													scope="col"
													className="whitespace-nowrap px-4 py-3 text-xs font-semibold uppercase tracking-wide text-muted-foreground"
												>
													Time
												</th>
												<th
													scope="col"
													className="whitespace-nowrap px-4 py-3 text-xs font-semibold uppercase tracking-wide text-muted-foreground"
												>
													Person
												</th>
												<th
													scope="col"
													className="whitespace-nowrap px-4 py-3 text-xs font-semibold uppercase tracking-wide text-muted-foreground"
												>
													Action
												</th>
												<th
													scope="col"
													className="whitespace-nowrap px-4 py-3 text-xs font-semibold uppercase tracking-wide text-muted-foreground"
												>
													Category
												</th>
												<th
													scope="col"
													className="whitespace-nowrap px-4 py-3 text-xs font-semibold uppercase tracking-wide text-muted-foreground"
												>
													Resource
												</th>
												<th
													scope="col"
													className="whitespace-nowrap px-4 py-3 text-xs font-semibold uppercase tracking-wide text-muted-foreground"
												>
													Resource ID
												</th>
												<th
													scope="col"
													className="whitespace-nowrap px-4 py-3 text-xs font-semibold uppercase tracking-wide text-muted-foreground"
												>
													IP address
												</th>
											</tr>
										</thead>
										<tbody className="divide-y divide-border">
											{response.data.map((entry) => (
												<EntryRow
													key={entry.key}
													entry={entry}
													expanded={expandedKey === entry.key}
													onToggle={() =>
														setExpandedKey((current) =>
															current === entry.key ? null : entry.key
														)
													}
												/>
											))}
										</tbody>
									</table>
								</div>
							)}
							<Pagination
								page={response.pagination.page}
								totalPages={response.pagination.totalPages}
								total={response.pagination.total}
								limit={response.pagination.limit}
								isFetching={logsQuery.isFetching}
								onPage={(page) => patchQuery({ page }, { resetPage: false })}
							/>
						</>
					) : null}
				</div>
			</div>
		</div>
	);
}

function PageFallback() {
	return (
		<div className="min-h-screen bg-background">
			<Navbar />
			<div className="mx-auto w-full max-w-[1600px] px-4 pb-8 pt-6 sm:px-6 lg:px-8">
				<h1 className="text-2xl font-bold text-foreground sm:text-3xl">
					Audit Logs
				</h1>
				<p role="status" className="mt-2 text-sm text-muted-foreground">
					Loading audit logs…
				</p>
			</div>
		</div>
	);
}

export default function AuditLogsPage() {
	return (
		<AuditLogsAccess>
			<Suspense fallback={<PageFallback />}>
				<AuditLogsContent />
			</Suspense>
		</AuditLogsAccess>
	);
}
