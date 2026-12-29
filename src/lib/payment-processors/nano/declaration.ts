import { defineProcessor } from '../types';

export default defineProcessor({
	slug: 'nano',
	method: 'nano',
	label: 'Nano (XNO)',
	priority: 10,
	configKey: 'nano',
	config: {
		fields: {
			address: { kind: 'text', prefix: 'nano_' },
			rpcUrl: { kind: 'text', optional: true, stripTrailingSlashes: true }
		}
	}
});
