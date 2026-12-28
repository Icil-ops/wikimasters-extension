# WikiMasters Autopilot

> Une extension Chrome qui joue les tâches répétitives d'un jeu de cartes à collectionner en ligne.

*Cette page s’adresse à tout le monde. Les explications techniques détaillées sont à la fin.*

## Le problème

Dans ce jeu, il faut ouvrir des paquets de cartes toutes les heures, vérifier leur prix, vendre les bonnes et jeter les autres. C'est long et toujours pareil.

## La solution

L'extension suit des règles choisies par le joueur. **Comme un lave-vaisselle** : elle fait la corvée, mais c'est toi qui choisis le programme. C'est surtout un exercice d'automatisation : tâches programmées, gestion des pannes, prise de décision.

## Comment ça marche

![Une journée de l&#x27;extension](docs/images/etapes.svg)

<img src="docs/images/panneau.png" width="380" alt="Panneau de l’extension avec des données d’exemple">

*Panneau de l’extension, avec des données d’exemple.*

## Comment elle décide

Le prix décide, pas la rareté. Mais certaines cartes sont intouchables, quelle que soit leur valeur.

![Garder, vendre ou jeter ? Les questions, dans l&#x27;ordre](docs/images/tri.svg)

## Que faire quand le site est en panne ?

Un site peut tomber en panne quelques secondes. Comme au téléphone quand la ligne est occupée, on rappelle un peu plus tard, puis encore un peu plus tard.

![Quand le site ne répond pas : attendre de plus en plus](docs/images/attente.svg)

## Ce qui est bien pensé

- **Jamais deux ventes par erreur.** Si la réponse se perd en route, l'extension vérifie d'abord si l'enchère existe déjà avant de recommencer.
- **Elle ne se fait pas passer pour un humain.** Quand le site demande « Je ne suis pas un robot », elle prévient le joueur et attend. Elle ne coche jamais la case.
- **Des limites de dépense.** Budget par jour, mise maximum et réserve : l'achat automatique est désactivé au départ.

## Petit lexique

| Mot | En clair |
|---|---|
| Extension Chrome | Un petit programme ajouté au navigateur, qui peut afficher des boutons sur les pages. |
| Tâche planifiée | Une action lancée à heure fixe, comme un réveil. |
| API | Un guichet qui permet à deux logiciels de se parler, sans passer par un écran. |
| Test automatique | Un contrôle que l'ordinateur refait à chaque modification, pour repérer une erreur. |

## Pour les développeurs

<!-- technique -->

Extension Chrome (Manifest V3) qui fait tourner [wiki-masters.com](https://www.wiki-masters.com) en pilote automatique pour faire grossir ton capital de wikibidous, **entièrement dans ton navigateur**, sans compte ni serveur.

> ⚠️ Extension non-officielle, non affiliée à WikiMasters. L'automatisation d'un jeu peut être contraire à ses conditions d'utilisation : utilise-la à tes risques et à ton propre jugement.

### Ce qu'elle fait toute seule

| Quand | Quoi |
|---|---|
| Toutes les heures | Ouvre tous les paquets disponibles, puis estime le prix des nouvelles cartes |
| Toutes les 10 min | **Suivi des ventes** : repère les enchères terminées (vendues ou non) et remet aussitôt une carte dans chaque emplacement libéré — tes cartes les plus précieuses d'abord, à prix moyen du marché − 35 %, pour **12 h** |
| À chaque invendu | Mémorise le prix refusé : la prochaine mise en vente de cette carte part 20 % plus bas ; après 3 échecs au prix minimum, la carte est jugée invendable (plus remise en vente, défaussable) |
| Toutes les heures | **Analyse du marché** : repère les enchères des autres joueurs nettement sous la valeur de revente (achat-revente) et t'alerte pour les meilleures — sans jamais acheter à ta place |
| Toutes les 3 heures | Rafraîchit les prix du marché (gardés en mémoire, même après redémarrage) |
| Chaque jour à 4 h | Estimation complète + **défausse selon la valeur** : seules les cartes qui valent moins de 8 W (ou jamais vendues, pour les communes et peu communes) sont défaussées |

Tout est réglable. Chrome doit simplement être ouvert ; une maintenance manquée est rattrapée dans la journée.

### Achat-revente (surenchère automatique)

Désactivée par défaut (elle dépense tes wikibidous). Une fois activée, toutes les 5 min l'extension regarde les enchères L/UR/SR qui se terminent dans les 30 min et enchérit **seulement si le prix à payer reste ≤ la moitié de la valeur de revente estimée** (revente ×2 minimum). Si un autre joueur surenchérit, elle remonte tant que ce plafond n'est pas dépassé. Garde-fous : budget par jour, réserve de solde, mise max par carte, nombre d'enchères par passage. Les cartes gagnées sont remises en vente automatiquement (d'abord à ×2 le prix payé, jamais sous +20 %) et le bénéfice est suivi.

La requête d'enchère du site n'a pas encore pu être vérifiée sur un compte connecté : si le site répond qu'elle n'existe pas, la surenchère se met en pause toute seule et le panneau te prévient.

### Marché & ventes

Le bouton **📊 Marché & ventes** du panneau ouvre un tableau de bord : bonnes affaires en cours (prix à payer, valeur moyenne, marge, fin, lien direct vers l'enchère), tes enchères en cours, les gains, le taux de vente et la prime obtenue grâce aux enchères, l'historique et les cartes invendables.

### Ce qui n'est jamais défaussé ni vendu

- les cartes en favori (étoile),
- les cartes **que tu as achetées aux enchères**,
- les cartes brillantes (shiny),
- les cartes engagées dans un échange,
- les cartes portant une étiquette « garder » sur le site,
- les cartes dont le prix n'est pas encore connu (mode valeur).

### Sur le site

Sur ta page **Collection**, chaque carte affiche son prix moyen du marché (« ≈ 56 W », vert = à vendre, gris = sans valeur), et un encart résume la valeur de la collection, ton solde et ton **capital total**. Le panneau de l'extension montre le capital, sa courbe, les stats du jour et tes cartes les plus précieuses.

### Vérification humaine

Quand le site affiche « Vérification rapide — Je ne suis pas un robot », l'extension **ne la remplit jamais à ta place** (c'est un contrôle anti-bot). Elle te prévient par une notification ; tu coches et cliques sur « Continuer » sur la page Paquets, et elle reprend l'ouverture des paquets immédiatement.

### Comment ça marche

L'extension envoie **les mêmes requêtes que l'interface du site** quand tu cliques toi-même, depuis l'arrière-plan (aucun onglet ne s'ouvre ; repli automatique sur un petit onglet épinglé si besoin) :

| Action | Requête |
|---|---|
| Lire la collection | `GET /api/my-collection?sort=rarity&page=N&stats=0` |
| Ouvrir un paquet | `POST /api/packs/open` |
| Défausser | `POST /api/user-cards/bulk-discard` `{card_ids}` |
| Emplacements d'enchère | `GET /api/marketplace/mine` |
| Prix moyen | `GET /api/marketplace/cards/:id/sales?scope=summary` |
| Créer une enchère | `POST /api/marketplace` `{card_id, base_amount, duration_minutes}` |
| Mes ventes / enchères / gagnées / historique | `GET /api/marketplace?page=1&limit=1&mine=1` |
| Enchères en cours (analyse) | `GET /api/marketplace?sort=ending_soon` ou `price_asc`, `&rarity=…` |

Le site est lent et renvoie souvent des erreurs temporaires (404, 500, « 525 SSL handshake failed ») : chaque requête est relancée avec un délai croissant, et une création d'enchère n'est **jamais** rejouée sans avoir d'abord vérifié qu'elle n'a pas déjà été créée.

### Installation

1. Télécharge / clone ce dépôt.
2. Ouvre `chrome://extensions`, active le **Mode développeur**.
3. **Charger l'extension non empaquetée** → sélectionne le dossier.
4. Sois connecté à WikiMasters dans Chrome.

Mise à jour : remplace les fichiers puis clique sur ↻ sur la carte de l'extension. Les nouveaux réglages recommandés sont appliqués une fois automatiquement ; le reste de tes réglages est conservé.

### Tests

Testé de bout en bout dans un vrai Chromium avec l'extension chargée, contre une copie simulée du site (mêmes requêtes, erreurs aléatoires, vérification humaine) : ouverture des paquets, estimation, défausse selon la valeur, enchères avec relances, protection des cartes achetées/favorites/étiquetées, reprise après vérification, étiquettes de prix, panneau et réglages. Les lectures (collection, prix, emplacements) ont aussi été vérifiées sur le vrai site.

Point non vérifiable sans achat réel : le format exact de l'historique des ventes utilisé pour repérer les cartes achetées. Si une carte achetée n'est pas reconnue, mets-lui une étoile ou une étiquette « garder ».

### Structure

```
manifest.json   déclaration (Manifest V3)
common.js       constantes, réglages par défaut, migrations
engine.js       logique métier (requêtes, relances, règles de décision, prix)
background.js   service worker : alarmes, file de tâches, fond / onglet, journal, stats
content.js      étiquettes de prix, vérification humaine, achats, exécution en onglet
popup.*         panneau
options.*       réglages (enregistrement automatique)
ui.css          styles partagés
```

### Méthode de travail

Projet mené seul, avec l'assistance d'outils d'IA pour l'écriture du code. Je définis le besoin, les règles métier et l'architecture, je teste, je corrige et je gère la mise en ligne et les utilisateurs.

### Ce qui n'est pas dans ce dépôt

Ce dépôt est une copie publique et nettoyée du projet. Il ne contient aucune clé, aucun mot de passe et aucune donnée d'utilisateur. L'historique de développement est resté dans le dépôt privé d'origine, c'est pourquoi il n'y a ici que peu de commits.

### Licence

MIT, voir [LICENSE](LICENSE). Istvan Lopez.
