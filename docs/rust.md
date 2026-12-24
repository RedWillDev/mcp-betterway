# Accélération progressive — v1.1.0

Ce document conserve les résultats et le périmètre de la v1.1.0. Voir aussi les extensions [transport/routage v1.2.0](transport-rust.md) et [catalogue/schémas v1.3.0](catalog-rust.md). Utiliser l'artefact Wasm correspondant à la version du gateway.

## Installation

Le gateway TypeScript est autonome. Pour activer l'accélérateur Rust, lancer depuis la racine du dépôt avec Docker :

```bash
npm run build:rust
npm run benchmark:rust
```

Le build compile `rust/` pour `wasm32-unknown-unknown` avec Rust 1.93.0 et exporte `dist/betterway_accelerator.wasm`. La release GitHub distribue aussi ce fichier et son SHA-256. Télécharger les deux fichiers depuis la même release, vérifier l'empreinte, puis placer le fichier Wasm dans `dist/` du checkout correspondant. Sous Linux, exécuter `sha256sum -c betterway_accelerator.wasm.sha256` depuis le dossier contenant les deux fichiers. Sous PowerShell, comparer `Get-FileHash betterway_accelerator.wasm -Algorithm SHA256` à l'empreinte publiée.

`BETTERWAY_ACCELERATOR` permet à l'opérateur de choisir le moteur au démarrage :

- `auto` (défaut) charge le module local s'il est présent et utilise TypeScript en son absence.
- `rust` exige le module compatible. Une absence ou un artefact invalide fait échouer le démarrage.
- `typescript` utilise l'implémentation JavaScript.

Les séries de 128 à 10 000 durées finies et positives ou nulles sont accélérées. Les petites séries, les entrées hors bornes et les formats numériques atypiques suivent le calcul TypeScript. Les percentiles utilisent toujours le rang supérieur `ceil(n × p) - 1`. Le module ne modifie pas les données d'audit d'origine.

## Résultats locaux

Machine Windows, Node.js 24.15.0, Rust 1.93.0. `npm run benchmark:rust` alterne six blocs TypeScript/Rust, avec dix échauffements par bloc et 200 répétitions pour les percentiles ou 50 pour les agrégations. Les valeurs sont la médiane des trois temps moyens par moteur, transfert inclus. Les séries déterministes contiennent des durées dispersées, quatre outils, trois profils et une surface HTTP.

| Mesure | Échantillons | TypeScript (ms) | Rust/Wasm (ms) | Gain |
| --- | ---: | ---: | ---: | ---: |
| p50 et p95 | 128 | 0,01763 | 0,00416 | 4,24× |
| p50 et p95 | 1 000 | 0,17003 | 0,01710 | 9,94× |
| p50 et p95 | 10 000 | 2,25835 | 0,15716 | 14,37× |
| Agrégation audit complète | 1 000 | 0,62692 | 0,29049 | 2,16× |
| Agrégation audit complète | 10 000 | 7,37060 | 1,85291 | 3,98× |
| Agrégation HTTP complète | 1 000 | 0,27313 | 0,10645 | 2,57× |
| Agrégation HTTP complète | 10 000 | 3,22239 | 1,01479 | 3,18× |

Le moteur JavaScript de référence trie une seule fois les valeurs pour calculer les deux percentiles. Le moteur Rust sélectionne exactement les deux rangs sans tri complet. Les gains portent sur les calculs du dashboard et des API opérateur, hors transport, navigateur et inférence.

## Recherche et chemin critique MCP

Le profil CPU du test de charge met en évidence la recherche SQLite/FTS5, la matérialisation des lignes et leur classement. Un prototype Wasm a comparé le calcul de score de 1 000 puis 10 000 résumés, sur des descriptions synthétiques de 236 caractères, avec un ou seize termes. Après cinq échauffements, 30 répétitions par bloc et deux blocs par moteur, les médianes de temps moyens étaient approximativement 0,27 contre 1,58 ms pour 1 000 lignes et un terme, puis 2,64 contre 3,35 ms pour seize termes. Le transfert et la normalisation des chaînes annulent le gain du calcul natif. Le prototype de classement reste écarté de la release.

La requête FTS filtre les identifiants accordés avant la jointure vers les métadonnées. Le classement TypeScript normalise chaque champ une seule fois et évite les objets intermédiaires. Le test de charge local (`npm run test:load`) a mesuré 6,743 ms p50 / 7,248 ms p95 pour la recherche de référence v1.0.0, puis 5,992 ms / 6,537 ms sur le candidat v1.1.0, avec 1 000 outils et 100 répétitions. Les 1 000 appels HTTP/MCP ont réussi dans les deux cas (640 puis 718 appels/s, dix clients concurrents). Ces essais uniques sur une machine ne démontrent pas un gain de débit attribuable à Rust. Le transport et le routage demeurent gérés par le SDK MCP et le pipeline commun TypeScript.

## Sécurité et chaîne de construction

- Module Wasm de confiance construit depuis le dépôt, sans dépendance Cargo externe. Compilateur Docker épinglé par digest, compilation verrouillée hors réseau après installation de la toolchain.
- Le module ne reçoit que des durées numériques, sans identifiant de profil, argument, résultat, secret ou capacité MCP. La mémoire linéaire est limitée à 4 Mio et aucun import hôte n'est présent. L'ABI borne l'allocation à 10 000 valeurs; le code Rust utilise des opérations sûres de tableau et de sélection.
- Les tests vérifient les limites d'allocation Rust, l'absence d'import, la borne de mémoire Wasm, les égalités, l'ordre et les tailles limites, ainsi que l'égalité des agrégations audit/HTTP entre les deux moteurs. La CI valide également `rustfmt`, Clippy, les tests Cargo, les tests de sécurité et d'interopérabilité existants, et le mode de repli.
- La CI du tag reconstruit le module et exige la même empreinte SHA-256 que le build testé avant de le publier. Le fichier Wasm doit provenir du build local ou de la release de confiance qui correspond au code du gateway. L'opérateur dispose d'un mode de repli explicite.

Le module s'exécute dans le moteur WebAssembly de Node.js. Cet accélérateur est distinct du runtime Code Mode qui accueille des scripts non fiables dans QuickJS et Docker. Les permissions, quotas, approbations et validations restent centralisés dans le gateway.

Références : [cible Rust Wasm](https://doc.rust-lang.org/stable/rustc/platform-support/wasm32-unknown-unknown.html), [modèle de sécurité Wasm](https://webassembly.org/docs/security/).

## Suite

Profiler les transports et le broker sous charge prolongée, avec des upstreams locaux puis un RTT contrôlé. Tester un chemin Rust plus large seulement si les résultats démontrent un gain net après transfert et respectent les mêmes décisions de politique. La décision d'architecture est révisable en fonction de ces mesures.
