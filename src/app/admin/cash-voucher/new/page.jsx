'use client';

import { useState, useEffect } from 'react';
import { useRouter } from 'next/navigation';
import { useSessionRBAC } from '@/utils/client-rbac';
import Navbar from '@/components/Navbar';
import { BanknotesIcon, ArrowLeftIcon } from '@heroicons/react/24/outline';
import { add, div } from '@/lib/money';
import CashVoucherForm, { hasLineItemData } from '../CashVoucherForm';

// Total-only parsing: invalid input counts as 0, valid decimals pass through
// to the money helpers. Raw line-item strings still persist untouched.
const toMoneyNumber = (value) => {
	if (value === '' || value === null || value === undefined) return 0;
	const n = Number(value);
	return Number.isFinite(n) ? n : 0;
};

export default function NewCashVoucherPage() {
	const router = useRouter();
	const { user, loading: authLoading } = useSessionRBAC();
	const [saving, setSaving] = useState(false);
	const [employees, setEmployees] = useState([]);
	const [projects, setProjects] = useState([]);
	const [descriptions, setDescriptions] = useState([]);
	const [accountHeads, setAccountHeads] = useState([]);

	// Form state
	const [formData, setFormData] = useState({
		voucher_number: '',
		voucher_date: new Date().toISOString().split('T')[0],
		paid_to: '',
		project_number: '',
		payment_mode: 'cash', // cash or cheque
		total_amount: 0,
		amount_in_words: '',
		prepared_by: '',
		checked_by: '',
		approved_by: '',
		receiver_signature: '',
		description: '',
		notes: '',
	});

	// Line items
	const [lineItems, setLineItems] = useState([
		{
			sr_no: 1,
			bill_date: '',
			bill_no: '',
			account_head: '',
			amount_rs: '',
			amount_ps: '',
			description: '',
		},
	]);

	// Fetch next voucher number and employees
	useEffect(() => {
		const fetchVoucherNumber = async () => {
			try {
				const res = await fetch('/api/admin/cash-vouchers/next-number');
				const data = await res.json();
				if (data.success) {
					setFormData((prev) => ({
						...prev,
						voucher_number: data.voucher_number,
					}));
				}
			} catch (error) {
				console.error('Error fetching voucher number:', error);
			}
		};

		const fetchEmployees = async () => {
			try {
				const res = await fetch('/api/employee-master/list');
				const data = await res.json();
				if (data.success) {
					setEmployees(data.data || []);
				}
			} catch (error) {
				console.error('Error fetching employees:', error);
			}
		};

		const fetchProjects = async () => {
			try {
				const res = await fetch('/api/projects/list');
				const data = await res.json();
				if (data.success) {
					setProjects(data.data || []);
				}
			} catch (error) {
				console.error('Error fetching projects:', error);
			}
		};

		const fetchDescriptions = async () => {
			try {
				const res = await fetch('/api/masters/descriptions');
				const data = await res.json();
				if (data.success) {
					// Only get active descriptions
					setDescriptions(
						(data.data || []).filter((d) => d.is_active !== false)
					);
				}
			} catch (error) {
				console.error('Error fetching descriptions:', error);
			}
		};

		const fetchAccountHeads = async () => {
			try {
				const res = await fetch('/api/masters/account-heads');
				const data = await res.json();
				if (data.success) {
					// Only get active account heads
					setAccountHeads(
						(data.data || []).filter((d) => d.is_active !== false)
					);
				}
			} catch (error) {
				console.error('Error fetching account heads:', error);
			}
		};

		if (!authLoading && user) {
			fetchVoucherNumber();
			fetchEmployees();
			fetchProjects();
			fetchDescriptions();
			fetchAccountHeads();
			setFormData((prev) => ({
				...prev,
				prepared_by: user.full_name || user.username || '',
			}));
		}
	}, [authLoading, user]);

	// Calculate total
	useEffect(() => {
		const lineItemsTotal = lineItems.reduce((sum, item) => {
			return add(
				sum,
				toMoneyNumber(item.amount_rs),
				div(toMoneyNumber(item.amount_ps), 100)
			).toNumber();
		}, 0);
		setFormData((prev) => ({
			...prev,
			total_amount: lineItemsTotal,
		}));
	}, [lineItems]);

	// Convert number to words
	const numberToWords = (num) => {
		const ones = [
			'',
			'One',
			'Two',
			'Three',
			'Four',
			'Five',
			'Six',
			'Seven',
			'Eight',
			'Nine',
			'Ten',
			'Eleven',
			'Twelve',
			'Thirteen',
			'Fourteen',
			'Fifteen',
			'Sixteen',
			'Seventeen',
			'Eighteen',
			'Nineteen',
		];
		const tens = [
			'',
			'',
			'Twenty',
			'Thirty',
			'Forty',
			'Fifty',
			'Sixty',
			'Seventy',
			'Eighty',
			'Ninety',
		];

		if (num === 0) return 'Zero';

		const convertLessThanThousand = (n) => {
			if (n === 0) return '';
			if (n < 20) return ones[n];
			if (n < 100)
				return tens[Math.floor(n / 10)] + (n % 10 ? ' ' + ones[n % 10] : '');
			return (
				ones[Math.floor(n / 100)] +
				' Hundred' +
				(n % 100 ? ' ' + convertLessThanThousand(n % 100) : '')
			);
		};

		const wholePart = Math.floor(num);
		const decimalPart = Math.round((num - wholePart) * 100);

		let result = '';

		if (wholePart >= 10000000) {
			result +=
				convertLessThanThousand(Math.floor(wholePart / 10000000)) + ' Crore ';
			num = wholePart % 10000000;
		}
		if (wholePart >= 100000) {
			result +=
				convertLessThanThousand(Math.floor((wholePart % 10000000) / 100000)) +
				' Lakh ';
		}
		if (wholePart >= 1000) {
			result +=
				convertLessThanThousand(Math.floor((wholePart % 100000) / 1000)) +
				' Thousand ';
		}
		if (wholePart >= 100) {
			result +=
				convertLessThanThousand(Math.floor((wholePart % 1000) / 100)) +
				' Hundred ';
		}
		if (wholePart % 100 > 0) {
			result += convertLessThanThousand(wholePart % 100);
		}

		result = result.trim() + ' Rupees';

		if (decimalPart > 0) {
			result += ' and ' + convertLessThanThousand(decimalPart) + ' Paise';
		}

		return result + ' Only';
	};

	// Update amount in words when total changes; clear stale words at zero
	useEffect(() => {
		setFormData((prev) => ({
			...prev,
			amount_in_words:
				prev.total_amount > 0 ? numberToWords(prev.total_amount) : '',
		}));
	}, [formData.total_amount]);

	// Handle form submit
	const handleSubmit = async (e) => {
		e.preventDefault();
		setSaving(true);

		try {
			const res = await fetch('/api/admin/cash-vouchers', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({
					...formData,
					line_items: lineItems
						.filter(hasLineItemData)
						.map((item, index) => ({ ...item, sr_no: index + 1 })),
					voucher_type: 'payment',
				}),
			});

			const data = await res.json();

			if (data.success) {
				router.push('/admin/cash-voucher');
			} else {
				alert('Failed to save voucher: ' + (data.error || 'Unknown error'));
			}
		} catch (error) {
			console.error('Error saving voucher:', error);
			alert('Failed to save voucher');
		} finally {
			setSaving(false);
		}
	};

	const employeeOptions = employees.map((emp) => ({
		id: emp.id,
		value: emp.full_name || `${emp.first_name} ${emp.last_name}`,
		label: emp.full_name || `${emp.first_name} ${emp.last_name}`,
	}));
	const projectOptions = projects.map((proj) => ({
		id: proj.id || proj.project_id,
		value: proj.project_code || proj.project_id,
		label: proj.project_code
			? `${proj.project_code} - ${proj.name}`
			: proj.name || proj.project_id,
	}));
	const accountHeadOptions = accountHeads.map((h) => ({
		id: h.id,
		value: h.account_head_name,
		label: h.account_head_name,
	}));
	const descriptionOptions = descriptions.map((d) => ({
		id: d.id,
		value: d.description_name,
		label: d.description_name,
	}));

	if (authLoading) {
		return (
			<div className="min-h-screen bg-gradient-to-br from-gray-50 to-gray-100 flex">
				<div className="flex-1 flex flex-col">
					<Navbar />
					<div className="flex-1 flex items-center justify-center">
						<div className="animate-spin rounded-full h-8 w-8 border-b-2 border-purple-600"></div>
					</div>
				</div>
			</div>
		);
	}

	return (
		<div className="min-h-screen bg-gradient-to-br from-gray-50 to-gray-100">
			<div className="flex-1 flex flex-col">
				<Navbar />

				<main className="mx-auto w-full max-w-7xl flex-1 px-4 py-6 sm:px-6 lg:px-8">
					{/* Header */}
					<div className="mb-6 flex items-center gap-4">
						<button
							type="button"
							onClick={() => router.back()}
							aria-label="Go back"
							className="rounded-lg p-2 text-gray-500 transition-colors hover:bg-gray-200 hover:text-gray-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-[#64126D]"
						>
							<ArrowLeftIcon aria-hidden="true" className="h-5 w-5" />
						</button>
						<div className="min-w-0">
							<h1 className="flex items-center gap-2 text-2xl font-bold text-gray-900">
								<BanknotesIcon
									aria-hidden="true"
									className="h-7 w-7 shrink-0 text-[#64126D]"
								/>
								<span className="break-words">New Petty Cash Voucher</span>
							</h1>
							<p className="mt-1 text-sm text-gray-500">
								Create a new cash/cheque payment voucher
							</p>
						</div>
					</div>

					<CashVoucherForm
						mode="new"
						formData={formData}
						setFormData={setFormData}
						lineItems={lineItems}
						setLineItems={setLineItems}
						employeeOptions={employeeOptions}
						projectOptions={projectOptions}
						accountHeadOptions={accountHeadOptions}
						descriptionOptions={descriptionOptions}
						saving={saving}
						onSubmit={handleSubmit}
						onCancel={() => router.back()}
					/>
				</main>
			</div>
		</div>
	);
}
