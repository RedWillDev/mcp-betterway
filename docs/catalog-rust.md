# Recherche, indexation et schémas Rust — v1.3.0

## Fonctionnement

SQLite/FTS5 reste le registre transactionnel et le moteur lexical. Pour une recherche large, Rust/Wasm construit un index secondaire compact des champs de classement. Il réutilise la représentation UTF-8 préencodée au lieu de recopier les descriptions et les labels à chaque requête. Le module calcule les scores et sélectionne les premiers résultats. Le gateway conserve la normalisation JavaScript, l'ordre de départage, les filtres par serveur/groupe et la coupe des descriptions. SQLite fournit les identifiants accordés avant le classement et le host ne peut matérialiser que des positions de cette liste. Le score reste indépendant des outils non accordés.

L'index se construit à la demande à partir de 128 candidats et peut contenir jusqu'à 10 000 outils et 8 Mio de métadonnées encodées. Un instantané SQLite identique, vérifié par empreinte SHA-256 des lignes préparées, évite l'écriture et conserve l'index. Une modification transactionnelle invalide cet index. Avec un fichier SQLite partagé, `PRAGMA data_version` invalide le cache et désactive la réutilisation des empreintes après une écriture externe. Si l'index dépasse ses bornes ou si une lecture concurrente empêche de garantir sa cohérence, la requête utilise le chemin TypeScript.

Pour les schémas à références locales d'au moins 1 024 unités UTF-16, le gateway construit un graphe numérique des sous-schémas après vérification des mots-clés et résolution des pointeurs. Rust détecte les cycles, calcule la profondeur et comptabilise chaque développement, y compris les références partagées. Les bornes restent 32 niveaux, 1 024 nœuds développés et 64 Kio par schéma. Ajv assure la validation du méta-schéma, des arguments et des résultats, sur Draft 7 ou 2020-12 selon la déclaration. Le compilateur réutilise une instance Ajv par draft pour les schémas sans identifiant ni référence, avec purge après compilation et cache applicatif borné. Les schémas à références ou identifiants conservent une instance de compilation dédiée. [Gestion du cache Ajv](https://ajv.js.org/guide/managing-schemas.html)

La v1.3.0 utilise l'ABI 3. Reconstruire avec `npm run build:rust` ou installer l'artefact de la release v1.3.0 et vérifier son SHA-256. `BETTERWAY_ACCELERATOR=typescript` sélectionne le repli.

## Benchmarks

```bash
npm run build:rust
npm run benchmark:catalog
```

Windows, Node.js 24.15.0 et Rust 1.93.0. Médianes de trois processus par condition. La v1.2.0 a été exécutée dans un worktree détaché avec le même harnais. Les essais candidats alternent TypeScript et Rust. Le catalogue synthétique contient des descriptions en anglais et en français et des groupes et tags. Le profil de test a accès à 90 % des outils. Le temps à chaud est la médiane de cinq séries des cinq requêtes, dix résultats maximum. Le rafraîchissement identique est la médiane de cinq publications du même instantané. Le contrôle des schémas mesure 200 vérifications d'un schéma à références locales partagées. La compilation couvre 256 schémas distincts simples. Les vérifications de résultats sont incluses.

| Mesure locale | v1.2.0 (ms) | v1.3.0 TS (ms) | v1.3.0 Rust (ms) |
| --- | ---: | ---: | ---: |
| Recherche à chaud, 1 000 outils | 4,833 | 4,843 | 2,246 |
| Recherche à chaud, 10 000 outils | 46,808 | 47,890 | 24,905 |
| Rafraîchissement identique, 10 000 outils | 145,649 | 20,690 | 23,902 |
| Premier chargement SQLite, 10 000 outils | 100,801 | 123,750 | 115,815 |
| Première recherche, 10 000 outils | 63,337 | 62,075 | 127,076 |
| Contrôle de 200 schémas à références | 51,407 | 22,069 | 15,588 |
| Compilation et validation de 256 schémas simples | 2 281,440 | 193,283 | 187,272 |

Sur 10 000 outils, la recherche à chaud est 1,88× plus rapide et le rafraîchissement identique 6,09× plus rapide face à la v1.2.0. Le premier chargement calcule aussi l'empreinte, et la première recherche large inclut la construction de l'index Rust. Le contrôle des références est 3,30× plus rapide face à la v1.2.0 et 1,42× face au repli v1.3.0. Le gain de compilation des schémas simples provient de la réutilisation Ajv. Ces résultats portent sur le gateway local et sur les distributions du harnais.

## Sécurité et compatibilité

- Les nouvelles fonctions Rust reçoivent les métadonnées du registre ou des graphes d'entiers. Elles n'accèdent ni à l'environnement ni au réseau. Le module a un plafond de 16 Mio par instance et aucun import hôte. Les quotas, le codec transport et les métriques conservent leurs propres limites d'entrée.
- La CI couvre la parité des deux moteurs, les droits et filtres, Unicode, les changements de catalogue, le retrait d'outils, les cycles, les amplifications et l'isolation des compilations. Les tests MCP vérifient les transports, les clients, les refus et le Code Mode expérimental. Les contrôles npm, Gitleaks, Trivy, `rustfmt`, Clippy et Cargo précèdent la publication.
- Le module n'ajoute aucune dépendance Cargo. La CI du tag reconstruit l'artefact hors réseau à partir des sources, avec l'image de compilation épinglée, et vérifie l'empreinte du binaire testé avant publication.
