'use client';

import { useEffect, useId, useRef } from 'react';
import {
	PlusIcon,
	TrashIcon,
	TableCellsIcon,
	ExclamationTriangleIcon,
} from '@heroicons/react/24/outline';
import RichTextEditor from '@/components/RichTextEditor';
import { cn } from '@/lib/cn';
import { sanitizeHtml } from '@/lib/sanitize';
import type {
	QuotationContent,
	QuotationSectionDefinition,
} from '@/lib/proposals/quotation';

type SectionValue =
	QuotationContent['sections'][keyof QuotationContent['sections']];
type TableBlock = Extract<
	QuotationSectionDefinition['blocks'][number],
	{ kind: 'table' }
>;
type TableColumn = TableBlock['columns'][number];

export interface QuotationGeneratedRow {
	label: string;
	amount: string;
}

interface QuotationSectionEditorProps {
	section: QuotationSectionDefinition;
	value: SectionValue;
	onChange: (next: SectionValue) => void;
	readOnly?: boolean;
	issues?: readonly string[];
	generatedRow?: QuotationGeneratedRow | null;
}

function isTableBlock(
	block: QuotationSectionDefinition['blocks'][number]
): block is TableBlock {
	return block.kind === 'table';
}

function columnHeading(column: TableColumn): string {
	if (column.kind === 'amount') {
		if (/INR|₹/i.test(column.label)) return column.label;
		return `${column.label} (INR)`;
	}
	if (column.kind === 'percent') {
		if (/%/.test(column.label)) return column.label;
		return `${column.label} (%)`;
	}
	return column.label;
}

function emptyRow(columns: readonly TableColumn[]): Record<string, string> {
	const row: Record<string, string> = {};
	for (const column of columns) {
		if (column.kind !== 'serial') row[column.key] = '';
	}
	return row;
}

function cellValue(row: Record<string, string>, column: TableColumn): string {
	const value = row[column.key];
	return typeof value === 'string' ? value : '';
}

/**
 * Tiptap owns the editable element, so this wrapper names the generated
 * contenteditable for assistive technology and keeps the visible label
 * connected to it. The editor itself is reused unchanged.
 */
function AccessibleProse({
	label,
	value,
	onChange,
}: {
	label: string;
	value: string;
	onChange: (next: string) => void;
}) {
	const labelId = useId();
	const hostRef = useRef<HTMLDivElement>(null);

	useEffect(() => {
		const host = hostRef.current;
		if (!host) return;
		const apply = () => {
			const editable = host.querySelector<HTMLElement>(
				'.ProseMirror[contenteditable="true"]'
			);
			if (!editable) return false;
			editable.setAttribute('aria-labelledby', labelId);
			editable.setAttribute('aria-multiline', 'true');
			editable.setAttribute('role', 'textbox');
			return true;
		};
		if (apply()) return;
		const observer = new MutationObserver(() => {
			if (apply()) observer.disconnect();
		});
		observer.observe(host, { childList: true, subtree: true });
		return () => observer.disconnect();
	}, [labelId]);

	return (
		<div ref={hostRef} role="group" aria-labelledby={labelId}>
			<span
				id={labelId}
				className="mb-2 block text-sm font-medium text-foreground"
			>
				{label}
			</span>
			<RichTextEditor
				label={undefined}
				value={value}
				onChange={onChange}
				variant="combined"
			/>
		</div>
	);
}

function GeneratedTotalRow({
	columns,
	row,
	hasActions,
}: {
	columns: readonly TableColumn[];
	row: QuotationGeneratedRow;
	hasActions: boolean;
}) {
	const textIndex = columns.findIndex((column) => column.kind === 'text');
	const amountIndex = columns.findIndex((column) => column.kind === 'amount');

	return (
		<tr className="border-t border-border bg-muted/60">
			{columns.map((column, index) => {
				if (column.kind === 'serial') {
					return (
						<td key={column.key} className="px-3 py-2 text-muted-foreground">
							—
						</td>
					);
				}
				if (index === amountIndex) {
					return (
						<td
							key={column.key}
							className="px-3 py-2 text-right font-semibold tabular-nums text-foreground"
						>
							{row.amount}
						</td>
					);
				}
				if (index === textIndex) {
					return (
						<th
							key={column.key}
							scope="row"
							className="px-3 py-2 text-left font-medium text-foreground"
						>
							{row.label}
							<span className="ml-2 rounded bg-primary/10 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-primary">
								Calculated
							</span>
						</th>
					);
				}
				return <td key={column.key} className="px-3 py-2" />;
			})}
			{hasActions && <td className="px-2 py-1.5" />}
		</tr>
	);
}

function TableEditor({
	block,
	caption,
	rows,
	onChange,
	readOnly,
	generatedRow,
}: {
	block: TableBlock;
	caption: string;
	rows: readonly Record<string, string>[];
	onChange: (next: Record<string, string>[]) => void;
	readOnly: boolean;
	generatedRow?: QuotationGeneratedRow | null;
}) {
	const tableId = useId();
	const regionLabel = `${caption}. The table scrolls horizontally on narrow screens.`;

	const updateCell = (
		rowIndex: number,
		key: string,
		nextValue: string
	): void => {
		onChange(
			rows.map((row, index) =>
				index === rowIndex ? { ...row, [key]: nextValue } : row
			)
		);
	};

	const addRow = (): void => {
		onChange([...rows, emptyRow(block.columns)]);
	};

	const removeRow = (rowIndex: number): void => {
		onChange(rows.filter((_, index) => index !== rowIndex));
	};

	return (
		<div>
			<div className="mb-2 flex flex-wrap items-center justify-between gap-2">
				<p className="text-sm font-medium text-foreground">{caption}</p>
				<p className="text-xs text-muted-foreground">
					{rows.length} {rows.length === 1 ? 'row' : 'rows'}
				</p>
			</div>

			<div
				role="region"
				aria-label={regionLabel}
				tabIndex={0}
				className="overflow-x-auto rounded-lg border border-border bg-card focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
			>
				<table className="w-full min-w-[640px] border-collapse text-sm">
					<caption className="sr-only">{caption}</caption>
					<thead>
						<tr className="bg-muted/80 text-left">
							{block.columns.map((column) => (
								<th
									key={column.key}
									scope="col"
									className={cn(
										'border-b border-border px-3 py-2 align-bottom text-xs font-semibold uppercase tracking-wide text-muted-foreground',
										column.kind === 'amount' || column.kind === 'percent'
											? 'text-right'
											: 'text-left'
									)}
								>
									{columnHeading(column)}
								</th>
							))}
							{!readOnly && (
								<th
									scope="col"
									className="w-12 border-b border-border px-2 py-2"
								>
									<span className="sr-only">Actions</span>
								</th>
							)}
						</tr>
					</thead>
					<tbody>
						{rows.length === 0 && (
							<tr>
								<td
									colSpan={block.columns.length + (readOnly ? 0 : 1)}
									className="px-3 py-4 text-sm text-muted-foreground"
								>
									{readOnly
										? generatedRow
											? 'No manual fee rows; the linked licensing package is shown below.'
											: 'No rows were recorded.'
										: generatedRow
											? 'No manual fee rows. The linked licensing package is shown below; add a row for an additional fee.'
											: 'No rows yet. Add a row to enter the detail for this table.'}
								</td>
							</tr>
						)}
						{rows.map((row, rowIndex) => (
							<tr key={rowIndex} className="border-b border-border align-top">
								{block.columns.map((column) => {
									if (column.kind === 'serial') {
										return (
											<th
												key={column.key}
												scope="row"
												className="w-14 px-3 py-2 text-left font-medium tabular-nums text-muted-foreground"
											>
												{rowIndex + 1}
											</th>
										);
									}
									const inputId = `${tableId}-r${rowIndex}-${column.key}`;
									const label = `${column.label}, row ${rowIndex + 1}`;
									const numeric =
										column.kind === 'amount' || column.kind === 'percent';
									if (readOnly) {
										return (
											<td
												key={column.key}
												className={cn(
													'px-3 py-2 text-foreground',
													numeric && 'text-right tabular-nums'
												)}
											>
												{cellValue(row, column) || '—'}
											</td>
										);
									}
									return (
										<td key={column.key} className="px-2 py-1.5">
											<label htmlFor={inputId} className="sr-only">
												{label}
											</label>
											<input
												id={inputId}
												type="text"
												inputMode={numeric ? 'decimal' : 'text'}
												value={cellValue(row, column)}
												onChange={(event) =>
													updateCell(rowIndex, column.key, event.target.value)
												}
												className={cn(
													'block w-full rounded-md border border-border bg-background px-2 py-1.5 text-sm text-foreground outline-none transition focus:border-primary focus:ring-2 focus:ring-primary/25',
													numeric && 'text-right tabular-nums'
												)}
											/>
										</td>
									);
								})}
								{!readOnly && (
									<td className="px-2 py-1.5 text-right">
										<button
											type="button"
											onClick={() => removeRow(rowIndex)}
											aria-label={`Remove row ${rowIndex + 1} from ${caption}`}
											className="inline-flex h-8 w-8 items-center justify-center rounded-md text-muted-foreground transition hover:bg-destructive/10 hover:text-destructive focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
										>
											<TrashIcon className="h-4 w-4" aria-hidden="true" />
										</button>
									</td>
								)}
							</tr>
						))}
					</tbody>
					{generatedRow && (
						<tfoot>
							<GeneratedTotalRow
								columns={block.columns}
								row={generatedRow}
								hasActions={!readOnly}
							/>
						</tfoot>
					)}
				</table>
			</div>

			{!readOnly && (
				<div className="mt-3">
					<button
						type="button"
						onClick={addRow}
						aria-label={`Add row to ${caption}`}
						className="inline-flex items-center gap-1.5 rounded-md border border-border bg-card px-3 py-1.5 text-sm font-medium text-foreground transition hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
					>
						<PlusIcon className="h-4 w-4" aria-hidden="true" />
						Add row
					</button>
				</div>
			)}

			{generatedRow && (
				<p className="mt-2 text-xs text-muted-foreground">
					The calculated licensing row is linked from Section 7 and cannot be
					edited here.
				</p>
			)}
		</div>
	);
}

export default function QuotationSectionEditor({
	section,
	value,
	onChange,
	readOnly = false,
	issues = [],
	generatedRow = null,
}: QuotationSectionEditorProps) {
	const headingId = `quotation-section-${section.id}`;
	const issuesId = `quotation-section-${section.id}-issues`;

	const setField = (key: string, next: string): void => {
		if (value.fields[key] === next) return;
		onChange({ ...value, fields: { ...value.fields, [key]: next } });
	};

	return (
		<section
			aria-labelledby={headingId}
			aria-describedby={issues.length > 0 ? issuesId : undefined}
			className="min-w-0"
		>
			<header className="mb-5 flex flex-wrap items-start justify-between gap-3 border-b border-border pb-4">
				<div className="min-w-0">
					<p className="text-xs font-semibold uppercase tracking-wider text-primary">
						Section {section.id}
					</p>
					<h2
						id={headingId}
						tabIndex={-1}
						className="mt-1 text-xl font-semibold leading-snug text-foreground focus:outline-none"
					>
						{section.title}
					</h2>
				</div>
				<div className="flex flex-wrap items-center gap-2">
					{section.optional ? (
						readOnly ? (
							<span className="rounded-full border border-border px-2.5 py-1 text-xs font-medium text-muted-foreground">
								{value.applicable ? 'Optional' : 'Not applicable'}
							</span>
						) : (
							<label className="inline-flex cursor-pointer items-center gap-2 rounded-md border border-border px-3 py-1.5 text-sm text-foreground">
								<input
									type="checkbox"
									checked={!value.applicable}
									onChange={(event) =>
										onChange({
											...value,
											applicable: !event.target.checked,
										})
									}
									className="h-4 w-4 rounded border-border text-primary focus:ring-2 focus:ring-primary/40"
								/>
								Not applicable
							</label>
						)
					) : (
						<span className="rounded-full border border-border px-2.5 py-1 text-xs font-medium text-muted-foreground">
							Required
						</span>
					)}
					{!readOnly && value.applicable && (
						<span className="rounded-full bg-primary/10 px-2.5 py-1 text-xs font-medium text-primary">
							Included
						</span>
					)}
				</div>
			</header>

			{issues.length > 0 && (
				<ul
					id={issuesId}
					className="mb-5 list-disc space-y-1 rounded-lg border border-destructive/30 bg-destructive/5 py-3 pl-9 pr-4 text-sm text-destructive"
				>
					{issues.map((issue) => (
						<li key={issue}>{issue}</li>
					))}
				</ul>
			)}

			{!value.applicable ? (
				<div className="rounded-lg border border-dashed border-border bg-muted/40 p-5">
					<p className="text-sm font-medium text-foreground">
						This optional section is marked Not applicable.
					</p>
					<p className="mt-1 text-sm text-muted-foreground">
						{readOnly
							? 'It is printed as “Not applicable” in this saved revision.'
							: 'It will be printed as “Not applicable” in the saved revision. Clear the checkbox to include it.'}
					</p>
				</div>
			) : (
				<div className="space-y-7">
					{section.blocks.map((block, blockIndex) => {
						if (isTableBlock(block)) {
							const rows = value.rows ?? [];
							return (
								<div key={`${section.id}-table-${blockIndex}`}>
									<TableEditor
										block={block}
										caption="Quotation table"
										rows={rows}
										onChange={(nextRows) =>
											onChange({ ...value, rows: nextRows })
										}
										readOnly={readOnly}
										generatedRow={generatedRow}
									/>
								</div>
							);
						}

						if (block.kind === 'prose') {
							const proseValue = value.fields[block.key] ?? '';
							return (
								<div
									key={`${section.id}-${block.kind}-${block.key}-${blockIndex}`}
								>
									{block.heading && block.heading !== block.label && (
										<p className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
											{block.heading}
										</p>
									)}
									{readOnly ? (
										<div>
											<p className="mb-2 text-sm font-medium text-foreground">
												{block.label}
											</p>
											<div
												className="rich-text-content rounded-lg border border-border bg-muted/20 p-3 text-sm text-foreground"
												dangerouslySetInnerHTML={{
													__html: sanitizeHtml(proseValue),
												}}
											/>
										</div>
									) : (
										<AccessibleProse
											label={block.label}
											value={proseValue}
											onChange={(next) => {
												if (next !== proseValue) setField(block.key, next);
											}}
										/>
									)}
								</div>
							);
						}

						if (block.kind === 'text') {
							const fieldId = `quotation-field-${section.id}-${block.key}`;
							const textValue = value.fields[block.key] ?? '';
							return (
								<div
									key={`${section.id}-${block.kind}-${block.key}-${blockIndex}`}
								>
									{block.heading && block.heading !== block.label && (
										<p className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
											{block.heading}
										</p>
									)}
									<label
										htmlFor={fieldId}
										className="mb-2 block text-sm font-medium text-foreground"
									>
										{block.label}
									</label>
									{readOnly ? (
										<p className="rounded-lg border border-border bg-muted/20 px-3 py-2 text-sm text-foreground">
											{textValue || '—'}
										</p>
									) : (
										<input
											id={fieldId}
											type="text"
											value={textValue}
											onChange={(event) =>
												setField(block.key, event.target.value)
											}
											className="block w-full rounded-md border border-border bg-background px-3 py-2 text-sm text-foreground outline-none transition focus:border-primary focus:ring-2 focus:ring-primary/25"
										/>
									)}
								</div>
							);
						}
					})}
				</div>
			)}

			{!readOnly && section.blocks.length === 0 && (
				<p className="flex items-center gap-2 text-sm text-muted-foreground">
					<ExclamationTriangleIcon className="h-4 w-4" aria-hidden="true" />
					This section has no editable blocks.
				</p>
			)}

			{!readOnly && section.blocks.length > 0 && (
				<p className="mt-8 flex items-center gap-2 text-xs text-muted-foreground">
					<TableCellsIcon className="h-4 w-4" aria-hidden="true" />
					Content entered here is saved by the quotation draft, not the parent
					proposal Save.
				</p>
			)}
		</section>
	);
}
