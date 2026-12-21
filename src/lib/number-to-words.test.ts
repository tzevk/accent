import { describe, expect, it } from 'vitest';
import { numberToWords } from '@/lib/number-to-words';

describe('numberToWords', () => {
	it('returns Rs Zero Only for a zero amount', () => {
		expect(numberToWords(0)).toBe('Rs Zero Only');
	});

	it('formats one rupee and one paise with the Rs prefix', () => {
		expect(numberToWords(1)).toBe('Rs One Only');
		expect(numberToWords(1.01)).toBe('Rs One and One Paise Only');
	});

	it('keeps the standard Indian groups for common amounts', () => {
		expect(numberToWords(535)).toBe('Rs Five Hundred Thirty Five Only');
		expect(numberToWords(600)).toBe('Rs Six Hundred Only');
		expect(numberToWords(1000)).toBe('Rs One Thousand Only');
		expect(numberToWords(100000)).toBe('Rs One Lakh Only');
		expect(numberToWords(10000000)).toBe('Rs One Crore Only');
	});

	it('omits zero groups and formats paise', () => {
		expect(numberToWords(1234567.9)).toBe(
			'Rs Twelve Lakh Thirty Four Thousand Five Hundred Sixty Seven and Ninety Paise Only'
		);
		expect(numberToWords(1000.05)).toBe('Rs One Thousand and Five Paise Only');
	});

	it('handles crore counts above 999', () => {
		expect(numberToWords(10000000000)).toBe('Rs One Thousand Crore Only');
		expect(numberToWords(14814814592.23)).toBe(
			'Rs One Thousand Four Hundred Eighty One Crore Forty Eight Lakh Fourteen Thousand Five Hundred Ninety Two and Twenty Three Paise Only'
		);
	});

	it('handles paise-only amounts', () => {
		expect(numberToWords(0.5)).toBe('Rs Fifty Paise Only');
	});
});
