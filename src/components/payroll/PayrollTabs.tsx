'use client';

import {
	useEffect,
	useId,
	useRef,
	type KeyboardEvent,
	type ReactNode,
} from 'react';
import { cn } from '@/lib/cn';

/** One tab and the panel it controls. */
export interface PayrollTabItem {
	/** Stable id used by the controlled `active` value. */
	id: string;
	/** Visible tab text; also the panel's accessible name. */
	label: string;
	/** Panel content. Kept mounted while another tab is selected. */
	content: ReactNode;
}

export interface PayrollTabsProps {
	/** Accessible name of the tab list, e.g. "Payroll Run". */
	label: string;
	/** Id of the selected tab. Controlled by the page. */
	active: string;
	/** Called with the next tab id on click, arrow keys, Home, or End. */
	onChange: (id: string) => void;
	items: readonly PayrollTabItem[];
}

/**
 * PayrollTabs — the shared tab strip for Payroll Run and Payroll Slip.
 *
 * Selection follows focus: ArrowLeft/ArrowRight (wrapping), Home, and End move
 * both focus and selection. Every panel stays mounted and only the selected
 * one is visible, so forms keep their state while another tab is open. The
 * strip scrolls horizontally instead of overflowing the page on narrow
 * screens, and the selected tab is scrolled into view with `block: 'nearest'`
 * so changing tabs never jumps the page vertically.
 */
export function PayrollTabs({
	label,
	active,
	onChange,
	items,
}: PayrollTabsProps) {
	const baseId = useId().replace(/:/g, '');
	const tabRefs = useRef<Record<string, HTMLButtonElement | null>>({});
	const selectedIndex = items.findIndex((item) => item.id === active);
	// Keep one tab in the tab order even if the page passes an unknown id.
	const focusIndex = selectedIndex === -1 ? 0 : selectedIndex;

	useEffect(() => {
		const tab = tabRefs.current[active];
		if (tab && typeof tab.scrollIntoView === 'function') {
			tab.scrollIntoView({ block: 'nearest', inline: 'nearest' });
		}
	}, [active]);

	const moveFocus = (
		event: KeyboardEvent<HTMLButtonElement>,
		index: number
	) => {
		if (items.length === 0) return;

		let nextIndex: number;
		switch (event.key) {
			case 'ArrowRight':
				nextIndex = (index + 1) % items.length;
				break;
			case 'ArrowLeft':
				nextIndex = (index - 1 + items.length) % items.length;
				break;
			case 'Home':
				nextIndex = 0;
				break;
			case 'End':
				nextIndex = items.length - 1;
				break;
			default:
				return;
		}

		event.preventDefault();
		const next = items[nextIndex];
		if (!next) return;
		onChange(next.id);
		tabRefs.current[next.id]?.focus();
	};

	return (
		<div className="min-w-0">
			<div
				role="tablist"
				aria-label={label}
				aria-orientation="horizontal"
				className="flex max-w-full items-stretch overflow-x-auto overscroll-x-contain border-b border-border [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
			>
				{items.map((item, index) => {
					const selected = item.id === active;
					return (
						<button
							key={item.id}
							ref={(element) => {
								tabRefs.current[item.id] = element;
							}}
							type="button"
							role="tab"
							id={`${baseId}-tab-${item.id}`}
							aria-selected={selected}
							tabIndex={index === focusIndex ? 0 : -1}
							onClick={() => onChange(item.id)}
							onKeyDown={(event) => moveFocus(event, index)}
							className={cn(
								'-mb-px inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap border-b-2 border-transparent px-3 py-2.5 text-sm font-medium text-muted-foreground transition-colors',
								'hover:text-foreground',
								'focus-visible:rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background',
								'aria-selected:border-[#64126D] aria-selected:text-foreground'
							)}
						>
							{item.label}
						</button>
					);
				})}
			</div>
			{items.map((item) => {
				const selected = item.id === active;
				return (
					<div
						key={item.id}
						role="tabpanel"
						id={`${baseId}-panel-${item.id}`}
						aria-labelledby={`${baseId}-tab-${item.id}`}
						hidden={!selected}
						tabIndex={0}
						className="min-w-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
					>
						<div className="pt-4">{item.content}</div>
					</div>
				);
			})}
		</div>
	);
}
