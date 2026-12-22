import { z } from 'zod';
import { zodLabelColor } from '$lib/server/zod';

/** `POST /api/v1/orders/{orderId}/labels` body. */
export const addLabelSchema = z
	.object({
		labelId: z.string().trim().min(1).max(200),
		/**
		 * How the label should look if the shop does not have it yet. All optional, all ignored when
		 * the label already exists: a caller labels its own orders, it does not restyle the shop's.
		 */
		name: z.string().trim().min(1).max(100).optional(),
		color: zodLabelColor()
			.optional()
			.describe('Hexadecimal (`#F7931A`) or a named CSS color (`orange`).'),
		icon: z.string().trim().min(1).max(100).optional()
	})
	.strict();

/** `POST /api/v1/orders/{orderId}/notes` body. */
export const addNoteSchema = z
	.object({
		content: z.string().trim().min(1).max(5000)
	})
	.strict();
