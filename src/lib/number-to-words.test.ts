import { describe, expect, it } from 'vitest';
import { numberToWords } from '@/lib/number-to-words';

describe('numberToWords', () => {
	it('returns Zero for a zero amount', () => {
		expect(numberToWords(0)).toBe('Zero');
	});

	it('uses singular units for one rupee and one paise', () => {
		expect(numberToWords(1)).toBe('One Rupee Only');
		expect(numberToWords(1.01)).toBe('One Rupee and One Paise Only');
	});

	it('keeps the standard Indian groups for common amounts', () => {
		expect(numberToWords(535)).toBe('Five Hundred Thirty Five Rupees Only');
		expect(numberToWords(1000)).toBe('One Thousand Rupees Only');
		expect(numberToWords(100000)).toBe('One Lakh Rupees Only');
		expect(numberToWords(10000000)).toBe('One Crore Rupees Only');
	});

	it('omits zero groups and formats paise', () => {
		expect(numberToWords(1234567.9)).toBe(
			'Twelve Lakh Thirty Four Thousand Five Hundred Sixty Seven Rupees and Ninety Paise Only'
		);
		expect(numberToWords(1000.05)).toBe(
			'One Thousand Rupees and Five Paise Only'
		);
	});

	it('handles crore counts above 999', () => {
		expect(numberToWords(10000000000)).toBe('One Thousand Crore Rupees Only');
		expect(numberToWords(14814814592.23)).toBe(
			'One Thousand Four Hundred Eighty One Crore Forty Eight Lakh Fourteen Thousand Five Hundred Ninety Two Rupees and Twenty Three Paise Only'
		);
	});

	it('handles paise-only amounts', () => {
		expect(numberToWords(0.5)).toBe('Zero Rupees and Fifty Paise Only');
	});
});
