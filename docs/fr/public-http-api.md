# API HTTP publique (concentrateur PoS)

## À quoi ça sert

be-BOP peut servir de **concentrateur** pour un ou plusieurs points de vente (caisses, chargeurs de bracelets, bornes partenaires). Ces systèmes parlent à be-BOP via une API HTTP versionnée et authentifiée (`/api/v1`), pas via une session utilisateur.

Boucle typique :

1. Le partenaire crée une clé API dans l’admin (scopes + CORS).
2. La caisse **lit le catalogue** (`GET /api/v1/catalog/products`).
3. La caisse **écrit les commandes payées** par lot (`POST /api/v1/orders`).
4. Un autre système (ex. chargeur de bracelets) **interroge les commandes payées** (`GET /api/v1/orders/paid`) — c’est une **lecture**, pas un webhook.

Le checkout vitrine reste Face B (cookies / session). Ne pas mélanger les deux.

OpenAPI interactif : [`/api/v1/docs`](/api/v1/docs) (schéma [`/api/v1/openapi.json`](/api/v1/openapi.json)).

Cette référence est l’endroit où lire ce que prend et répond chaque adresse : ses paramètres, le corps attendu, chacune de ses réponses, et le scope qu’elle exige. Elle est générée à partir des mêmes fiches où les routes lisent leur scope, et un test confronte les réponses qu’elle décrit aux vraies réponses des routes. Cette page dit ce que la référence ne dit pas : à quoi sert l’API, comment l’activer et comment bien s’en servir.

## Activer l’API (Admin → API Keys)

L’API est **désactivée par défaut**, et seule la boutique peut l’activer : cocher **API activée** dans **Admin → API Keys** et enregistrer. La page reste utilisable tant que l’API est désactivée, ce qui permet de préparer les clés d’abord.

Tant qu’elle est désactivée, toute adresse `/api/v1` répond `404` avec l’enveloppe d’erreur habituelle (`{ "error": { "code": "NOT_FOUND", "message": "Not found" } }`) et rien d’autre : `GET /api/v1/health`, `openapi.json`, `docs` et les images des produits aussi, les préflights `OPTIONS` compris, et aucune clé ne fonctionne. Une boutique qui n’a pas activé l’API ne se distingue pas d’une boutique qui n’en a pas. Un appareil ne doit pas lire ce `404` comme une situation temporaire : contrairement à la maintenance (`503`), rien n’y demande de réessayer plus tard.

Décocher la case ferme tout de suite les flux d’événements ouverts ; chaque flux relit aussi le réglage à chaque battement, si bien qu’une boutique qui fait tourner plusieurs serveurs les voit tous fermés en 25 secondes au plus.

Une barre finale est acceptée sur toutes les adresses `/api/v1` : `/api/v1/health/` répond comme `/api/v1/health`, sans redirection.

Une adresse `/api/v1` qui n'existe pas (`/api/v1`, `/api/v1/zzz`, `/api/v1/orders/abc`…) répond un `404` JSON dans la même enveloppe d'erreur, quelle que soit la méthode et que l'API soit activée ou non, jamais une page du site.

## Créer une clé (Admin → API Keys)

1. Se connecter en Super Admin.
2. Ouvrir **Admin → API Keys**.
3. Créer une clé : nom (ex. « Caisse entrée »), et scopes.
4. Copier le secret immédiatement. Il n’est montré qu’une fois. be-BOP ne stocke que `SHA-256(secret)`.
5. Enregistrer les origines CORS sur la même page (une par ligne). Vide = aucun accès navigateur cross-origin. `*` n’est jamais autorisé.

Envoyer le secret en `Authorization: Bearer <secret>` ou `X-Api-Key: <secret>`. Clé absente/invalide → 401. Mauvais scope → 403.

## Scopes

Une clé porte des scopes, chacun nommé d’après ce qu’il permet :

- `catalog:read` lit le catalogue ;
- `orders:read` lit les commandes, payées ou non ;
- `orders:write` écrit des commandes, des étiquettes et des notes ;
- `orders:stream` suit les flux de commandes ;
- `pos:read`, `pos:write` et `pos:stream` sont les trois mêmes pour une caisse, sur `/api/v1/pos`.

La référence indique, sur chaque opération, celui qu’elle exige. N’accorder que le nécessaire. Une borne catalogue-only ne doit pas recevoir `orders:write`.

## CORS

Les appels navigateur cross-origin sont sur liste blanche. Les appels serveur à serveur (sans en-tête `Origin`) ne sont pas concernés. Fail-closed : une origine inconnue n’obtient pas `Access-Control-Allow-Origin`.

## Lecture catalogue

`GET /api/v1/catalog/products?type=resource&tags=tag-a,tag-b&limit=20&cursor=…&lang=fr`

Les prix sont en **unités mineures**. Les produits cachés (ni eShop ni retail) sont omis. Les champs d’un produit sont dans la référence.

## Écriture commandes

Voir [écriture commandes v1](./api/v1-orders-write.md). Lot ; un appel, une commande. Un `externalOrderId` déjà envoyé par la clé est refusé, sauf si la clé accepte plusieurs commandes par identifiant.

## Flux de commandes

Trois flux Server-Sent Events, chacun avec le droit `orders:stream`. Ils portent ce qui arrive à partir de leur ouverture et reprennent après le dernier événement reçu (`Last-Event-ID`, un curseur signé) ; l'historique se lit dans les listes. Un flux ouvert au présent envoie dès son ouverture une ligne `id:` sans événement, datée de ce moment : la garder comme dernier identifiant, et une connexion coupée avant le premier événement reprend de là plutôt que du présent.

- `GET /api/v1/orders/paid/stream` : une vente une fois payée, annoncée une seule fois.
- `GET /api/v1/orders/stream` : toutes les commandes, à chaque changement de la commande elle-même — créée en attente, payée, échouée, annulée, expirée.
- `GET /api/v1/orders/updates/stream` : une note ou un label posé sur une commande, ou ses données personnelles effacées — et seulement cela. L'événement est la commande entière telle que `GET /api/v1/orders` la rend, plus `annotatedAt`, la date de sa dernière annotation ; il ne dit pas ce qui a changé. Chaque note porte sa propre date : les nouvelles sont celles datées après le dernier événement traité, et les labels (identifiant et nom) sont ceux qui sont maintenant sur la commande, à comparer aux vôtres. Un appareil qui suit les ventes et les annotations ouvre deux flux et prend donc deux places du budget de flux simultanés de la clé (4 par défaut pour une nouvelle clé).

## Lecture commandes payées (poll)

`GET /api/v1/orders/paid?since=…&until=…&limit=20&cursor=…`

`GET /api/v1/orders` liste de la même façon toutes les commandes, payées ou non, avec leur statut. `/api/v1/orders/paid` ne liste que les commandes avec au moins un paiement **paid**. Le payload contient les lignes produit avec la variation choisie sur chacune, et le montant **réellement payé**. Ce n’est pas un webhook (issue #2689). Le webhook produit #2646 transporte désormais le même détail par ligne, mais c'est un push limité aux lignes de son propre produit : il ne peut pas servir un poller qui veut toutes les commandes payées de la boutique.

## GET conditionnels (ETag)

Chaque lecture (`/catalog/products`, `/catalog/products/{id}`, `/orders/paid`) renvoie un `ETag` fort calculé sur le corps JSON, plus `Cache-Control: private, no-cache`. Renvoyez cette valeur dans `If-None-Match` : si la représentation n’a pas changé, la réponse est un `304 Not Modified` sans corps — la façon économique de poller les commandes payées à intervalle court.

```
GET /api/v1/orders/paid?since=2026-08-16T00:00:00Z
→ 200  ETag: "9f2b…"

GET /api/v1/orders/paid?since=2026-08-16T00:00:00Z
If-None-Match: "9f2b…"
→ 304  ETag: "9f2b…"   (corps vide)
```

Un `304` compte quand même dans la limite de débit. Les appels navigateur lisent l’`ETag` via `Access-Control-Expose-Headers`. Les écritures n’acceptent aucune précondition ETag. `POST /api/v1/orders` n’est pas idempotent : une commande dont l’`externalOrderId` a déjà été envoyé par la clé API est refusée avec `DUPLICATE_EXTERNAL_ORDER_ID`, et la commande existante n’est pas touchée, sauf si la clé accepte plusieurs commandes par identifiant externe.

## Variations, et l’identifiant porté par un lien (`?key=`)

Partout où l’API renvoie un produit du catalogue, elle renvoie les valeurs qu’il propose dans chaque famille de variations (`variations`, par exemple `{ "taille": ["35", "36"], "couleur": ["rouge"] }`), avec `variationLabels` pour leurs libellés et, dans le catalogue général, `variationPrices` pour les valeurs qui ajoutent au prix. Partout où elle renvoie un produit acheté — lecture des commandes, flux des commandes payées, flux de la caisse, webhook produit de commande payée —, elle renvoie la valeur choisie dans chaque famille sur la ligne (`chosenVariations`, par exemple `{ "taille": "35", "couleur": "rouge" }`). Les écritures prennent `chosenVariations` de la même façon.

Un article unique, comme un bracelet, s’identifie par une variation. Le produit a une famille de variations, par exemple `key`, dont les valeurs sont les identifiants ; la famille peut être cachée de la page produit. Un lien comme `/product/{slug}?key=kfdjsfeaz12845ND9xezj91820` fixe cette variation, et l’identifiant arrive sur la commande dans `chosenVariations.key`. Une valeur que le produit ne propose pas est refusée. Ce `?key=` n’est **pas** une clé API.

## Limites de débit

Par clé API, plus un filet IP. Les `429` incluent `Retry-After`.

## Versionnage

`/api/v1` est le contrat Face A actuel. Les ruptures iront sur `/api/v2`. Voir le [RFC spike API](./api/rfc-2616-public-api-spike.md).
