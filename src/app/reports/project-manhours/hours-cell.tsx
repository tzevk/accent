'use client';

import { useState } from 'react';
import ContributorDetails from './contributors';
import { formatHours, type ProjectRow } from './model';

/**
 * One month cell in the Project-wise Manhours matrix.
 *
 * A populated cell is the details seam: its value is a button that opens the
 * contributor breakdown for exactly this Project and month. An empty cell has
 * no action. The dialog and its request exist only while this cell is
 * selected, and the modal blocks the rest of the table, so a matrix never
 * renders one dialog or query per cell.
 */
export interface HoursCellProps {
	/** The Project row this cell belongs to; `id` is the stable identity. */
	row: ProjectRow;
	/** Financial year start year of the matrix. */
	year: number;
	/** Month column label, for example `May 2026`. */
	month: string;
	/** Zero-based April–March month index, 0 for April through 11 for March. */
	index: number;
	/** Unrounded cell hours. Zero or non-finite means no recorded effort. */
	value: number;
}

export function HoursCell({ row, year, month, index, value }: HoursCellProps) {
	const [open, setOpen] = useState(false);
	const empty = !Number.isFinite(value) || value === 0;

	if (empty) {
		return (
			<td className="border-b border-gray-100 px-3 py-2 text-right tabular-nums text-gray-400">
				{formatHours(0)}
			</td>
		);
	}

	const hours = formatHours(value);

	return (
		<td className="border-b border-gray-100 p-0 text-right tabular-nums">
			<button
				type="button"
				aria-haspopup="dialog"
				aria-expanded={open}
				aria-label={`${hours} Logged Hours for ${row.name} in ${month}`}
				title={`View contributors for ${row.name} in ${month}`}
				onClick={() => setOpen(true)}
				className="w-full px-3 py-2 text-right text-gray-700 transition-colors hover:bg-purple-50/60 hover:text-[#64126D] focus-visible:ring-2 focus-visible:ring-[#64126D] focus-visible:ring-inset focus-visible:outline-none"
			>
				{hours}
			</button>
			{open ? (
				<ContributorDetails
					year={year}
					project={row}
					monthIndex={index}
					monthLabel={month}
					onClose={() => setOpen(false)}
				/>
			) : null}
		</td>
	);
}
