'use client';

import { useSearchParams } from 'next/navigation';
import { Input } from '@/components/ui/input';
import { cn } from '@/lib/cn';

export function usePayrollPeriod() {
	const params = useSearchParams();
	const requested = params.get('month') ?? '';
	const now = new Date();
	const month = /^[1-9]\d{3}-(0[1-9]|1[0-2])$/.test(requested)
		? requested
		: `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
	const stream = params.get('stream') === 'contract' ? 'contract' : 'payroll';
	const q = params.get('q') ?? '';
	const period = `month=${month}&stream=${stream}`;
	const directory = q ? `${period}&q=${encodeURIComponent(q)}` : period;
	function change(key: 'month' | 'stream' | 'q', value: string) {
		const next = new URL(window.location.href);
		if (value) next.searchParams.set(key, value);
		else next.searchParams.delete(key);
		window.history.replaceState(null, '', next);
	}
	return { month, stream, q, period, directory, change };
}

export function PayrollPeriod({
	month,
	stream,
	change,
}: {
	month: string;
	stream: string;
	change: (key: 'month' | 'stream', value: string) => void;
}) {
	return (
		<>
			<label className="flex min-w-0 items-center gap-2 text-sm font-medium">
				Month:
				<Input
					type="month"
					className="h-9 w-44"
					value={month}
					onChange={(e) => {
						if (e.target.value) change('month', e.target.value);
					}}
				/>
			</label>
			<fieldset className="flex rounded-md border border-border bg-muted p-0.5">
				<legend className="sr-only">Pay stream</legend>
				{['Payroll', 'Contract'].map((label) => {
					const value = label.toLowerCase();
					return (
						<button
							key={value}
							type="button"
							onClick={() => change('stream', value)}
							aria-pressed={value === stream}
							className={cn(
								'h-7 rounded-md px-4 text-sm font-medium focus-visible:ring-2 focus-visible:ring-ring',
								value === stream
									? 'bg-card text-foreground shadow-sm'
									: 'text-muted-foreground hover:text-foreground'
							)}
						>
							{label}
						</button>
					);
				})}
			</fieldset>
		</>
	);
}
