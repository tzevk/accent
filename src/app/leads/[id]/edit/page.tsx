import { redirect } from 'next/navigation';

interface LeadEditRedirectProps {
	params: Promise<{ id: string }>;
}

/**
 * The Lead edit workspace is the canonical Lead detail page, opened in its
 * inline details editor. The old route stays as a bookmarkable redirect.
 */
export default async function LeadEditRedirect({
	params,
}: LeadEditRedirectProps) {
	const { id } = await params;
	redirect(`/leads/${encodeURIComponent(id)}?edit=details`);
}
