'use client';

export interface DevVoucherModeOption {
	value: string;
	label: string;
}

interface DevVoucherToggleProps {
	options: readonly DevVoucherModeOption[];
	value: string;
	onChange: (value: string) => void;
}

export default function DevVoucherToggle({
	options,
	value,
	onChange,
}: DevVoucherToggleProps) {
	return (
		<div
			role="group"
			aria-label="Voucher dev data"
			data-dev-voucher-toggle
			style={{
				position: 'fixed',
				left: 0,
				right: 0,
				bottom: '16px',
				zIndex: 9999,
				width: 'fit-content',
				margin: '0 auto',
				display: 'flex',
				flexWrap: 'wrap',
				justifyContent: 'center',
				gap: '2px',
				maxWidth: 'calc(100vw - 16px)',
				padding: '4px',
				border: '1px solid #a1a1aa',
				borderRadius: '12px',
				background: '#e4e4e7',
				boxShadow: '0 2px 6px rgba(0, 0, 0, 0.16)',
				fontFamily: 'system-ui, -apple-system, sans-serif',
			}}
		>
			{options.map((option) => {
				const selected = option.value === value;
				return (
					<button
						key={option.value}
						type="button"
						aria-pressed={selected}
						onClick={() => onChange(option.value)}
						style={{
							appearance: 'none',
							border: 0,
							borderRadius: '8px',
							padding: '5px 8px',
							background: selected ? '#ffffff' : 'transparent',
							color: '#111111',
							boxShadow: selected ? '0 1px 2px rgba(0, 0, 0, 0.18)' : 'none',
							font: 'inherit',
							fontSize: '11px',
							fontWeight: selected ? 600 : 500,
							lineHeight: 1.2,
							cursor: 'pointer',
							whiteSpace: 'nowrap',
						}}
					>
						{option.label}
					</button>
				);
			})}
		</div>
	);
}
