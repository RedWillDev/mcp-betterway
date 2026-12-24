# Transport et routage Rust — v1.2.0

Les mesures et limites de ce document concernent la v1.2.0. Les extensions de l'ABI 3 sont décrites dans [catalogue et schémas](catalog-rust.md).

## Architecture et activation

Le gateway continue d'utiliser les transports stdio et Streamable HTTP du SDK MCP officiel. Rust/Wasm intervient dans deux composants du chemin d'appel, après les mesures de la v1.1.0 :

- **Admission du routage** : chaque `Gateway` dont le quota est d'au moins 128 appels instancie un état Wasm indépendant. Une file bornée élimine les timestamps expirés en tête en temps amorti constant tant que l'horloge est ordonnée. Si elle recule, le filtrage intégral conserve la sémantique historique. La vérification du quota précède toujours la concurrence et les approbations, son enregistrement intervient après autorisation. Le compteur de concurrence reste lié à la durée réelle de l'opération amont, y compris après annulation.
- **Codec des réponses transport** : après validation SDK et suppression des métadonnées protocole, `McpWireResult` sérialise une fois le contenu MCP, vérifie les limites, puis matérialise le JSON une fois. Le scanner Rust reçoit les octets UTF-8 lorsque le texte sérialisé atteint 16 384 unités UTF-16. Il respecte les chaînes échappées, borne le contenu à 256 Kio et la profondeur à 64. `JSON.parse` contrôle la syntaxe. Les adaptateurs locaux qui retournent des objets utilisent toujours la validation récursive du gateway.
- La requête SQLite de résolution exacte du registre est préparée une seule fois. La lecture se fait toujours sur le catalogue courant, y compris lors de la comparaison des schémas validés avant dispatch.

La configuration `BETTERWAY_ACCELERATOR=rust` exige le Wasm de la release. `auto` le charge quand il est présent. `typescript` utilise l'implémentation de repli. La v1.2.0 introduit l'ABI 2 : remplacer l'artefact v1.1.0 ou reconstruire avec `npm run build:rust`. Aucun serveur supplémentaire ou changement de port n'est nécessaire.

## Mesures de charge

Windows, Node.js 24.15.0, Rust 1.93.0. `npm run test:load:high` lance 32 clients Streamable HTTP, moitié native et moitié discovery, sur deux MCP de test réels (500 outils chacun, un upstream stdio et un upstream Streamable HTTP). Chaque client effectue 250 appels avec un délai amont synthétique de 2 ms. Dix pour cent des appels retournent un texte multioctet/échappé d'environ 64 Ko avant sérialisation. Les résultats exacts sont vérifiés par le client. Le test vérifie aussi l'audit, les quotas, la saturation et la récupération.

Trois essais par condition, exécution locale séquentielle. La v1.1.0 a été mesurée dans un worktree détaché avec le même harnais et la même fixture que la v1.2.0. Les essais v1.2.0 ont alterné les moteurs. Chaque cellule ci-dessous est la médiane des trois mesures indépendantes.

| Condition | Appels réussis | Débit (appels/s) | p50 (ms) | p95 (ms) |
| --- | ---: | ---: | ---: | ---: |
| v1.1.0 (référence) | 24 000 / 24 000 | 552,92 | 57,624 | 76,763 |
| v1.2.0 TypeScript | 24 000 / 24 000 | 589,79 | 53,407 | 71,945 |
| v1.2.0 Rust/Wasm | 24 000 / 24 000 | 613,77 | 50,882 | 68,525 |

Le gain de débit de la release avec Rust est de 11,0 % par rapport à la référence et de 4,1 % par rapport à la v1.2.0 avec le repli TypeScript. Le p95 diminue respectivement de 10,7 % et 4,8 %. Le transport mélange réseau loopback, traitement SDK, processus stdio et attente amont. Ces mesures locales incluent le coût de transfert Wasm et ne quantifient pas un gain avec des fournisseurs distants ou une inférence LLM.

Les mesures de résolution exacte de l'alias dans le même harnais montrent un p50 médian d'environ 0,086 ms en v1.1.0 et 0,038 ms en v1.2.0 Rust. Cette amélioration provient de la requête préparée SQLite.

## Microbenchmarks reproductibles

```bash
npm run build:rust
npm run benchmark:transport
npm run test:load:high
```

`benchmark:transport` prend la médiane de trois blocs alternés, cinq répétitions pour une série de quotas et cent pour chaque codec. Un et dix échauffements sont effectués respectivement. Les temps comprennent l'instanciation du quota ou la copie, le contrôle et l'effacement du buffer Wasm. Le chemin historique reproduit la double sérialisation et l'inspection récursive de la v1.1.0.

| Composant | Série ou taille | Référence TS (ms) | v1.2.0 TS (ms) | v1.2.0 Rust (ms) |
| --- | ---: | ---: | ---: | ---: |
| Quota, 1 000 admissions | 1 000 appels | 5,39220 | 5,39220 | 0,12892 |
| Quota, 10 000 admissions | 10 000 appels | 218,32852 | 218,32852 | 0,58168 |
| Contrôle du JSON | 59 963 octets | — | 0,27649 | 0,16487 |
| Contrôle du JSON | 181 963 octets | — | 0,56653 | 0,48895 |
| Codec complet | 59 963 octets | 1,51252 | 0,77245 | 0,75136 |
| Codec complet | 181 963 octets | 4,66168 | 2,37999 | 2,21625 |

Le quota Rust est jusqu'à 375× plus rapide sur cette fenêtre saturée que la filtration répétée historique. Le contrôle des réponses de 60 Ko est 1,68× plus rapide en Rust que le scanner TypeScript. Pour le codec de 182 Ko, le gain est 2,10× par rapport au chemin historique et 1,07× par rapport au codec TypeScript optimisé. Les petits résultats restent sur le chemin TypeScript, car les premiers essais sur environ 6 Ko n'ont pas montré de gain de décodage complet avec Rust. Les mesures retenues `benchmark:transport` utilisent le seuil définitif de 16 384 unités UTF-16.

## Sécurité et compatibilité

- Rust ne décide pas de la visibilité des outils, des identités, des permissions, de la sélection du fournisseur universel ou des approbations. Le pipeline TypeScript garde les grants, la validation des schémas, le contrôle de changement de catalogue et l'audit. Les quotas restent partagés par les modes native, discovery et Code Mode d'un profil.
- Instances Wasm de quota distinctes, chacune bornée à 10 000 timestamps et 4 Mio de mémoire linéaire. Les horloges non monotones, les bornes exactes de fenêtre, l'isolation, les refus et les récupérations sont testés. Les profils et les limites sont issus de la configuration opérateur.
- Le module transport de confiance reçoit les résultats MCP sérialisés, sans accès aux variables d'environnement ni aux capacités réseau/hôte. Le buffer Wasm de 256 Kio reçoit ces octets pour contrôle, puis les octets écrits sont effacés en cas de succès ou de rejet. Les résultats peuvent contenir des données sensibles et restent soumis à la gestion mémoire normale du processus. Les tests couvrent les échappements, UTF-8 multioctet, profondeur, taille exacte, effacement du scratch et réponses HTTP réelles excessives.
- Aucun import hôte ni dépendance Cargo externe. L'artefact est construit avec l'image Rust épinglée et compilé hors réseau, vérifié par `rustfmt`, Clippy, tests Cargo et la parité TypeScript/Wasm. La CI teste aussi les audits npm, Gitleaks, Trivy, les clients MCP, le sandbox Docker et Chromium. Le binaire de release est reconstruit avec SHA-256 identique au binaire testé.

Le runtime Code Mode expérimental conserve son isolation Docker/QuickJS et son modèle de menace. Le module Rust est une dépendance locale de confiance et utilise le moteur Wasm de Node.js. Voir [le modèle de sécurité Wasm](https://webassembly.org/docs/security/) et [l'audit de la v1.0.0](security-audit.md).
