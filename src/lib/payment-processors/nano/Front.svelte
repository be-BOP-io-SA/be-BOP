<script context="module" lang="ts">
	import { tr, type Front } from '../front';
	import type declaration from './declaration';

	export const front: Front<typeof declaration> = {
		settings: {
			fields: {
				address: {
					label: tr('admin.nano.address', {
						en: 'Nano address receiving the payments',
						fr: 'Adresse Nano qui reçoit les paiements',
						de: 'Nano-Adresse, die die Zahlungen empfängt',
						'es-sv': 'Dirección Nano que recibe los pagos',
						it: 'Indirizzo Nano che riceve i pagamenti',
						nl: 'Nano-adres dat de betalingen ontvangt',
						pt: 'Endereço Nano que recebe os pagamentos'
					}),
					placeholder: 'nano_…'
				},
				rpcUrl: {
					label: tr('admin.nano.rpcUrlOptional', {
						en: 'Nano node RPC URL (optional)',
						fr: 'URL RPC du nœud Nano (facultatif)',
						de: 'RPC-URL des Nano-Knotens (optional)',
						'es-sv': 'URL RPC del nodo Nano (opcional)',
						it: 'URL RPC del nodo Nano (facoltativo)',
						nl: 'RPC-URL van de Nano-node (optioneel)',
						pt: 'URL RPC do nó Nano (opcional)'
					})
				}
			}
		}
	};
</script>
