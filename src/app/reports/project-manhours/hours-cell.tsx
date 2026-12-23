import { formatHours } from './model';

/**
 * One month cell in the Project-wise Manhours matrix.
 *
 * The populated branch is kept in its own component so the contributor
 * breakdown can make it selectable without touching the table structure.
 */
export function HoursCell({ value }: { value: number }) {
	const empty = !Number.isFinite(value) || value === 0;

	if (empty) {
		return (
			<td className="border-b border-gray-100 px-3 py-2 text-right tabular-nums text-gray-400">
				{formatHours(0)}
			</td>
		);
	}

	return (
		<td className="border-b border-gray-100 px-3 py-2 text-right tabular-nums text-gray-700">
			{formatHours(value)}
		</td>
	);
}
