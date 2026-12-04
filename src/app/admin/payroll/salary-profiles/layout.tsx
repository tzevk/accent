import Navbar from '@/components/Navbar';
import { SalaryProfileAccess } from '@/components/salary-profiles/SalaryProfileAccess';

/**
 * Shared shell for the Salary Profiles directory and its employee editor.
 *
 * The root layout already provides the sidebar and the main landmark, so this
 * segment adds only the top navigation and the payroll permission gate once.
 * Navigating between the list and an employee keeps both mounted instead of
 * re-rendering a second shell per page.
 */
export default function SalaryProfilesLayout({
	children,
}: {
	children: React.ReactNode;
}) {
	return (
		<>
			<Navbar />
			<SalaryProfileAccess>{children}</SalaryProfileAccess>
		</>
	);
}
