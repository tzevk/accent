'use client';

import type { Dispatch, SetStateAction } from 'react';
import SearchableSelect from '@/components/ui/searchable-select';
import { formatCurrency, formatDateInput } from '@/lib/format';
import './cash-voucher.css';

export interface VoucherOption {
	id?: string | number;
	value: string;
	label: string;
}

export interface VoucherLineItem {
	sr_no?: number;
	bill_date?: string;
	bill_no?: string;
	account_head?: string;
	amount_rs?: string | number;
	amount_ps?: string | number;
	description?: string;
}

export interface VoucherFormData {
	voucher_number: string;
	voucher_date: string;
	paid_to: string;
	project_number: string;
	payment_mode: string;
	total_amount: number;
	amount_in_words: string;
	prepared_by: string;
	checked_by: string;
	approved_by: string;
	receiver_signature: string;
	description?: string;
	notes?: string;
}

interface CashVoucherFormProps {
	mode: 'new' | 'edit';
	formData: VoucherFormData;
	setFormData: Dispatch<SetStateAction<VoucherFormData>>;
	lineItems: VoucherLineItem[];
	setLineItems: Dispatch<SetStateAction<VoucherLineItem[]>>;
	employeeOptions: VoucherOption[];
	projectOptions: VoucherOption[];
	accountHeadOptions: VoucherOption[];
	descriptionOptions: VoucherOption[];
	saving: boolean;
	onSubmit: (e: React.FormEvent<HTMLFormElement>) => void;
	onCancel: () => void;
}

const MIN_ROWS = 7;
const EMPTY_ROW: VoucherLineItem = {
	bill_date: '',
	bill_no: '',
	account_head: '',
	amount_rs: '',
	amount_ps: '',
	description: '',
};

export const hasLineItemData = (item: VoucherLineItem): boolean =>
	[
		item.bill_date,
		item.bill_no,
		item.account_head,
		item.amount_rs,
		item.amount_ps,
		item.description,
	].some((value) => String(value ?? '').trim() !== '');

/**
 * Accept the stored line items whether the API returns JSON text or the
 * parsed array, and normalise dates and missing values for controlled inputs.
 */
export function normalizeStoredLineItems(raw: unknown): VoucherLineItem[] {
	let parsed = raw;
	if (typeof parsed === 'string') {
		try {
			parsed = JSON.parse(parsed);
		} catch {
			return [];
		}
	}
	if (!parsed || typeof parsed !== 'object') return [];
	const items = Array.isArray(parsed)
		? parsed
		: Object.values(parsed as Record<string, unknown>);
	return items
		.filter((item) => item !== null && typeof item === 'object')
		.map((item, index) => {
			const row = item as Record<string, unknown>;
			return {
				sr_no: index + 1,
				bill_date: formatDateInput(row.bill_date),
				bill_no: (row.bill_no ?? '') as string,
				account_head: (row.account_head ?? '') as string,
				amount_rs: (row.amount_rs ?? '') as string | number,
				amount_ps: (row.amount_ps ?? '') as string | number,
				description: (row.description ?? '') as string,
			};
		});
}

/** Keep a stored value visible even when its master option is inactive or absent. */
function withStoredValue(
	options: VoucherOption[],
	value: string
): VoucherOption[] {
	if (!value || options.some((option) => String(option.value) === value)) {
		return options;
	}
	return [...options, { value, label: value }];
}

export default function CashVoucherForm({
	mode,
	formData,
	setFormData,
	lineItems,
	setLineItems,
	employeeOptions,
	projectOptions,
	accountHeadOptions,
	descriptionOptions,
	saving,
	onSubmit,
	onCancel,
}: CashVoucherFormProps) {
	const rows = Array.from(
		{ length: Math.max(MIN_ROWS, lineItems.length) },
		(_, index) => lineItems[index] ?? { ...EMPTY_ROW, sr_no: index + 1 }
	);
	const busy = lineItems.filter(hasLineItemData).length;

	const updateRow = (
		index: number,
		field: keyof VoucherLineItem,
		value: string
	) => {
		setLineItems((prev) => {
			const next = [...prev];
			while (next.length <= index) {
				next.push({ ...EMPTY_ROW, sr_no: next.length + 1 });
			}
			next[index] = { ...next[index], [field]: value };
			return next;
		});
	};

	const addRow = () => {
		setLineItems((prev) => {
			const next = [...prev];
			while (next.length < MIN_ROWS) {
				next.push({ ...EMPTY_ROW, sr_no: next.length + 1 });
			}
			next.push({ ...EMPTY_ROW, sr_no: next.length + 1 });
			return next;
		});
	};

	const removeRow = (index: number) => {
		setLineItems((prev) =>
			prev
				.filter((_, i) => i !== index)
				.map((item, i) => ({ ...item, sr_no: i + 1 }))
		);
	};

	const project = formData.project_number.trim();
	const totalDisplay = formatCurrency(formData.total_amount);
	const projectSelectOptions = withStoredValue(
		[{ value: '', label: 'No project' }, ...projectOptions],
		formData.project_number
	);
	const employeeSelectOptions = withStoredValue(
		employeeOptions,
		formData.paid_to
	);

	return (
		<form onSubmit={onSubmit} className="cv-form">
			<div className="cv-toolbar cv-toolbar-top">
				<div className="cv-project-picker">
					<span className="cv-project-label">Project (optional)</span>
					<SearchableSelect
						options={projectSelectOptions}
						value={formData.project_number}
						onChange={(val: string) =>
							setFormData((prev) => ({ ...prev, project_number: val }))
						}
						placeholder="No project"
						aria-label="Project (optional)"
						className="cv-select cv-project-select"
					/>
				</div>
				<p className="cv-helper">
					{voucherSummary(mode, formData.voucher_number, project)}
				</p>
			</div>

			<div className="cv-paper">
				<div className="cv-header">
					<div className="cv-company">
						<p className="cv-company-name">Accent Techno Solutions Pvt. Ltd.</p>
						<p className="cv-address">
							17/130, Anand Nagar, Neharu Road, Vakola,
							<br />
							Santacruz (E), Mumbai - 400 055.
						</p>
					</div>

					<div className="cv-title" aria-label="Petty Cash-Cheque Voucher">
						<span>PETTY</span>
						<span>CASH-CHEQUE</span>
						<span>VOUCHER</span>
					</div>

					<div className="cv-meta">
						<div className="cv-meta-top">
							<span className="cv-meta-label">SR. NO. :</span>
							<input
								id="voucher-number"
								name="voucher_number"
								type="text"
								autoComplete="off"
								aria-label="Voucher number"
								value={formData.voucher_number}
								readOnly={mode === 'edit'}
								onChange={(e) =>
									setFormData((prev) => ({
										...prev,
										voucher_number: e.target.value,
									}))
								}
								className="cv-number-input"
							/>
							<span className="cv-meta-label cv-date-label">DATE :</span>
							<input
								id="voucher-date"
								name="voucher_date"
								type="date"
								aria-label="Voucher date"
								value={formData.voucher_date}
								onChange={(e) =>
									setFormData((prev) => ({
										...prev,
										voucher_date: e.target.value,
									}))
								}
								className="cv-date-input"
							/>
						</div>
						<div className="cv-meta-paidto">
							<span className="cv-meta-label">PAID TO :</span>
							<SearchableSelect
								options={employeeSelectOptions}
								value={formData.paid_to}
								onChange={(val: string) =>
									setFormData((prev) => ({ ...prev, paid_to: val }))
								}
								placeholder="Select Employee"
								aria-label="Paid to"
								className="cv-select cv-paidto-select"
							/>
						</div>
					</div>
				</div>

				<table className="cv-table">
					<caption className="sr-only">
						Petty cash-cheque voucher line items
					</caption>
					<colgroup>
						<col className="cv-col-sr" />
						<col className="cv-col-date" />
						<col className="cv-col-bill" />
						<col className="cv-col-head" />
						<col className="cv-col-rs" />
						<col className="cv-col-ps" />
						<col className="cv-col-desc" />
					</colgroup>
					<thead>
						<tr>
							<th scope="col" rowSpan={2}>
								SR. NO.
							</th>
							<th scope="col" rowSpan={2}>
								BILL DATE
							</th>
							<th scope="col" rowSpan={2}>
								BILL NO.
							</th>
							<th scope="col" rowSpan={2}>
								ACCOUNT HEAD
							</th>
							<th scope="col" colSpan={2} className="cv-amount-head">
								AMOUNT
							</th>
							<th scope="col" rowSpan={2}>
								DESCRIPTION
							</th>
						</tr>
						<tr>
							<th scope="col" className="cv-subhead">
								RS.
							</th>
							<th scope="col" className="cv-subhead">
								PS.
							</th>
						</tr>
					</thead>
					<tbody>
						{rows.map((item, index) => {
							const itemNo = index + 1;
							const filled = hasLineItemData(item);
							const canRemove = filled && busy > 0;
							return (
								<tr key={index} className="cv-row">
									<td className="cv-sr-cell">{itemNo}</td>
									<td className="cv-cell">
										<input
											type="date"
											aria-label={`Bill date for item ${itemNo}`}
											value={formatDateInput(item.bill_date)}
											onChange={(e) =>
												updateRow(index, 'bill_date', e.target.value)
											}
											className="cv-input"
										/>
									</td>
									<td className="cv-cell">
										<input
											type="text"
											autoComplete="off"
											aria-label={`Bill no. for item ${itemNo}`}
											value={item.bill_no ?? ''}
											onChange={(e) =>
												updateRow(index, 'bill_no', e.target.value)
											}
											className="cv-input"
											placeholder="Bill no."
										/>
									</td>
									<td className="cv-cell">
										<SearchableSelect
											options={withStoredValue(
												accountHeadOptions,
												item.account_head ?? ''
											)}
											value={item.account_head ?? ''}
											onChange={(val: string) =>
												updateRow(index, 'account_head', val)
											}
											placeholder="Select"
											aria-label={`Item ${itemNo} account head`}
											className="cv-select cv-cell-select"
										/>
									</td>
									<td className="cv-cell">
										<input
											type="number"
											min="0"
											step="any"
											inputMode="numeric"
											aria-label={`Rupees (Rs) for item ${itemNo}`}
											value={item.amount_rs ?? ''}
											onChange={(e) =>
												updateRow(index, 'amount_rs', e.target.value)
											}
											className="cv-input cv-money-input"
											placeholder="0"
										/>
									</td>
									<td className="cv-cell">
										<input
											type="number"
											min="0"
											max="99"
											step="1"
											inputMode="numeric"
											aria-label={`Paise (Ps) for item ${itemNo}`}
											value={item.amount_ps ?? ''}
											onChange={(e) =>
												updateRow(index, 'amount_ps', e.target.value)
											}
											className="cv-input cv-money-input"
											placeholder="00"
										/>
									</td>
									<td className="cv-cell cv-desc-cell">
										<SearchableSelect
											options={withStoredValue(
												descriptionOptions,
												item.description ?? ''
											)}
											value={item.description ?? ''}
											onChange={(val: string) =>
												updateRow(index, 'description', val)
											}
											placeholder="Select"
											aria-label={`Item ${itemNo} description`}
											className="cv-select cv-cell-select"
										/>
										{canRemove ? (
											<button
												type="button"
												onClick={() => removeRow(index)}
												aria-label={`Remove item ${itemNo}`}
												title={`Remove item ${itemNo}`}
												className="cv-remove no-print"
											>
												×
											</button>
										) : null}
									</td>
								</tr>
							);
						})}
					</tbody>
					<tfoot>
						<tr className="cv-total-row">
							<td colSpan={3} className="cv-paidby">
								<span>Paid by </span>
								<label className="cv-mode">
									<input
										type="radio"
										name="payment_mode"
										value="cash"
										checked={formData.payment_mode === 'cash'}
										onChange={(e) =>
											setFormData((prev) => ({
												...prev,
												payment_mode: e.target.value,
											}))
										}
										className="sr-only"
									/>
									<span
										className={
											formData.payment_mode === 'cash'
												? 'cv-mode-selected'
												: undefined
										}
									>
										Cash
									</span>
								</label>
								<span> / </span>
								<label className="cv-mode">
									<input
										type="radio"
										name="payment_mode"
										value="cheque"
										checked={formData.payment_mode === 'cheque'}
										onChange={(e) =>
											setFormData((prev) => ({
												...prev,
												payment_mode: e.target.value,
											}))
										}
										className="sr-only"
									/>
									<span
										className={
											formData.payment_mode === 'cheque'
												? 'cv-mode-selected'
												: undefined
										}
									>
										Cheque
									</span>
								</label>
							</td>
							<td className="cv-total-label">TOTAL</td>
							<td colSpan={2} className="cv-total-value">
								<span aria-live="polite">{totalDisplay}</span>
							</td>
							<td className="cv-words-cell">
								<span className="cv-words-label">Rs. (in Words)</span>
								<span aria-live="polite" className="cv-words-value">
									{formData.amount_in_words}
								</span>
							</td>
						</tr>
					</tfoot>
				</table>

				<div className="cv-footer">
					<label className="cv-signature">
						<input
							type="text"
							autoComplete="off"
							aria-label="Prepared by"
							value={formData.prepared_by}
							onChange={(e) =>
								setFormData((prev) => ({
									...prev,
									prepared_by: e.target.value,
								}))
							}
							className="cv-signature-input"
						/>
						<span>Prepared by</span>
					</label>
					<label className="cv-signature">
						<input
							type="text"
							autoComplete="off"
							aria-label="Checked by"
							value={formData.checked_by}
							onChange={(e) =>
								setFormData((prev) => ({
									...prev,
									checked_by: e.target.value,
								}))
							}
							className="cv-signature-input"
						/>
						<span>Checked by</span>
					</label>
					<label className="cv-signature">
						<input
							type="text"
							autoComplete="off"
							aria-label="Approved by"
							value={formData.approved_by}
							onChange={(e) =>
								setFormData((prev) => ({
									...prev,
									approved_by: e.target.value,
								}))
							}
							className="cv-signature-input"
						/>
						<span>Approved by</span>
					</label>
					<label className="cv-signature">
						<input
							type="text"
							autoComplete="off"
							aria-label="Receiver signature"
							value={formData.receiver_signature}
							onChange={(e) =>
								setFormData((prev) => ({
									...prev,
									receiver_signature: e.target.value,
								}))
							}
							className="cv-signature-input"
						/>
						<span>Receivers Signature</span>
					</label>
				</div>
			</div>

			<div className="cv-toolbar cv-toolbar-bottom no-print">
				<button type="button" onClick={addRow} className="cv-btn cv-btn-add">
					+ Add row
				</button>
				<div className="cv-actions">
					<button type="button" onClick={onCancel} className="cv-btn">
						Cancel
					</button>
					<button
						type="submit"
						disabled={saving}
						className="cv-btn cv-btn-primary"
					>
						{saving
							? mode === 'edit'
								? 'Updating...'
								: 'Saving...'
							: mode === 'edit'
								? 'Update Voucher'
								: 'Save Voucher'}
					</button>
				</div>
			</div>
		</form>
	);
}

function voucherSummary(
	_mode: 'new' | 'edit',
	_voucherNumber: string,
	project: string
): string {
	return project ? `Project ${project}` : 'Paper voucher preview';
}
