'use client';

import { useState, useEffect, useLayoutEffect, useRef, useId } from 'react';
import {
	useInfiniteQuery,
	useMutation,
	useQuery,
	useQueryClient,
} from '@tanstack/react-query';
import { toast } from 'react-hot-toast';
import { apiDelete, apiGet, apiPost, apiPut } from '@/lib/api-client';
import { cn } from '@/lib/cn';
import {
	istDate,
	parseIstLocal,
	shiftIstDate,
	WORK_PERIOD_ACTIVITY_STATUSES,
} from '@/lib/work-periods';
import { isWeeklyOff } from '@/utils/weekly-off';
import { formatDate, formatNumber } from '@/lib/format';
import {
	formatWorkPeriodClock,
	WorkPeriodTimePicker,
} from '@/components/WorkPeriodTimePicker';
import {
	Tooltip,
	TooltipContent,
	TooltipTrigger,
} from '@/components/ui/tooltip';
import Link from 'next/link';
import {
	ClipboardDocumentListIcon,
	DocumentIcon,
	PlusIcon,
	CheckIcon,
	XMarkIcon,
	MagnifyingGlassIcon,
	ArrowsUpDownIcon,
	PencilSquareIcon,
	TrashIcon,
	ExclamationCircleIcon,
	LockClosedIcon,
} from '@heroicons/react/24/outline';

const currentIstDate = () => istDate(Date.now());

const STATUS_BADGE_CLASSES = {
	Completed: 'bg-green-100 text-green-700 border-green-200',
	Ongoing: 'bg-blue-100 text-blue-700 border-blue-200',
	'In Progress': 'bg-blue-100 text-blue-700 border-blue-200',
	Hold: 'bg-yellow-100 text-yellow-700 border-yellow-200',
	'On Hold': 'bg-yellow-100 text-yellow-700 border-yellow-200',
	Cancelled: 'bg-red-100 text-red-700 border-red-200',
	'Not Started': 'bg-gray-100 text-gray-600 border-gray-200',
};

function StatusBadge({ status }) {
	const label = status || 'Not Started';
	const color =
		STATUS_BADGE_CLASSES[label] || 'bg-gray-100 text-gray-600 border-gray-200';
	return (
		<span
			className={`inline-block max-w-full rounded-full border px-1 py-0.5 text-center text-[0.6875rem] font-semibold leading-tight wrap-break-word ${color}`}
		>
			{label}
		</span>
	);
}

/**
 * Project navigation vocabulary — one link pattern for every Project name on
 * the dashboard (tickets #333 and #341).
 *
 * The link deep-links to the project's documents tab, the icon is decorative
 * (`aria-hidden`), and the accessible name is carried by the link itself
 * together with the tooltip text, so the Project name stays one
 * keyboard-reachable control instead of two.
 */
const PROJECT_DOCUMENTS_LABEL = 'Open documents for';

/**
 * Tooltip and accessible name for a Project name link.
 *
 * The project a link names is read by `projectLinkName` — one fallback order,
 * the project name, then its code, then its id — and both render sites pass
 * the same project shape, so one project carries one accessible name wherever
 * the dashboard links to it (#341; the label itself is read by the helper
 * ticket #334 added, which both surfaces' names flow through).
 */
function projectDocumentsName(project) {
	const label = projectLinkName(project) || '';
	return `${PROJECT_DOCUMENTS_LABEL} ${label}`;
}

/** Project page URL that opens the documents tab (read by the page itself). */
function projectDocumentsHref(projectId) {
	return `/projects/${projectId}?tab=upload_documents`;
}

/** Per-project document count from the activity-assignments payload. */
function projectDocumentCount(documentCounts, projectId) {
	const count = documentCounts?.[String(projectId)];
	return typeof count === 'number' && count > 0 ? count : 0;
}

/**
 * Decorative document marker rendered inside a Project name link. Returns
 * nothing when the project has no documents, so the icon never appears on an
 * empty project.
 */
function DocumentCountMarker({ count, className = 'h-3.5 w-3.5' }) {
	if (count <= 0) return null;
	return (
		<DocumentIcon
			className={`${className} shrink-0 text-[#64126D]`}
			aria-hidden="true"
		/>
	);
}

/**
 * How a project navigation link names the project it opens, in one pattern at
 * every place the dashboard renders that link (ticket #334): the Project's
 * name, else its code, else its id. The action wording stays with
 * `projectDocumentsName`, so a screen-reader link list hears one destination
 * per project instead of two differently worded links that open it.
 */
function projectLinkName(project) {
	return (
		project?.projectName ||
		project?.project_name ||
		project?.projectCode ||
		project?.project_code ||
		project?.projectId ||
		project?.project_id
	);
}

/** Compact incumbent textarea: one row initially, growing with its content. */
function AutoGrowTextarea({ value, className = '', ...props }) {
	const ref = useRef(null);

	useLayoutEffect(() => {
		const element = ref.current;
		if (!element) return;
		element.style.height = 'auto';
		element.style.height = `${element.scrollHeight + 2}px`;
	}, [value]);

	return (
		<textarea
			ref={ref}
			rows={1}
			value={value}
			{...props}
			className={`w-full resize-none overflow-y-auto rounded border leading-5 transition-[border-color,box-shadow] duration-150 focus:outline-none ${className}`}
		/>
	);
}

/**
 * Whether an element's rendered text is cut off by its own box.
 *
 * Measure both axes: project codes stay on one line and activity labels
 * wrap to two. Remeasure when the cell or its font changes.
 */
function useIsTruncated(ref, value) {
	const [truncated, setTruncated] = useState(false);

	useLayoutEffect(() => {
		const element = ref.current;
		if (!element) return;

		const measure = () =>
			setTruncated(
				element.scrollWidth - element.clientWidth > 1 ||
					element.scrollHeight - element.clientHeight > 1
			);
		measure();

		let active = true;
		document.fonts?.ready.then(
			() => {
				if (active) measure();
			},
			() => {}
		);

		if (typeof ResizeObserver === 'undefined') {
			return () => {
				active = false;
			};
		}
		const observer = new ResizeObserver(measure);
		observer.observe(element);
		return () => {
			active = false;
			observer.disconnect();
		};
	}, [ref, value]);

	return truncated;
}

/**
 * The full value of a truncated cell, rendered while the cell holds focus.
 *
 * The value is real text in the page — never only a `title` — shown as a note
 * under the clipped line, and it doubles as the focused element's accessible
 * description, so a screen reader gets it too. The ellipsis and the pointer
 * tooltip stay exactly where they were.
 */
function FullCellValue({ id, value, shown }) {
	return (
		<span
			id={id}
			data-testid="truncated-cell-value"
			hidden={!shown}
			className="mt-0.5 block w-full rounded border border-purple-200 bg-purple-50/70 px-1 py-0.5 text-left text-xs font-normal leading-snug wrap-break-word text-[#4A1254] shadow-sm"
		>
			{value}
		</span>
	);
}

/**
 * One plain activity-table value — Discipline, Activity, Sub Activity.
 *
 * Only a value the rendered box actually cuts off becomes focusable and carries
 * its full text, so a row whose values fit renders exactly as it did before:
 * the same text, the same tooltip, no tab stop, no extra element.
 */
function ActivityTextValue({ value, className = '' }) {
	const ref = useRef(null);
	const truncated = useIsTruncated(ref, value);
	const [focused, setFocused] = useState(false);

	return (
		<span
			className="block"
			onFocus={() => setFocused(true)}
			onBlur={() => setFocused(false)}
		>
			<span
				ref={ref}
				data-truncated={truncated ? 'true' : undefined}
				tabIndex={truncated ? 0 : undefined}
				title={value}
				className={`line-clamp-2 text-xs leading-snug wrap-break-word ${className}`}
			>
				{value}
			</span>
			{truncated && <FullCellValue value={value} shown={focused} />}
		</span>
	);
}

/**
 * The Project Number cell: the documents link, its decorative document marker
 * and the full code for a keyboard user.
 *
 * The link stays the cell's only control — the marker is decorative — and the
 * revealed code is the link's description, so tabbing onto the link exposes the
 * whole code instead of the ellipsised one. `documentsName` is the one project
 * navigation vocabulary the row and the assigned-projects list already share.
 */
function ProjectNumberValue({ projectId, documentsName, code, documentCount }) {
	const ref = useRef(null);
	const codeText = code || '–';
	const truncated = useIsTruncated(ref, codeText);
	const [focused, setFocused] = useState(false);
	const fullValueId = useId();

	return (
		<span
			className="block"
			onFocus={() => setFocused(true)}
			onBlur={() => setFocused(false)}
		>
			<Link
				href={projectDocumentsHref(projectId)}
				aria-label={documentsName}
				title={documentsName}
				aria-describedby={truncated ? fullValueId : undefined}
				className="inline-flex max-w-full items-center gap-0.5 font-mono text-xs text-[#4A1254] leading-tight underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-purple-500"
			>
				<span
					ref={ref}
					data-truncated={truncated ? 'true' : undefined}
					className="block min-w-0 truncate"
				>
					{codeText}
				</span>
				<DocumentCountMarker count={documentCount} className="size-3" />
			</Link>
			{truncated && (
				<FullCellValue id={fullValueId} value={codeText} shown={focused} />
			)}
		</span>
	);
}

const WORK_PERIOD_COLUMNS = [
	{
		label: 'Project Number',
		sortKey: 'project_code',
		help: 'Select the project number to open its documents.',
	},
	{
		label: 'Discipline',
		sortKey: 'discipline',
		help: 'The specialty responsible for the activity.',
	},
	{
		label: 'Activity',
		sortKey: 'activity_name',
		help: 'The type of work you did on the project.',
	},
	{
		label: 'Sub Activity',
		sortKey: 'sub_activity_name',
		help: 'Choose a more specific task when the activity has sub-activities.',
	},
	{
		label: 'Activity Description',
		alignLeft: true,
		help: 'Describe the work you did. This is required to save a Work Period.',
	},
	{
		label: 'Default MH',
		sortKey: 'default_manhours',
		help: 'Preset hours for the activity, not hours you worked.',
	},
	{
		label: 'Manhours',
		sortKey: 'planned_hours',
		help: 'Hours worked, calculated from the start and end times for new entries.',
	},
	{
		label: 'Quantity',
		sortKey: 'qty_completed',
		help: 'Optional: how much work you completed.',
	},
	{
		label: 'Start Period',
		help: 'When you started work, in Indian Standard Time (IST).',
	},
	{
		label: 'End Period',
		help: 'When you finished work, in IST. Save only after the work ends.',
	},
	{
		label: 'Date Completed',
		sortKey: 'due_date',
		help: 'The date the quantity counts toward, in IST. It can differ from the days worked.',
	},
	{
		label: 'Status',
		sortKey: 'status',
		help: 'The status reported for this project activity.',
	},
	{
		label: 'Actions',
		help: 'Edit or delete eligible entries. A grey Edit or lock explains why a row cannot be changed.',
	},
];

function WorkPeriodColumnHeader({ column, sort, onSort }) {
	const { label, help, sortKey, alignLeft } = column;
	const isActive = Boolean(sortKey && sort.key === sortKey);
	return (
		<th
			scope="col"
			className={`relative font-bold text-[#64126D] text-xs leading-tight ${sortKey ? 'px-0 text-center' : alignLeft ? 'px-2 text-left' : 'px-2 text-center'}`}
			aria-sort={
				isActive ? (sort.dir === 'asc' ? 'ascending' : 'descending') : undefined
			}
		>
			<Tooltip>
				{sortKey ? (
					<TooltipTrigger
						type="button"
						delay={300}
						onClick={() => onSort(sortKey)}
						className="flex min-h-6 w-full items-center justify-center gap-0.5 rounded px-1 hover:underline focus-visible:outline-2 focus-visible:outline-inset focus-visible:outline-purple-500"
					>
						<span className="min-w-0 max-w-full text-balance">{label}</span>
						<ArrowsUpDownIcon
							aria-hidden="true"
							className={`absolute bottom-1 left-1/2 size-2.5 shrink-0 -translate-x-1/2 @min-[76rem]:static @min-[76rem]:translate-x-0 ${isActive ? 'opacity-100' : 'opacity-50'}`}
						/>
					</TooltipTrigger>
				) : (
					<TooltipTrigger
						render={<span />}
						tabIndex={0}
						delay={300}
						className="block rounded focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-purple-500"
					>
						{label}
					</TooltipTrigger>
				)}
				<TooltipContent>{help}</TooltipContent>
			</Tooltip>
		</th>
	);
}

const EMPTY_LEGACY_DATA = {
	assignments: [],
	emptyProjects: [],
	accessibleProjects: [],
	documentCounts: {},
};

const EMPTY_ADD_FORM = {
	projectId: '',
	disciplineId: '',
	activityId: '',
	subActivityId: '',
	quantity: '',
	dateCompleted: '',
	startOffset: 0,
	endOffset: 0,
	remarks: '',
	activityStatus: '',
};

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Whole-day distance from a Work Period's quantity date to one endpoint date.
 * A stored period can start the day before its `dateCompleted` (overnight
 * work) or have both endpoints credited on a later quantity date, so editing
 * keeps the endpoint dates the server recorded, relative to the chosen date.
 */
function istDayOffset(date, dateCompleted) {
	const target = parseIstLocal(`${date}T00:00`);
	const base = parseIstLocal(`${dateCompleted}T00:00`);
	if (target === null || base === null) return 0;
	return Math.round((target - base) / DAY_MS);
}

const DEFAULT_ACTIVITY_SORT = { key: 'due_date', dir: 'desc' };

const IST_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

const DAY_OFF_ROW_COLORS = {
	Saturday: 'bg-violet-100 text-violet-950',
	Sunday: 'bg-sky-100 text-sky-950',
	holiday: 'bg-amber-100 text-amber-950',
};

/** The weekday word a weekly-off marker shows instead of a holiday name. */
function weeklyOffLabel(date) {
	return new Date(`${date}T00:00:00Z`).getUTCDay() === 0
		? 'Sunday'
		: 'Saturday';
}

/**
 * Every IST date a loaded row covers, so a marker never repeats a day that
 * already has recorded work. A canonical period covers each date its
 * half-open `[start, end)` interval intersects, including overnight slices;
 * an end at exactly 00:00 does not cover the day it ends on. Legacy rows
 * carry only their Work Date.
 */
function touchedWorkDates(rows) {
	const touched = new Set();
	for (const row of rows) {
		if (row.kind === 'legacy') {
			if (IST_DATE_PATTERN.test(row.dateCompleted || '')) {
				touched.add(row.dateCompleted);
			}
			continue;
		}
		const start = row.start || '';
		const end = row.end || '';
		const startDate = start.slice(0, 10);
		const endDate = end.slice(0, 10);
		if (!IST_DATE_PATTERN.test(startDate) || !IST_DATE_PATTERN.test(endDate)) {
			continue;
		}
		const lastDate =
			end > `${endDate}T00:00` ? endDate : shiftIstDate(endDate, -1);
		for (let date = startDate; date <= lastDate; date = shiftIstDate(date, 1)) {
			touched.add(date);
		}
	}
	return touched;
}

/**
 * Markers fill gaps between loaded rows, or use the selected range when empty.
 * Never future-dated or on a date covered by a loaded row.
 */
function buildActivityMarkers({
	rows,
	holidayByDate,
	fromDate,
	toDate,
	today,
}) {
	if (!IST_DATE_PATTERN.test(today || '')) return [];
	const upper = toDate && toDate < today ? toDate : today;
	const loadedDates = rows
		.map((row) => row.dateCompleted || '')
		.filter((date) => IST_DATE_PATTERN.test(date));
	let lower;
	let markerUpper = upper;
	if (loadedDates.length > 0) {
		const oldestLoaded = loadedDates.reduce((oldest, date) =>
			date < oldest ? date : oldest
		);
		const newestLoaded = loadedDates.reduce((newest, date) =>
			date > newest ? date : newest
		);
		lower = fromDate && fromDate > oldestLoaded ? fromDate : oldestLoaded;
		markerUpper = toDate && toDate < newestLoaded ? toDate : newestLoaded;
	} else {
		lower = fromDate || `${today.slice(0, 7)}-01`;
	}
	if (markerUpper > upper) markerUpper = upper;
	if (!IST_DATE_PATTERN.test(lower) || lower > markerUpper) return [];
	const touched = touchedWorkDates(rows);
	const markers = [];
	for (let date = lower; date <= markerUpper; date = shiftIstDate(date, 1)) {
		if (touched.has(date)) continue;
		const weeklyOff = isWeeklyOff(date);
		const label = weeklyOff ? weeklyOffLabel(date) : holidayByDate.get(date);
		if (!label) continue;
		markers.push({
			kind: 'marker',
			key: `marker-${date}`,
			date,
			label,
			markerType: weeklyOff ? label : 'holiday',
		});
	}
	return markers;
}

/**
 * Merge markers into rows by their Date Completed in the active direction,
 * inserting markers only, so server row order and pagination stay untouched.
 */
function mergeHistoryEntries(rows, markers, direction) {
	if (markers.length === 0) return rows;
	const descending = direction !== 'asc';
	const entries = [];
	let index = descending ? markers.length - 1 : 0;
	const hasMarker = () => (descending ? index >= 0 : index < markers.length);
	const nextMarker = () => (descending ? markers[index--] : markers[index++]);
	for (const row of rows) {
		const rowDate = row.dateCompleted || '';
		while (hasMarker()) {
			const markerDate = markers[index].date;
			if (descending ? markerDate <= rowDate : markerDate >= rowDate) break;
			entries.push(nextMarker());
		}
		entries.push(row);
	}
	while (hasMarker()) entries.push(nextMarker());
	return entries;
}

function numberValue(value) {
	const number = Number(value);
	return Number.isFinite(number) ? number : 0;
}

function formatQuantity(value) {
	return formatNumber(value).replace(/(\.\d*?[1-9])0+$|\.0+$/, '$1');
}

/**
 * A stored hours or quantity value as the plain numeric string a number input
 * accepts: no locale grouping, and no binary float noise from the legacy
 * milliseconds round-trip.
 */
function inputNumberValue(value) {
	return String(Number(numberValue(value).toFixed(6)));
}

function formatDateLabel(value) {
	if (!value) return '–';
	return formatDate(`${value.slice(0, 10)}T00:00:00+05:30`, {
		timeZone: 'Asia/Kolkata',
	});
}

/**
 * Zero-padded day-first preview (DD/MM/YYYY) for a stored ISO calendar date.
 * Reads the string directly so browser locale and timezone cannot reorder or
 * shift the IST Work Date.
 */
function formatWorkDatePreview(value) {
	if (typeof value !== 'string' || !IST_DATE_PATTERN.test(value)) return '';
	const [year, month, day] = value.split('-');
	return `${day}/${month}/${year}`;
}

function periodClock(endpoint) {
	return endpoint?.slice(11, 16) ?? '';
}

function monthDateRange(month) {
	const match = /^(\d{4})-(\d{2})$/.exec(month || '');
	if (!match) return null;
	const year = Number(match[1]);
	const monthIndex = Number(match[2]) - 1;
	if (monthIndex < 0 || monthIndex > 11) return null;
	const leapYear = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
	const daysInMonth = [
		31,
		leapYear ? 29 : 28,
		31,
		30,
		31,
		30,
		31,
		31,
		30,
		31,
		30,
		31,
	][monthIndex];
	return {
		from: `${match[1]}-${match[2]}-01`,
		to: `${match[1]}-${match[2]}-${String(daysInMonth).padStart(2, '0')}`,
	};
}

function endpointDateFor(dateCompleted, offset) {
	if (!dateCompleted) return '';
	try {
		return shiftIstDate(dateCompleted, offset || 0);
	} catch {
		return '';
	}
}

function selfServiceEndpoints(fields) {
	return {
		start: `${shiftIstDate(fields.dateCompleted, fields.startOffset || 0)}T${fields.start}`,
		end: `${shiftIstDate(fields.dateCompleted, fields.endOffset || 0)}T${fields.end}`,
	};
}

function periodDateHint(endpoint, dateCompleted) {
	const date = endpoint?.slice(0, 10);
	if (!date || date === dateCompleted) return '';
	if (
		dateCompleted &&
		date < dateCompleted &&
		shiftIstDate(date, 1) === dateCompleted
	)
		return 'Previous day';
	return formatDateLabel(date);
}

function PeriodTime({ endpoint, dateCompleted, showDate = true }) {
	if (!endpoint) return null;
	const hint = showDate ? periodDateHint(endpoint, dateCompleted) : '';
	return (
		<>
			<time className="tabular-nums" dateTime={`${endpoint}+05:30`}>
				{formatWorkPeriodClock(periodClock(endpoint))}
			</time>
			{hint && (
				<span className="block text-xs leading-snug text-muted-foreground">
					{hint}
				</span>
			)}
		</>
	);
}

/**
 * Native Work Date input with an aria-hidden DD/MM/YYYY preview. The browser
 * keeps ownership of keyboard segment editing, the calendar picker, `max`,
 * disabled state, and validation; the preview reads the stored ISO calendar
 * date directly with no Date parsing or timezone conversion.
 */
function WorkDateField({ id, value, max, disabled, onChange, className = '' }) {
	const preview = formatWorkDatePreview(value);
	const [showNative, setShowNative] = useState(false);
	const pointerInteractionRef = useRef(false);

	const handleChange = (event) => {
		onChange(event);
		if (pointerInteractionRef.current) event.currentTarget.blur();
	};
	const handlePointerDown = () => {
		pointerInteractionRef.current = true;
	};
	const handleKeyDown = () => {
		pointerInteractionRef.current = false;
	};
	const handleFocus = () => {
		setShowNative(true);
	};
	const handleBlur = () => {
		pointerInteractionRef.current = false;
		setShowNative(false);
	};

	const showPreview = Boolean(preview) && !showNative;

	return (
		<>
			<label htmlFor={id} className="sr-only">
				Work Date (IST)
			</label>
			<span className="relative block w-full">
				<input
					id={id}
					name="dateCompleted"
					type="date"
					required
					max={max}
					value={value}
					disabled={disabled}
					onChange={handleChange}
					onPointerDown={handlePointerDown}
					onFocus={handleFocus}
					onBlur={handleBlur}
					onKeyDown={handleKeyDown}
					className={`block ${className}${showPreview ? ' [&::-webkit-datetime-edit]:text-transparent [&::-webkit-date-and-time-value]:text-transparent' : ''}`}
				/>
				{preview && (
					<span
						aria-hidden="true"
						hidden={showNative}
						className={`pointer-events-none absolute inset-y-px left-px right-5 items-center justify-center rounded-l-[3px] bg-background text-[0.6875rem] leading-none whitespace-nowrap tabular-nums text-foreground ${disabled ? 'opacity-50' : ''} ${showNative ? 'hidden' : 'flex'}`}
					>
						{preview}
					</span>
				)}
			</span>
		</>
	);
}

function errorMessage(error, fallback) {
	return error?.message || fallback;
}

function externalBadgeLabel(vendorName) {
	const vendor = typeof vendorName === 'string' ? vendorName.trim() : '';
	return vendor ? `External · ${vendor}` : 'External';
}

// The dashboard's own failed legacy fetch stays silent; its error line owns
// the message (#340).
export default function ProjectActivityAssignments({ userId, ...props }) {
	return (
		<ProjectActivityAssignmentsForUser
			key={userId}
			userId={userId}
			{...props}
		/>
	);
}

function ProjectActivityAssignmentsForUser({
	userId,
	preloadedData,
	fetchFailed = false,
}) {
	const queryClient = useQueryClient();
	const errorRef = useRef(null);
	const loadMoreRef = useRef(null);
	const formId = useId();
	const descriptionId = `${formId}-description`;
	const actionErrorId = `${formId}-error`;
	const periodsCaptionId = `${formId}-periods-caption`;
	const monthErrorId = `${formId}-month-error`;
	const [month, setMonth] = useState(() => currentIstDate().slice(0, 7));
	const monthRange = month ? monthDateRange(month) : null;
	const monthInvalid = Boolean(month) && !monthRange;
	const fromDate = monthRange?.from ?? '';
	const toDate = monthRange?.to ?? '';
	const [search, setSearch] = useState('');
	const [debouncedSearch, setDebouncedSearch] = useState('');
	const [statusFilter, setStatusFilter] = useState('all');
	const [sort, setSort] = useState(DEFAULT_ACTIVITY_SORT);
	const [isAdding, setIsAdding] = useState(false);
	const [addForm, setAddForm] = useState({ ...EMPTY_ADD_FORM });
	const [editing, setEditing] = useState(null);
	const [legacyEditing, setLegacyEditing] = useState(null);
	const [actionError, setActionError] = useState('');
	// A successful legacy delete invalidates the revision that authorised it.
	// Row tombstones retire the exact deleted row (UI key + revision); revision
	// tombstones keep every cached row still carrying that revision from
	// authorising another delete, even if a refetch fails or returns elsewhere.
	const [legacyDeletes, setLegacyDeletes] = useState(() => ({
		rows: new Set(),
		revisions: new Set(),
	}));
	const legacyRowTombstone = (key, revision) =>
		`${String(key)}\u0000${String(revision)}`;
	const legacyRevisionTombstone = (assignmentId, revision) =>
		`${String(assignmentId)}\u0000${String(revision)}`;
	const isDeletedLegacyRow = (row) =>
		row.kind === 'legacy' &&
		legacyDeletes.rows.has(legacyRowTombstone(row.key, row.revision));
	const isStaleLegacyRevision = (row) =>
		row.kind === 'legacy' &&
		legacyDeletes.revisions.has(
			legacyRevisionTombstone(row.assignmentId, row.revision)
		);
	const descriptionRequiredError = 'Enter an Activity Description.';
	const descriptionInvalid = actionError === descriptionRequiredError;
	const editorOpen = isAdding || Boolean(editing) || Boolean(legacyEditing);

	useEffect(() => {
		if (descriptionInvalid) {
			document.getElementById(descriptionId)?.focus();
		} else if (actionError) {
			errorRef.current?.focus();
		}
	}, [actionError, descriptionId, descriptionInvalid]);

	useEffect(() => {
		const timeout = setTimeout(() => setDebouncedSearch(search.trim()), 250);
		return () => clearTimeout(timeout);
	}, [search]);

	const clearDates = () => setMonth('');

	const applyQuickDate = () =>
		setMonth(month ? '' : currentIstDate().slice(0, 7));

	const clearFilters = () => {
		clearDates();
		setSearch('');
		setStatusFilter('all');
		setSort(DEFAULT_ACTIVITY_SORT);
	};

	const legacyQuery = useQuery({
		queryKey: ['activity-assignments', userId],
		queryFn: async () => {
			const response = await apiGet(
				`/api/users/${userId}/activity-assignments`
			);
			if (!response?.success) {
				throw new Error(
					response?.error || 'Project activities could not load.'
				);
			}
			return response.data;
		},
		enabled: Boolean(userId && !fetchFailed && !preloadedData),
	});

	// The holiday calendar only names marker rows. A failure leaves the
	// weekly-off markers from the company rule working on its own.
	const holidaysQuery = useQuery({
		queryKey: ['holiday-calendar'],
		queryFn: async () => {
			const response = await apiGet('/api/holiday-calendar');
			if (!response?.success) {
				throw new Error(response?.error || 'Holiday calendar could not load.');
			}
			return Array.isArray(response.data) ? response.data : [];
		},
		enabled: Boolean(userId),
	});

	const historyQuery = useInfiniteQuery({
		queryKey: [
			'work-periods',
			userId,
			'history',
			month,
			fromDate,
			toDate,
			debouncedSearch,
			statusFilter,
			sort.key,
			sort.dir,
		],
		queryFn: async ({ pageParam }) => {
			// apiGet drops the literal string 'all' (its sentinel for "no
			// filter"). The database search is case-insensitive, so send 'ALL'
			// to keep a search for the word "all" meaningful.
			const searchParam =
				debouncedSearch.toLowerCase() === 'all' ? 'ALL' : debouncedSearch;
			const response = await apiGet('/api/work-periods', {
				history: '1',
				userId,
				offset: pageParam,
				limit: 50,
				sort: sort.key,
				direction: sort.dir,
				...(fromDate && toDate ? { from: fromDate, to: toDate } : {}),
				...(searchParam ? { search: searchParam } : {}),
				...(statusFilter !== 'all' ? { status: statusFilter } : {}),
			});
			if (!response?.success) {
				throw new Error(response?.error || 'Work Periods could not load.');
			}
			return response.data;
		},
		initialPageParam: 0,
		getNextPageParam: (last) => last?.nextOffset ?? undefined,
		enabled: Boolean(userId && !fetchFailed && !monthInvalid),
	});
	const { fetchNextPage } = historyQuery;

	const canLoadMore = Boolean(
		historyQuery.hasNextPage && !historyQuery.isFetchNextPageError
	);

	useEffect(() => {
		const node = loadMoreRef.current;
		if (
			!node ||
			!canLoadMore ||
			!historyQuery.isSuccess ||
			historyQuery.isFetching ||
			typeof IntersectionObserver === 'undefined'
		) {
			return undefined;
		}
		let triggered = false;
		const observer = new IntersectionObserver(
			(entries) => {
				if (!triggered && entries.some((entry) => entry.isIntersecting)) {
					triggered = true;
					observer.disconnect();
					fetchNextPage({ cancelRefetch: false });
				}
			},
			{ rootMargin: '200px 0px' }
		);
		observer.observe(node);
		return () => observer.disconnect();
	}, [
		canLoadMore,
		historyQuery.isSuccess,
		historyQuery.isFetching,
		fetchNextPage,
		historyQuery.data?.pages.length,
	]);

	const optionsQuery = useQuery({
		queryKey: ['activity-master', 'options'],
		queryFn: async () => {
			const response = await apiGet('/api/activity-master/options');
			if (!response?.success) {
				throw new Error(response?.error || 'Activities could not load.');
			}
			return response.data || [];
		},
		enabled: Boolean(userId && isAdding && !fetchFailed),
	});

	const emitActivityLogSaved = (response) => {
		if (typeof window === 'undefined') return;
		if (
			response &&
			'affected_rows' in response &&
			!(numberValue(response.affected_rows) > 0)
		) {
			return;
		}
		window.dispatchEvent(
			new CustomEvent('activity-log-saved', {
				detail: { userId, savedAt: Date.now() },
			})
		);
	};

	const mutation = useMutation({
		mutationFn: async ({ method, body }) => {
			const response =
				method === 'POST'
					? await apiPost('/api/work-periods', body)
					: method === 'PUT'
						? await apiPut('/api/work-periods', body)
						: await apiDelete('/api/work-periods', body);
			if (!response?.success) {
				throw new Error(
					response?.error || 'The Work Period could not be saved.'
				);
			}
			return response;
		},
		onSuccess: async (response, variables) => {
			if (variables.method !== 'DELETE') emitActivityLogSaved(response);
			if (variables.method === 'POST') setIsAdding(false);
			if (variables.method === 'PUT') {
				setEditing(null);
				setLegacyEditing(null);
			}
			if (variables.legacyKey) {
				const assignmentId = variables.body?.assignmentId;
				const revision = variables.body?.revision;
				if (assignmentId !== undefined && revision) {
					setLegacyDeletes((previous) => {
						const rows = new Set(previous.rows);
						rows.add(legacyRowTombstone(variables.legacyKey, revision));
						const revisions = new Set(previous.revisions);
						revisions.add(legacyRevisionTombstone(assignmentId, revision));
						return { rows, revisions };
					});
				}
			}
			setActionError('');
			await queryClient.invalidateQueries({
				queryKey: ['work-periods', userId],
			});
			if (variables.body?.kind === 'legacy') {
				await queryClient.invalidateQueries({
					queryKey: ['activity-assignments', userId],
				});
			}
		},
		onError: (error) => {
			toast.error(
				errorMessage(error, 'The Work Period could not be saved. Try again.'),
				{
					id: actionErrorId,
					ariaProps: { role: 'alert', 'aria-live': 'assertive' },
				}
			);
		},
	});

	const legacyAccessDenied =
		!preloadedData &&
		legacyQuery.isError &&
		/unauthorized|forbidden|no access|request failed \(401\)|request failed \(403\)/i.test(
			legacyQuery.error?.message || ''
		);

	if (fetchFailed || legacyAccessDenied) return null;

	const legacyData = legacyQuery.data || preloadedData || EMPTY_LEGACY_DATA;
	const assignments = Array.isArray(legacyData.assignments)
		? legacyData.assignments
		: [];
	const emptyProjects = Array.isArray(legacyData.emptyProjects)
		? legacyData.emptyProjects
		: [];
	const accessibleProjects = Array.isArray(legacyData.accessibleProjects)
		? legacyData.accessibleProjects
		: [];
	const documentCounts = legacyData.documentCounts || {};
	const disciplineOptions = optionsQuery.data || [];
	const selectedDiscipline = disciplineOptions.find(
		(discipline) => String(discipline.id) === String(addForm.disciplineId)
	);
	const selectedActivity = selectedDiscipline?.activities?.find(
		(activity) => String(activity.id) === String(addForm.activityId)
	);
	const selectedSubActivities = selectedActivity?.subActivities || [];

	const projects = [];
	const seenProjects = new Set();
	const pushProject = (project) => {
		if (!project) return;
		const projectId = project.projectId ?? project.project_id;
		if (projectId === null || projectId === undefined || projectId === '')
			return;
		const key = String(projectId);
		if (seenProjects.has(key)) return;
		seenProjects.add(key);
		projects.push({
			projectId,
			projectCode: project.projectCode ?? project.project_code ?? '',
			projectName: project.projectName ?? project.project_name ?? '',
		});
	};
	assignments.forEach(pushProject);
	emptyProjects.forEach(pushProject);
	accessibleProjects.forEach(pushProject);

	const assignmentsById = new Map(assignments.map((row) => [row.id, row]));
	const historyPages = historyQuery.data?.pages || [];
	// Every page is already globally filtered and ordered by the server. Append
	// the pages exactly as returned; the client never re-sorts a partial set.
	const historyData = historyPages[historyPages.length - 1];
	const rows = [];
	const seenHistoryKeys = new Set();
	for (const page of historyPages) {
		if (!Array.isArray(page?.rows)) continue;
		for (const row of page.rows) {
			// Skip the exact deleted snapshot before deduping, so a refreshed
			// row that reuses its UI key but carries a new revision survives.
			if (!row || isDeletedLegacyRow(row)) continue;
			if (row.key) {
				if (seenHistoryKeys.has(row.key)) continue;
				seenHistoryKeys.add(row.key);
			}
			rows.push(row);
		}
	}
	rows.forEach(pushProject);
	const canLog = historyData?.canLog === true;
	const readOnly = historyData?.readOnly === true;
	const noTeam = historyData?.noTeam === true;
	const workerKind = historyData?.workerKind ?? null;
	const workerExternal = workerKind === 'external';
	const workerName =
		typeof historyData?.workerName === 'string' ? historyData.workerName : '';
	const workerVendorName =
		typeof historyData?.vendorName === 'string' ? historyData.vendorName : '';
	const totalCount = numberValue(historyData?.totalCount);
	const totalManhours = numberValue(historyData?.totalManhours);
	const totalQuantity = numberValue(historyData?.totalQuantity);
	const statusOptions = Array.isArray(historyData?.statusOptions)
		? historyData.statusOptions
		: [];
	const rangeActive = Boolean(fromDate && toDate);
	const rangeLabel = 'Selected';
	const totalsFiltered = Boolean(search.trim()) || statusFilter !== 'all';
	const firstPageError = historyQuery.isError && !historyData;
	const historyRefetchError = historyQuery.isRefetchError;
	const historyReadError = firstPageError || historyRefetchError;
	const nextPageError =
		historyQuery.isFetchNextPageError && Boolean(historyData);
	const loadingFirstPage = historyQuery.isPending && !historyData;
	const displayedCount = historyData ? totalCount : rows.length;

	// Markers are presentational only: they never change totals, counts,
	// pagination, or row order, and they only show on the unfiltered Date
	// Completed ordering.
	const holidayByDate = new Map();
	for (const holiday of holidaysQuery.data || []) {
		const date = holiday?.date;
		if (
			typeof date === 'string' &&
			IST_DATE_PATTERN.test(date) &&
			holiday.name
		) {
			holidayByDate.set(date, String(holiday.name));
		}
	}
	const showMarkers = Boolean(
		sort.key === 'due_date' &&
		sort.dir === 'desc' &&
		debouncedSearch === '' &&
		statusFilter === 'all' &&
		!monthInvalid &&
		!loadingFirstPage &&
		!firstPageError &&
		historyQuery.isSuccess
	);
	const activityMarkers = showMarkers
		? buildActivityMarkers({
				rows,
				holidayByDate,
				fromDate: rangeActive ? fromDate : '',
				toDate: rangeActive ? toDate : '',
				today: currentIstDate(),
			})
		: [];
	const historyEntries = mergeHistoryEntries(rows, activityMarkers, sort.dir);

	const showClearFilters = Boolean(
		search ||
		statusFilter !== 'all' ||
		sort.key !== DEFAULT_ACTIVITY_SORT.key ||
		sort.dir !== DEFAULT_ACTIVITY_SORT.dir
	);
	const assignableProjects = projects.map((project) => ({
		project_id: project.projectId,
		project_code: project.projectCode,
		project_name: project.projectName,
	}));
	const hasAnyData = projects.length > 0;
	const dashboardReady =
		hasAnyData || Boolean(historyData) || loadingFirstPage || firstPageError;
	const COLS = 13;

	const toggleSort = (key) => {
		setSort((previous) => {
			if (previous.key !== key) return { key, dir: 'asc' };
			if (previous.dir === 'asc') return { key, dir: 'desc' };
			// Date Completed is the default column; its descending order is
			// already the resting state, so a second click toggles back up.
			if (key === DEFAULT_ACTIVITY_SORT.key) return { key, dir: 'asc' };
			return DEFAULT_ACTIVITY_SORT;
		});
	};

	const openAddRow = () => {
		if (!canLog || noTeam || projects.length === 0 || mutation.isPending)
			return;
		setEditing(null);
		setLegacyEditing(null);
		setIsAdding(true);
		setAddForm({
			...EMPTY_ADD_FORM,
			dateCompleted: currentIstDate(),
		});
		setActionError('');
	};

	const openEditRow = (period) => {
		if (
			!period.editable ||
			!period.assignmentId ||
			!canLog ||
			mutation.isPending
		) {
			return;
		}
		setIsAdding(false);
		setLegacyEditing(null);
		const activityStatus =
			period.status || assignmentsById.get(period.assignmentId)?.status || '';
		const dateCompleted = period.dateCompleted || '';
		const startDate = period.start?.slice(0, 10) || dateCompleted;
		const endDate = period.end?.slice(0, 10) || dateCompleted;
		setEditing({
			originalStatus: activityStatus,
			row: period,
			fields: {
				start: periodClock(period.start),
				end: periodClock(period.end),
				startOffset: istDayOffset(startDate, dateCompleted),
				endOffset: istDayOffset(endDate, dateCompleted),
				quantity: period.quantity ?? 0,
				dateCompleted,
				remarks: period.remarks || '',
				activityStatus,
			},
		});
		setActionError('');
	};

	const openLegacyEditRow = (row) => {
		if (
			row.kind !== 'legacy' ||
			!row.deletable ||
			!row.revision ||
			row.entryIndex === null ||
			row.entryIndex === undefined ||
			isStaleLegacyRevision(row) ||
			mutation.isPending
		) {
			return;
		}
		setIsAdding(false);
		setEditing(null);
		setLegacyEditing({
			row,
			fields: {
				date: row.dateCompleted || '',
				hours: inputNumberValue(row.manhours),
				quantity: inputNumberValue(row.quantity),
				remarks: row.remarks || '',
			},
		});
		setActionError('');
	};

	const closeEditor = () => {
		if (mutation.isPending) return;
		setIsAdding(false);
		setEditing(null);
		setLegacyEditing(null);
		setActionError('');
	};

	const updateAddSelection = (patch) => {
		setAddForm((previous) => ({ ...previous, ...patch }));
		setActionError('');
	};

	const updatePeriodField = (mode, field, value) => {
		setActionError('');
		const apply = (current) => ({ ...current, [field]: value });
		if (mode === 'add') {
			setAddForm(apply);
			return;
		}
		setEditing((previous) =>
			previous ? { ...previous, fields: apply(previous.fields) } : previous
		);
	};

	const updateLegacyField = (field, value) => {
		setActionError('');
		setLegacyEditing((previous) =>
			previous
				? { ...previous, fields: { ...previous.fields, [field]: value } }
				: previous
		);
	};

	const validatePeriodFields = (fields) => {
		if (!fields.start || !fields.end) return 'Enter both Start and End.';
		if (!fields.dateCompleted) return 'Choose the Work Date (IST).';
		if (parseIstLocal(`${fields.dateCompleted}T00:00`) === null) {
			return 'Choose a valid Work Date (IST).';
		}
		if (fields.dateCompleted > currentIstDate()) {
			return 'Work Date cannot be in the future (IST).';
		}
		let endpoints;
		try {
			endpoints = selfServiceEndpoints(fields);
		} catch {
			return 'Choose a valid Work Date (IST).';
		}
		if (endpoints.end <= endpoints.start) return 'End must be after Start.';
		const quantity = Number(fields.quantity);
		if (!Number.isFinite(quantity) || quantity < 0) {
			return 'Quantity cannot be negative.';
		}
		if (!fields.remarks.trim()) return descriptionRequiredError;
		return '';
	};

	const validateLegacyFields = (fields) => {
		if (!fields.date) return 'Choose the Entry Date (IST).';
		if (parseIstLocal(`${fields.date}T00:00`) === null) {
			return 'Choose a valid Entry Date (IST).';
		}
		if (fields.date > currentIstDate()) {
			return 'Entry Date cannot be in the future (IST).';
		}
		const hours = Number(fields.hours);
		if (!Number.isFinite(hours) || hours < 0) {
			return 'Manhours cannot be negative.';
		}
		const quantity = Number(fields.quantity);
		if (!Number.isFinite(quantity) || quantity < 0) {
			return 'Quantity cannot be negative.';
		}
		return '';
	};

	const rejectForm = (message) => {
		setActionError(message);
	};

	const submitAdd = (event) => {
		event.preventDefault();
		if (!addForm.projectId) {
			rejectForm('Please select a project.');
			return;
		}
		if (!selectedDiscipline || !selectedActivity) {
			rejectForm('Please select a Discipline and Activity.');
			return;
		}
		if (selectedSubActivities.length > 0 && !addForm.subActivityId) {
			rejectForm('Please select a Sub Activity.');
			return;
		}
		const validationError = validatePeriodFields(addForm);
		if (validationError) {
			rejectForm(validationError);
			return;
		}
		setActionError('');
		mutation.mutate({
			method: 'POST',
			body: {
				projectId: addForm.projectId,
				disciplineId: addForm.disciplineId,
				activityId: addForm.activityId,
				subActivityId: addForm.subActivityId || null,
				...selfServiceEndpoints(addForm),
				quantity: numberValue(addForm.quantity),
				dateCompleted: addForm.dateCompleted,
				remarks: addForm.remarks,
				...(addForm.activityStatus && { status: addForm.activityStatus }),
			},
		});
	};

	const submitEdit = (event) => {
		event.preventDefault();
		if (!editing) return;
		const validationError = validatePeriodFields(editing.fields);
		if (validationError) {
			rejectForm(validationError);
			return;
		}
		setActionError('');
		mutation.mutate({
			method: 'PUT',
			body: {
				id: editing.row.id,
				projectId: editing.row.projectId,
				...selfServiceEndpoints(editing.fields),
				quantity: numberValue(editing.fields.quantity),
				dateCompleted: editing.fields.dateCompleted,
				remarks: editing.fields.remarks,
				...(editing.fields.activityStatus &&
					editing.fields.activityStatus !== editing.originalStatus && {
						status: editing.fields.activityStatus,
					}),
			},
		});
	};

	const submitLegacyEdit = (event) => {
		event.preventDefault();
		if (!legacyEditing) return;
		const validationError = validateLegacyFields(legacyEditing.fields);
		if (validationError) {
			rejectForm(validationError);
			return;
		}
		setActionError('');
		mutation.mutate({
			method: 'PUT',
			body: {
				kind: 'legacy',
				projectId: legacyEditing.row.projectId,
				assignmentId: legacyEditing.row.assignmentId,
				entryIndex: legacyEditing.row.entryIndex,
				revision: legacyEditing.row.revision,
				date: legacyEditing.fields.date,
				hours: Number(legacyEditing.fields.hours),
				qty_done: Number(legacyEditing.fields.quantity),
				remarks: legacyEditing.fields.remarks.trim(),
			},
		});
	};

	const deletePeriod = (period) => {
		if (
			!period.deletable ||
			!period.assignmentId ||
			!canLog ||
			mutation.isPending
		) {
			return;
		}
		if (
			!window.confirm(
				'Delete this Work Period? It will be removed from Logged Hours; only a database copy is retained for administrators. The Project Activity and its other Work Periods will not be deleted.'
			)
		) {
			return;
		}
		setActionError('');
		mutation.mutate({
			method: 'DELETE',
			body: { id: period.id, projectId: period.projectId },
		});
	};

	const deleteLegacyEntry = (row) => {
		if (
			!row.deletable ||
			!row.revision ||
			isStaleLegacyRevision(row) ||
			mutation.isPending
		) {
			return;
		}
		if (
			!window.confirm(
				'Delete this Daily Activity Entry? It will be removed from Logged Hours; only a database copy is retained for administrators. The Project Activity and its other entries will not be deleted.'
			)
		) {
			return;
		}
		setActionError('');
		mutation.mutate({
			method: 'DELETE',
			body: {
				kind: 'legacy',
				projectId: row.projectId,
				assignmentId: row.assignmentId,
				entryIndex: row.entryIndex,
				revision: row.revision,
			},
			legacyKey: row.key,
		});
	};

	const actionErrorNode = actionError ? (
		<div
			ref={errorRef}
			id={actionErrorId}
			role="alert"
			tabIndex={-1}
			className="mt-2 flex items-start gap-1.5 rounded border border-red-200 bg-red-50 px-2 py-1 text-xs leading-snug text-red-800 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-red-500"
		>
			<ExclamationCircleIcon
				className="mt-0.5 h-3.5 w-3.5 shrink-0"
				aria-hidden="true"
			/>
			<p>{actionError}</p>
		</div>
	) : null;

	const renderDescription = (mode, value) => (
		<AutoGrowTextarea
			id={descriptionId}
			name="remarks"
			value={value}
			onChange={(event) =>
				updatePeriodField(mode, 'remarks', event.target.value)
			}
			placeholder="Required"
			aria-label="Activity Description"
			required
			aria-invalid={descriptionInvalid}
			aria-describedby={descriptionInvalid ? actionErrorId : undefined}
			className="max-h-36 px-1.5 py-0.5 text-left text-xs focus:ring-1 aria-invalid:border-red-500"
		/>
	);

	const compactControlClass =
		'w-full min-w-0 px-1 py-0.5 text-xs border border-gray-300 rounded focus:border-purple-500 focus:ring-1 focus:ring-purple-200 focus:outline-none disabled:bg-gray-100';

	const renderStatusSelect = (mode, status) => {
		const id = `${formId}-${mode}-status`;
		return (
			<>
				<label htmlFor={id} className="sr-only">
					Status
				</label>
				<select
					id={id}
					name="activityStatus"
					value={WORK_PERIOD_ACTIVITY_STATUSES.includes(status) ? status : ''}
					disabled={mutation.isPending}
					onChange={(event) =>
						updatePeriodField(mode, 'activityStatus', event.target.value)
					}
					className={compactControlClass}
				>
					<option value="">Keep status</option>
					{WORK_PERIOD_ACTIVITY_STATUSES.map((option) => (
						<option key={option} value={option}>
							{option}
						</option>
					))}
				</select>
			</>
		);
	};

	const renderTimePicker = (mode, endpoint, time) => {
		const label = endpoint === 'start' ? 'Start Period' : 'End Period';
		return (
			<WorkPeriodTimePicker
				id={`${formId}-${mode}-${endpoint}`}
				label={label}
				value={time}
				disabled={mutation.isPending}
				onChange={(value) => updatePeriodField(mode, endpoint, value)}
			/>
		);
	};

	/**
	 * The Work Date is an IST calendar date, not an instant: the native date
	 * input keeps the wall-clock string the server stores, and `max` marks
	 * future dates out of range for the picker. It defaults to the current IST
	 * date when Add opens and then stays on the date the person chose. A
	 * day-first DD/MM/YYYY preview covers the browser-local segments until
	 * focus or editing needs them, and returns when focus leaves.
	 */
	const renderWorkDate = (mode, value) => {
		const id = `${formId}-${mode}-date`;
		return (
			<WorkDateField
				id={id}
				value={value}
				max={currentIstDate()}
				disabled={mutation.isPending}
				onChange={(event) =>
					updatePeriodField(mode, 'dateCompleted', event.target.value)
				}
				className={`${compactControlClass} text-center`}
			/>
		);
	};

	const renderEndpointDateHint = (fields, endpoint) => {
		if (!fields.dateCompleted) return null;
		const date = endpointDateFor(
			fields.dateCompleted,
			endpoint === 'start' ? fields.startOffset : fields.endOffset
		);
		if (!date || date === fields.dateCompleted) return null;
		const value = `${date}T${endpoint === 'start' ? fields.start : fields.end}`;
		return (
			<span className="mt-0.5 block text-[0.6875rem] leading-snug text-muted-foreground">
				{periodDateHint(value, fields.dateCompleted)}
			</span>
		);
	};

	const renderEditorActions = (disabled) => (
		<div className="flex items-center justify-center gap-1">
			<button
				type="submit"
				disabled={disabled}
				className="p-1 rounded bg-[#64126D] text-white hover:bg-[#7F2487] transition-colors disabled:opacity-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-purple-500"
				title="Save Work Period"
				aria-label="Save Work Period"
			>
				<CheckIcon className="w-3.5 h-3.5" aria-hidden="true" />
			</button>
			<button
				type="button"
				onClick={closeEditor}
				disabled={disabled}
				className="p-1 rounded bg-white text-[#4A1254] border border-gray-300 hover:bg-gray-50 transition-colors disabled:opacity-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-purple-500"
				title="Cancel"
				aria-label="Cancel"
			>
				<XMarkIcon className="w-3.5 h-3.5" aria-hidden="true" />
			</button>
		</div>
	);

	const renderAddForm = () => (
		<tr className="bg-purple-50/50 divide-x divide-gray-300">
			<td className="py-1 px-2 text-center align-middle">
				<select
					required
					aria-label="Project"
					title="Select a project you are assigned to"
					value={addForm.projectId}
					onChange={(event) =>
						updateAddSelection({ projectId: event.target.value })
					}
					className={compactControlClass}
				>
					<option value="">Select project…</option>
					{assignableProjects.map((project) => (
						<option key={project.project_id} value={project.project_id}>
							{project.project_code
								? `${project.project_code} – ${project.project_name}`
								: project.project_name}
						</option>
					))}
				</select>
			</td>
			<td className="py-1 px-2 text-center align-middle">
				<select
					required
					aria-label="Discipline"
					disabled={optionsQuery.isPending}
					value={addForm.disciplineId}
					onChange={(event) =>
						updateAddSelection({
							disciplineId: event.target.value,
							activityId: '',
							subActivityId: '',
						})
					}
					className={compactControlClass}
				>
					<option value="">Select</option>
					{disciplineOptions.map((discipline) => (
						<option key={discipline.id} value={discipline.id}>
							{discipline.function_name}
						</option>
					))}
				</select>
			</td>
			<td className="py-1 px-2 text-center align-middle">
				<select
					required
					aria-label="Activity"
					disabled={!selectedDiscipline}
					value={addForm.activityId}
					onChange={(event) =>
						updateAddSelection({
							activityId: event.target.value,
							subActivityId: '',
						})
					}
					className={compactControlClass}
				>
					<option value="">Select</option>
					{(selectedDiscipline?.activities || []).map((activity) => (
						<option key={activity.id} value={activity.id}>
							{activity.activity_name}
						</option>
					))}
				</select>
			</td>
			<td className="py-1 px-2 text-center align-middle">
				<select
					required={selectedSubActivities.length > 0}
					aria-label="Sub Activity"
					disabled={!selectedActivity || selectedSubActivities.length === 0}
					value={addForm.subActivityId}
					onChange={(event) =>
						updateAddSelection({ subActivityId: event.target.value })
					}
					className={compactControlClass}
				>
					<option value="">
						{selectedSubActivities.length > 0
							? 'Select sub-activity…'
							: 'No sub-activity'}
					</option>
					{selectedSubActivities.map((subActivity) => (
						<option key={subActivity.id} value={subActivity.id}>
							{subActivity.name}
						</option>
					))}
				</select>
			</td>
			<td className="py-1 px-2 align-middle">
				{renderDescription('add', addForm.remarks)}
			</td>
			<td className="py-1 px-2 text-center align-middle">
				<input
					type="text"
					readOnly
					aria-label="Default MH"
					value={
						selectedSubActivities.find(
							(subActivity) => subActivity.id === addForm.subActivityId
						)?.default_manhours || '–'
					}
					className="w-full max-w-16 px-1.5 py-0.5 text-xs border border-gray-300 rounded text-center bg-gray-100 text-gray-500 focus:outline-none"
				/>
			</td>
			<td className="py-1 px-2 text-center align-middle text-xs text-gray-500">
				Auto
			</td>
			<td className="py-1 px-2 text-center align-middle">
				<input
					type="number"
					min="0"
					step="0.01"
					aria-label="Quantity"
					value={addForm.quantity}
					onChange={(event) =>
						updatePeriodField('add', 'quantity', event.target.value)
					}
					placeholder="Qty"
					className={`${compactControlClass} max-w-16 text-center`}
				/>
			</td>
			<td className="py-1 px-1 text-center align-middle">
				{renderTimePicker('add', 'start', addForm.start)}
			</td>
			<td className="py-1 px-1 text-center align-middle">
				{renderTimePicker('add', 'end', addForm.end)}
			</td>
			<td className="py-1 px-1 text-center align-middle">
				{renderWorkDate('add', addForm.dateCompleted)}
			</td>
			<td className="py-1 px-1 text-center align-middle">
				{renderStatusSelect('add', addForm.activityStatus)}
			</td>
			<td className="py-1 px-1 text-center align-middle">
				{renderEditorActions(mutation.isPending)}
			</td>
		</tr>
	);

	const renderEditForm = () => {
		const period = editing.row;
		const assignment = assignmentsById.get(period.assignmentId);
		const defaultManhours = numberValue(
			period.defaultManhours ?? assignment?.default_manhours
		);
		const documentsName = projectDocumentsName(period);
		return (
			<tr key={period.id} className="bg-purple-50/50 divide-x divide-gray-300">
				<td className="py-1 px-2 text-center align-middle">
					<ProjectNumberValue
						projectId={period.projectId}
						documentsName={documentsName}
						code={period.projectCode || period.projectName || period.projectId}
						documentCount={projectDocumentCount(
							documentCounts,
							period.projectId
						)}
					/>
				</td>
				<td className="py-1 px-2 text-center align-middle">
					<ActivityTextValue value={period.discipline || '–'} />
				</td>
				<td className="py-1 px-2 text-center align-middle">
					<ActivityTextValue
						value={period.activityName || 'Unnamed Activity'}
						className="font-semibold text-[#4A1254]"
					/>
				</td>
				<td className="py-1 px-2 text-center align-middle">
					<ActivityTextValue value={period.subActivityName || '–'} />
				</td>
				<td className="py-1 px-2 align-middle">
					{renderDescription('edit', editing.fields.remarks)}
				</td>
				<td className="py-1 px-2 text-center align-middle text-[#4A1254]">
					{formatQuantity(defaultManhours)}
				</td>
				<td className="py-1 px-2 text-center align-middle text-xs text-gray-500">
					Auto
				</td>
				<td className="py-1 px-2 text-center align-middle">
					<input
						type="number"
						min="0"
						step="0.01"
						aria-label="Quantity"
						value={editing.fields.quantity}
						onChange={(event) =>
							updatePeriodField('edit', 'quantity', event.target.value)
						}
						className={`${compactControlClass} max-w-16 text-center`}
					/>
				</td>
				<td className="py-1 px-1 text-center align-middle">
					{renderTimePicker('edit', 'start', editing.fields.start)}
					{renderEndpointDateHint(editing.fields, 'start')}
				</td>
				<td className="py-1 px-1 text-center align-middle">
					{renderTimePicker('edit', 'end', editing.fields.end)}
					{renderEndpointDateHint(editing.fields, 'end')}
				</td>
				<td className="py-1 px-1 text-center align-middle">
					{renderWorkDate('edit', editing.fields.dateCompleted)}
				</td>
				<td className="py-1 px-1 text-center align-middle">
					{renderStatusSelect('edit', editing.fields.activityStatus)}
				</td>
				<td className="py-1 px-1 text-center align-middle">
					{renderEditorActions(mutation.isPending)}
				</td>
			</tr>
		);
	};

	const renderLegacyEditForm = () => {
		const row = legacyEditing.row;
		const documentsName = projectDocumentsName(row);
		const legacyDateId = `${formId}-legacy-date`;
		const legacyDescriptionId = `${formId}-legacy-description`;
		return (
			<tr key={row.key} className="bg-purple-50/50 divide-x divide-gray-300">
				<td className="py-1 px-2 text-center align-middle">
					<ProjectNumberValue
						projectId={row.projectId}
						documentsName={documentsName}
						code={row.projectCode || row.projectName || row.projectId}
						documentCount={projectDocumentCount(documentCounts, row.projectId)}
					/>
				</td>
				<td className="py-1 px-2 text-center align-middle">
					<ActivityTextValue value={row.discipline || '–'} />
				</td>
				<td className="py-1 px-2 text-center align-middle">
					<ActivityTextValue
						value={row.activityName || 'Unnamed Activity'}
						className="font-semibold text-[#4A1254]"
					/>
				</td>
				<td className="py-1 px-2 text-center align-middle">
					<ActivityTextValue value={row.subActivityName || '–'} />
				</td>
				<td className="py-1 px-2 align-middle">
					<label htmlFor={legacyDescriptionId} className="sr-only">
						Activity Description
					</label>
					<AutoGrowTextarea
						id={legacyDescriptionId}
						name="remarks"
						value={legacyEditing.fields.remarks}
						onChange={(event) =>
							updateLegacyField('remarks', event.target.value)
						}
						placeholder="Optional"
						className="max-h-36 px-1.5 py-0.5 text-left text-xs focus:ring-1"
					/>
				</td>
				<td className="py-1 px-2 text-center align-middle text-[#4A1254]">
					{formatQuantity(row.defaultManhours)}
				</td>
				<td className="py-1 px-2 text-center align-middle">
					<input
						type="number"
						min="0"
						step="0.01"
						aria-label="Manhours"
						value={legacyEditing.fields.hours}
						onChange={(event) => updateLegacyField('hours', event.target.value)}
						className={`${compactControlClass} max-w-16 text-center`}
					/>
				</td>
				<td className="py-1 px-2 text-center align-middle">
					<input
						type="number"
						min="0"
						step="0.01"
						aria-label="Quantity"
						value={legacyEditing.fields.quantity}
						onChange={(event) =>
							updateLegacyField('quantity', event.target.value)
						}
						className={`${compactControlClass} max-w-16 text-center`}
					/>
				</td>
				<td className="py-1 px-1 text-center align-middle text-xs text-gray-500">
					No times recorded
				</td>
				<td className="py-1 px-1 text-center align-middle text-xs text-gray-500">
					No times recorded
				</td>
				<td className="py-1 px-1 text-center align-middle">
					<label htmlFor={legacyDateId} className="sr-only">
						Entry Date (IST)
					</label>
					<input
						id={legacyDateId}
						name="date"
						type="date"
						required
						max={currentIstDate()}
						value={legacyEditing.fields.date}
						onChange={(event) => updateLegacyField('date', event.target.value)}
						className={`${compactControlClass} text-center`}
					/>
				</td>
				<td className="py-1 px-1 text-center align-middle">
					<StatusBadge status={row.status} />
				</td>
				<td className="py-1 px-1 text-center align-middle">
					{renderEditorActions(mutation.isPending)}
				</td>
			</tr>
		);
	};

	return (
		<div className="@container min-w-0 rounded-xl border-2 border-purple-200 bg-white shadow-lg ring-1 ring-purple-100">
			<div className="px-3 py-2 border-b-2 border-purple-100 bg-gradient-to-r from-purple-50 to-white flex items-center justify-between gap-2">
				<div className="flex items-center gap-2">
					<div className="w-7 h-7 bg-purple-100 rounded-lg flex items-center justify-center shadow-sm">
						<ClipboardDocumentListIcon
							className="w-4 h-4 text-purple-600"
							aria-hidden="true"
						/>
					</div>
					<h3 className="text-sm font-bold text-[#4A1254]">
						My Project Activities
					</h3>
					{workerExternal && (
						<span className="inline-flex flex-wrap items-center gap-1 rounded-full border border-amber-200 bg-amber-50 px-2 py-0.5 text-[0.6875rem] font-semibold leading-tight text-amber-900">
							{workerName && <span>{workerName}</span>}
							<span>{externalBadgeLabel(workerVendorName)}</span>
						</span>
					)}
				</div>
				{hasAnyData && canLog && !noTeam && (
					<button
						type="button"
						onClick={openAddRow}
						disabled={editorOpen || mutation.isPending}
						className="flex items-center gap-1 px-2 py-1 rounded bg-[#64126D] text-white hover:bg-[#7F2487] transition-colors text-xs font-semibold disabled:opacity-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-purple-500"
						title="Add a new activity"
					>
						<PlusIcon className="w-3.5 h-3.5" aria-hidden="true" />
						Add
					</button>
				)}
			</div>

			{historyData && (!canLog || noTeam) && !readOnly && (
				<div className="mx-3 mt-2 flex items-start gap-1.5 rounded border border-amber-200 bg-amber-50 px-2 py-1 text-xs leading-snug text-amber-900">
					<LockClosedIcon
						className="mt-0.5 h-3.5 w-3.5 shrink-0"
						aria-hidden="true"
					/>
					<p>
						{noTeam
							? 'You are not on any current Project Team. Ask your Project Lead to add you to a Project Team to log work.'
							: workerExternal
								? 'Work Period logging is unavailable for this account. Ask your Project Lead to check your External Team Member access.'
								: 'Work Period logging is unavailable for this account. Ask your manager or support to link your User Account to an Employee.'}
					</p>
				</div>
			)}

			{!monthInvalid && historyReadError && (
				<div
					role="alert"
					className="mx-3 mt-2 flex flex-wrap items-center gap-2 rounded border border-red-200 bg-red-50 px-2 py-1 text-xs text-red-800"
				>
					<p>
						Work Periods could not load:{' '}
						{errorMessage(historyQuery.error, 'Try again.')}
					</p>
					<button
						type="button"
						onClick={() => historyQuery.refetch()}
						className="font-semibold underline"
					>
						Try again
					</button>
				</div>
			)}

			{legacyQuery.isError && !preloadedData && !legacyAccessDenied && (
				<div
					role="alert"
					className="mx-3 mt-2 flex flex-wrap items-center gap-2 rounded border border-red-200 bg-red-50 px-2 py-1 text-xs text-red-800"
				>
					<p>
						Project activities could not load:{' '}
						{errorMessage(legacyQuery.error, 'Try again.')}
					</p>
					<button
						type="button"
						onClick={() => legacyQuery.refetch()}
						className="font-semibold underline"
					>
						Try again
					</button>
				</div>
			)}

			{!dashboardReady ? (
				<div className="text-center py-10 text-[#4A1254]">
					<ClipboardDocumentListIcon
						className="w-14 h-14 mx-auto mb-3 opacity-50"
						aria-hidden="true"
					/>
					<p className="text-sm">No projects assigned yet</p>
					<p className="mt-1 text-xs text-gray-500">
						Contact your project manager to be added to a project.
					</p>
				</div>
			) : (
				<>
					<div
						role="search"
						aria-label="Filter project activities"
						className="flex flex-wrap items-end gap-2 border-b border-purple-100 bg-white/60 px-3 py-2"
					>
						<div className="flex flex-wrap items-end gap-1">
							<div className="min-w-0">
								<label htmlFor={`${formId}-month`} className="sr-only">
									Month
								</label>
								<input
									id={`${formId}-month`}
									type="month"
									placeholder="YYYY-MM"
									pattern="[0-9]{4}-(0[1-9]|1[0-2])"
									maxLength={7}
									value={month}
									onChange={(event) => setMonth(event.target.value)}
									aria-invalid={monthInvalid ? true : undefined}
									aria-describedby={monthInvalid ? monthErrorId : undefined}
									className="block h-11 w-36 max-w-full min-w-0 rounded border border-gray-300 px-2 text-xs focus:border-purple-500 focus:ring-1 focus:ring-purple-200 focus:outline-none sm:h-8"
								/>
							</div>
							<button
								type="button"
								onClick={applyQuickDate}
								className="inline-flex h-11 shrink-0 items-center rounded px-2 text-xs font-semibold whitespace-nowrap text-[#64126D] hover:bg-purple-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-purple-500 sm:h-8"
							>
								{month ? 'All time' : 'This month'}
							</button>
						</div>
						<div className="relative min-w-0 grow basis-48">
							<MagnifyingGlassIcon
								className="absolute left-2 top-1/2 h-4 w-4 -translate-y-1/2 text-gray-400 pointer-events-none"
								aria-hidden="true"
							/>
							<input
								type="text"
								value={search}
								onChange={(event) => setSearch(event.target.value)}
								placeholder="Search code, project, activity…"
								aria-label="Search activities"
								maxLength={200}
								className="block h-11 w-full min-w-0 rounded border border-gray-300 pl-7 pr-2 text-xs focus:border-purple-500 focus:ring-1 focus:ring-purple-200 focus:outline-none sm:h-8"
							/>
						</div>
						<select
							value={statusFilter}
							onChange={(event) => setStatusFilter(event.target.value)}
							className="h-11 max-w-full min-w-0 rounded border border-gray-300 px-2 text-xs focus:border-purple-500 focus:ring-1 focus:ring-purple-200 focus:outline-none sm:h-8"
							title="Filter by status"
							aria-label="Filter by status"
						>
							<option value="all">All statuses</option>
							{statusOptions.map((status) => (
								<option key={status} value={status}>
									{status}
								</option>
							))}
						</select>
						{showClearFilters && (
							<button
								type="button"
								onClick={clearFilters}
								className="inline-flex h-11 shrink-0 items-center rounded px-2 text-xs font-semibold whitespace-nowrap text-[#64126D] hover:bg-purple-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-purple-500 sm:h-8"
							>
								Clear filters
							</button>
						)}
						<span className="ml-auto inline-flex h-11 items-center whitespace-nowrap text-xs text-gray-500 tabular-nums sm:h-8">
							{displayedCount}{' '}
							{displayedCount === 1 ? 'activity' : 'activities'}
						</span>
						{monthInvalid && (
							<p
								id={monthErrorId}
								role="alert"
								className="basis-full text-xs text-red-800"
							>
								Enter a month as YYYY-MM.
							</p>
						)}
					</div>

					{optionsQuery.isError && isAdding && !actionError && (
						<div
							role="alert"
							className="mx-3 mt-2 flex flex-wrap items-center gap-2 rounded border border-red-200 bg-red-50 px-2 py-1 text-xs text-red-800"
						>
							<p>
								{errorMessage(optionsQuery.error, 'Activities could not load.')}
							</p>
							<button
								type="button"
								onClick={() => optionsQuery.refetch()}
								className="font-semibold underline"
							>
								Try again
							</button>
						</div>
					)}

					{actionErrorNode}

					<form
						aria-label="Work Period editor"
						noValidate
						onSubmit={
							isAdding
								? submitAdd
								: editing
									? submitEdit
									: legacyEditing
										? submitLegacyEdit
										: undefined
						}
					>
						<div
							className="relative overflow-x-auto rounded-b-xl"
							role="region"
							aria-labelledby={periodsCaptionId}
							tabIndex={0}
							aria-busy={historyQuery.isFetching}
						>
							<table className="w-full min-w-[1100px] table-fixed border-collapse text-sm">
								<caption id={periodsCaptionId} className="sr-only">
									Project activity table
								</caption>
								<colgroup>
									<col className="w-[8.5%]" />
									<col className="w-[7%]" />
									<col className="w-[10%]" />
									<col className="w-[8.5%]" />
									<col className="w-[11.5%]" />
									<col className="w-[5%]" />
									<col className="w-[6.5%]" />
									<col className="w-[5.5%]" />
									<col className="w-[8%]" />
									<col className="w-[8%]" />
									<col className="w-[9%]" />
									<col className="w-[7.5%]" />
									<col className="w-[5%]" />
								</colgroup>
								<thead className="bg-[#64126D]/10 [&_th]:align-middle [&_th]:pt-2 [&_th]:pb-4 @min-[76rem]:[&_th]:pb-2">
									<tr className="divide-x divide-[#64126D]/40">
										{WORK_PERIOD_COLUMNS.map((column) => (
											<WorkPeriodColumnHeader
												key={column.label}
												column={column}
												sort={sort}
												onSort={toggleSort}
											/>
										))}
									</tr>
								</thead>
								<tbody className="divide-y divide-gray-300">
									{isAdding && renderAddForm()}
									{!monthInvalid &&
										loadingFirstPage &&
										!isAdding &&
										rows.length === 0 && (
											<tr>
												<td
													colSpan={COLS}
													className="py-6 px-4 text-center text-sm text-[#4A1254]"
												>
													Loading recorded work…
												</td>
											</tr>
										)}
									{!monthInvalid && firstPageError && !isAdding && (
										<tr>
											<td
												colSpan={COLS}
												className="py-6 px-4 text-center text-sm text-red-800"
											>
												Work Periods could not load. Use Try again above.
											</td>
										</tr>
									)}
									{historyEntries.length === 0 &&
										!monthInvalid &&
										!isAdding &&
										!loadingFirstPage &&
										!firstPageError &&
										historyQuery.isSuccess && (
											<tr>
												<td
													colSpan={COLS}
													className="py-6 px-4 text-center text-sm text-[#4A1254]"
												>
													{totalsFiltered
														? 'No recorded work matches the current filters.'
														: rangeActive
															? 'No work recorded this month.'
															: 'No work recorded.'}
												</td>
											</tr>
										)}
									{historyEntries.map((row) => {
										if (row.kind === 'marker')
											return (
												<tr key={row.key}>
													<td
														colSpan={COLS}
														className={cn(
															'py-1 px-2 text-center text-xs font-semibold',
															DAY_OFF_ROW_COLORS[row.markerType]
														)}
													>
														{row.label} · {formatDateLabel(row.date)}
													</td>
												</tr>
											);
										if (editing && editing.row.id === row.period?.id)
											return renderEditForm();
										if (legacyEditing && legacyEditing.row.key === row.key)
											return renderLegacyEditForm();
										const activityName = row.activityName || 'Unnamed Activity';
										const documentsName = projectDocumentsName(row);
										const rowMemberKind =
											row.memberKind ?? row.period?.memberKind ?? null;
										const rowVendorName =
											row.vendorName ?? row.period?.vendorName ?? '';
										const showRowExternal =
											rowMemberKind === 'external' && !workerExternal;
										const canEdit = Boolean(
											row.kind === 'period' &&
											row.period?.editable &&
											row.period.assignmentId &&
											canLog
										);
										// Canonical rows need logging availability and the
										// server's edit/delete flags. A legacy duration entry
										// is edited or deleted with its server revision alone,
										// so an account without an Employee link can still
										// change one the server marks deletable.
										const canEditLegacy = Boolean(
											row.kind === 'legacy' &&
											row.deletable &&
											row.revision &&
											row.entryIndex !== null &&
											row.entryIndex !== undefined &&
											!isStaleLegacyRevision(row)
										);
										const canDelete = Boolean(
											row.kind === 'period'
												? canLog &&
														row.period?.deletable &&
														row.period.assignmentId
												: row.deletable &&
														row.revision &&
														!isStaleLegacyRevision(row)
										);
										const lockLabel =
											row.kind === 'legacy'
												? 'Historical duration-only log'
												: !row.period?.assignmentId
													? 'Assignment link missing'
													: readOnly
														? 'Read only'
														: !canLog
															? 'Logging unavailable'
															: 'Not editable';
										return (
											<tr
												key={row.key}
												className="transition-colors divide-x divide-gray-300 hover:bg-purple-50/40"
											>
												<td className="py-1 px-1 text-center align-middle">
													{row.projectId ? (
														<ProjectNumberValue
															projectId={row.projectId}
															documentsName={documentsName}
															code={
																row.projectCode ||
																row.projectName ||
																row.projectId
															}
															documentCount={projectDocumentCount(
																documentCounts,
																row.projectId
															)}
														/>
													) : (
														<span className="text-xs text-gray-600">
															Project unavailable
														</span>
													)}
												</td>
												<td className="py-1 px-2 text-center align-middle">
													<ActivityTextValue
														value={row.discipline || '–'}
														className="text-[#4A1254]"
													/>
												</td>
												<td className="py-1 px-2 text-center align-middle">
													<ActivityTextValue
														value={activityName}
														className="font-semibold text-[#4A1254]"
													/>
													{showRowExternal && (
														<span className="mt-0.5 inline-block rounded-full border border-amber-200 bg-amber-50 px-1.5 py-0.5 text-[0.625rem] font-semibold leading-tight text-amber-900">
															{externalBadgeLabel(rowVendorName)}
														</span>
													)}
												</td>
												<td className="py-1 px-2 text-center align-middle">
													<ActivityTextValue
														value={row.subActivityName || '–'}
														className="text-[#4A1254]"
													/>
												</td>
												<td className="py-1 px-2 align-middle">
													<span className="block max-h-24 overflow-y-auto whitespace-pre-wrap wrap-break-word text-xs leading-snug text-foreground">
														{row.remarks}
													</span>
												</td>
												<td className="py-1 px-1 text-center align-middle text-xs text-[#4A1254] tabular-nums">
													{formatQuantity(row.defaultManhours)}
												</td>
												<td className="py-1 px-2 text-center align-middle text-[#4A1254] tabular-nums">
													{formatQuantity(row.manhours)}
													{rangeActive &&
														numberValue(row.rangeManhours) !==
															numberValue(row.manhours) && (
															<span className="block text-[10px] font-normal text-gray-500">
																{rangeLabel}:{' '}
																{formatQuantity(row.rangeManhours)}
															</span>
														)}
												</td>
												<td className="py-1 px-2 text-center align-middle tabular-nums">
													{formatQuantity(row.quantity)}
													{rangeActive &&
														numberValue(row.rangeQuantity) !==
															numberValue(row.quantity) && (
															<span className="block text-[10px] text-gray-500">
																{rangeLabel}:{' '}
																{formatQuantity(row.rangeQuantity)}
															</span>
														)}
												</td>
												<td className="py-1 px-2 text-center align-middle">
													<PeriodTime
														endpoint={row.start}
														dateCompleted={row.dateCompleted}
														showDate={
															row.start.slice(0, 10) !== row.end.slice(0, 10)
														}
													/>
												</td>
												<td className="py-1 px-2 text-center align-middle">
													<PeriodTime
														endpoint={row.end}
														dateCompleted={row.dateCompleted}
														showDate={
															row.start.slice(0, 10) !== row.end.slice(0, 10)
														}
													/>
												</td>
												<td className="py-1 px-1 text-center align-middle whitespace-nowrap text-xs">
													{row.dateCompleted
														? formatDateLabel(row.dateCompleted)
														: ''}
												</td>
												<td className="py-1 px-1 text-center align-middle">
													<StatusBadge status={row.status} />
												</td>
												<td className="py-1 px-1 text-center align-middle">
													{canEdit || canEditLegacy || canDelete ? (
														<div className="flex items-center justify-center gap-1">
															{canEdit ? (
																<button
																	type="button"
																	onClick={() => openEditRow(row.period)}
																	disabled={mutation.isPending}
																	className="p-1 rounded text-[#64126D] hover:bg-purple-100 transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-purple-500"
																	title="Edit"
																	aria-label={`Edit Work Period for ${activityName}`}
																>
																	<PencilSquareIcon
																		className="w-3.5 h-3.5"
																		aria-hidden="true"
																	/>
																</button>
															) : canEditLegacy ? (
																<button
																	type="button"
																	onClick={() => openLegacyEditRow(row)}
																	disabled={mutation.isPending}
																	className="p-1 rounded text-[#64126D] hover:bg-purple-100 transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-purple-500"
																	title="Edit"
																	aria-label={`Edit Daily Activity Entry for ${activityName}`}
																>
																	<PencilSquareIcon
																		className="w-3.5 h-3.5"
																		aria-hidden="true"
																	/>
																</button>
															) : null}
															{canDelete && (
																<button
																	type="button"
																	onClick={() =>
																		row.kind === 'legacy'
																			? deleteLegacyEntry(row)
																			: deletePeriod(row.period)
																	}
																	disabled={mutation.isPending}
																	className="p-1 rounded text-red-600 hover:bg-red-50 transition-colors disabled:opacity-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-red-500"
																	title="Delete"
																	aria-label={
																		row.kind === 'legacy'
																			? `Delete Daily Activity Entry for ${activityName}`
																			: `Delete Work Period for ${activityName}`
																	}
																>
																	<TrashIcon
																		className="w-3.5 h-3.5"
																		aria-hidden="true"
																	/>
																</button>
															)}
														</div>
													) : (
														<button
															type="button"
															disabled
															className="p-1 rounded text-gray-400 cursor-not-allowed"
															title={lockLabel}
															aria-label={`${lockLabel} for ${activityName}`}
														>
															<LockClosedIcon
																className="w-3.5 h-3.5"
																aria-hidden="true"
															/>
														</button>
													)}
												</td>
											</tr>
										);
									})}
									{rows.length > 0 && (
										<tr className="bg-[#64126D]/10 divide-x divide-gray-300 font-bold">
											<td
												colSpan={6}
												className="py-1 px-2 text-right text-[#4A1254] uppercase text-xs tracking-wide"
											>
												{totalsFiltered ? 'Total (filtered)' : 'Total Manhours'}
											</td>
											<td className="py-1 px-2 text-center text-[#4A1254] tabular-nums">
												{formatQuantity(totalManhours)}
											</td>
											<td className="py-1 px-2 text-center text-[#4A1254] tabular-nums">
												{formatQuantity(totalQuantity)}
											</td>
											<td colSpan={5}></td>
										</tr>
									)}
								</tbody>
							</table>
						</div>
					</form>
					{nextPageError && (
						<div
							role="alert"
							className="mx-3 mt-2 flex flex-wrap items-center gap-2 rounded border border-red-200 bg-red-50 px-2 py-1 text-xs text-red-800"
						>
							<p>
								Next page of Work Periods could not load:{' '}
								{errorMessage(historyQuery.error, 'Try again.')}
							</p>
							<button
								type="button"
								onClick={() =>
									historyQuery.fetchNextPage({ cancelRefetch: false })
								}
								className="font-semibold underline"
							>
								Try again
							</button>
						</div>
					)}
					{historyQuery.hasNextPage && (
						<div ref={loadMoreRef} className="flex justify-center px-3 pb-2">
							{!nextPageError && (
								<button
									type="button"
									onClick={() =>
										historyQuery.fetchNextPage({ cancelRefetch: false })
									}
									disabled={historyQuery.isFetching}
									className="inline-flex h-8 items-center rounded border border-purple-200 bg-white px-3 text-xs font-semibold text-[#64126D] hover:bg-purple-50 disabled:opacity-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-purple-500"
								>
									Load more
								</button>
							)}
						</div>
					)}
					<p className="px-3 py-2 text-[11px] leading-snug text-gray-500">
						Work dates and times use IST. Older entries may have no recorded
						times.
					</p>
				</>
			)}
		</div>
	);
}
