import { describe, expect, it } from 'vitest';
import { isAllowedOnPage, type Role } from './Role';

function role(permissions: Partial<Role['permissions']>, hasPosOptions?: boolean): Role {
	return {
		_id: 'test',
		name: 'test',
		createdAt: new Date(),
		updatedAt: new Date(),
		hasPosOptions,
		permissions: { read: [], write: [], forbidden: [], ...permissions }
	};
}

describe('isAllowedOnPage', () => {
	it('reads a pattern without a trailing star as that page only', () => {
		const exact = role({ write: ['/admin/product'], forbidden: ['/admin/order'] });
		expect(isAllowedOnPage(exact, '/admin/product', 'write')).toBe(true);
		expect(isAllowedOnPage(exact, '/admin/product/new', 'write')).toBe(false);
		expect(isAllowedOnPage(role({ write: ['/admin/*'] }), '/admin/product/new', 'write')).toBe(
			true
		);
	});

	it('lets a forbidden pattern without a trailing star forbid the pages below it too', () => {
		const caller = role({ write: ['/admin/*'], forbidden: ['/admin/order'] });
		expect(isAllowedOnPage(caller, '/admin/order', 'read')).toBe(false);
		expect(isAllowedOnPage(caller, '/admin/order/42', 'read')).toBe(false);
		expect(isAllowedOnPage(caller, '/admin/order/42', 'write')).toBe(false);
		expect(isAllowedOnPage(caller, '/admin/orders', 'read')).toBe(true);
	});
});
