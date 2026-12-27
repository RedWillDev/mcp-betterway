# MCP Betterway

Agrégateur MCP indépendant du client : un seul point d'accès pour connecter, découvrir, sélectionner et gouverner de nombreux outils MCP, sans charger systématiquement toutes leurs descriptions dans le contexte du modèle.

> **Version 1.5.7 — gateway local stable.** Outils, ressources et prompts MCP par profil, OAuth fournisseurs, stdio et Streamable HTTP, découverte, approbations, recherche universelle, dashboard avec historique SQLite, Prometheus et OpenTelemetry. Accélérateur Rust/Wasm optionnel. Code Mode serveur expérimental et opt-in.

## Installer et tester

Pour Docker Desktop, utiliser [l’image préconstruite et le fichier Compose](docs/installation.md#installation-avec-docker).

Suivre le [tutoriel d’installation et de connexion à Codex](docs/installation.md) pour vérifier un premier appel local et consulter les limites de Gmail.

Node.js 24.15.0 ou supérieur (branche LTS 24) est recommandé. Depuis la racine du dépôt :

```bash
npm ci
npm run typecheck
npm run lint
npm test
npm run demo
npm run benchmark
npm run test:load
```

La démonstration du noyau utilise des adaptateurs locaux. Les tests d'intégration démarrent de véritables serveurs MCP de test (`alpha`, `beta`) et vérifient les transports, la validation Ajv et les refus.

## Accélérateur Rust

Optionnel et activé automatiquement quand `dist/betterway_accelerator.wasm` est présent. Télécharger l'artefact et son SHA-256 depuis la release correspondante ou le construire avec Docker :

```bash
npm run build:rust
npm run benchmark:rust
npm run benchmark:transport
npm run benchmark:catalog
npm run test:load:high
```

Le mode opérateur `BETTERWAY_ACCELERATOR=rust` exige le module. `BETTERWAY_ACCELERATOR=typescript` sélectionne le moteur JavaScript. La v1.5.7 utilise l'ABI 3. Voir les [mesures catalogue et schémas](docs/catalog-rust.md) et la [documentation Rust](docs/rust.md) pour la vérification d'intégrité.

## Utiliser le gateway

En stdio, configurer le client avec `node` comme commande et `src/main.ts --config config.example.json --profile developer --mode discovery` comme arguments, depuis la racine du dépôt. Choisir `--mode native` pour la liste MCP standard. Le profil est choisi par l'opérateur qui lance le processus. Les effets sensibles sont refusés en stdio.

En HTTP, copier `config.example.json` vers `config.local.json`, ajouter `tokenEnv` à chaque profil utilisé (par exemple `BETTERWAY_DEV_TOKEN`) et définir ces variables d'environnement avec des secrets aléatoires uniques d'au moins 24 caractères. Pour les approbations, définir aussi `http.adminTokenEnv` et son secret distinct.

```bash
node src/main.ts --config config.local.json --http
```

Configurer le client Streamable HTTP sur `http://127.0.0.1:8765/mcp/discovery` ou `/mcp/native` avec l'en-tête `Authorization: Bearer <secret-du-profil>`. Les routes opérateur `/admin/health`, `/admin/audit` et `/admin/approvals` exigent le secret opérateur. Pour approuver une demande, envoyer `POST /admin/approvals/<id>/approve` sans corps, puis relancer le même appel. `/deny` permet de refuser. Les autorisations sont limitées au profil, à l'outil, au schéma et aux arguments exacts et ne sont utilisables qu'une fois.

Pour connecter vos serveurs, configurer `servers` avec `transport: "stdio"`, `command`, `args` et éventuellement `envFrom`, ou `transport: "http"`, `url` et éventuellement `tokenEnv`. Les règles `tools` accordent explicitement les groupes, tags, effets et visibilité directe de chaque identifiant `serveur:outil`. Un outil sans règle approuvée reste inaccessible.

Le HTTP entrant écoute uniquement sur loopback. Un jeton correspond à un profil et ses quotas partagés. Utiliser un profil distinct par identité. Les approbations restent en mémoire. Le validateur refuse les schémas non pris en charge, notamment les expressions régulières et références externes. Les tests du MVP utilisent des fixtures locales, et le test réseau de recherche web vérifie deux fournisseurs publics.

Pour les serveurs HTTP, `servers.<nom>.oauth` active le flux client credentials ou le code d'autorisation avec PKCE. Pour conserver l'historique du dashboard, définir `administration.historyFile`. Voir [OAuth et historique SQLite](docs/oauth-history.md).

## Ressources, prompts et télémétrie

Les règles `resources` et `prompts` nomment les profils autorisés. Activer `telemetry.prometheus` pour le scrape opérateur sur `/metrics` en HTTP et `telemetry.otlpEndpoint` pour les traces OTLP. Voir [configuration et tests](docs/content-telemetry.md).

## Dashboard d'administration

Le dashboard est disponible sur [http://127.0.0.1:8765/admin](http://127.0.0.1:8765/admin) lorsque Betterway est démarré en mode HTTP. Connectez-vous avec le jeton opérateur configuré par `http.adminTokenEnv`.

- Santé et catalogue paginé, groupes, profils et règles effectives.
- Historique expurgé, trafic HTTP par surface, latences p50/p95, coûts estimés et incidents upstream.
- Recommandations de visibilité pour les outils de lecture fréquemment utilisés et approbations opérateur.
- Rétention et expiration des identifiants configurables. Historique en mémoire par défaut ou dans SQLite avec `administration.historyFile`.

Voir le [guide opérateur](docs/administration.md) pour la configuration, les tests Chromium et les mesures de charge.

## Recherche web universelle

Le fichier [config.web-search.example.json](config.web-search.example.json) active deux fournisseurs MCP publics en lecture seule. Le client peut lancer Betterway depuis la racine du dépôt avec :

```bash
node src/main.ts --config config.web-search.example.json --profile researcher --mode discovery
```

Les deux surfaces MCP exposent `universal.web_search` pour les profils possédant au moins un grant de lecture sur un fournisseur configuré.

```json
{"query":"Node.js SQLite documentation","limit":3,"provider":"auto"}
```

Chaque résultat contient un titre, une URL et un extrait. Le retour identifie le fournisseur, l'outil d'origine, la raison de sélection et les tentatives avec durée et coût estimé. `provider` peut aussi sélectionner explicitement `exa` ou `purili`. Les outils spécifiques restent accessibles selon la politique du profil.

Le routage automatique privilégie les coûts estimés renseignés dans la configuration (microdollars USD par appel), puis l'ordre de déclaration. Le fallback est désactivé par défaut. Si l'opérateur l'active, une requête `auto` peut être transmise à un second fournisseur de lecture autorisé après un échec au premier. Le quota s'applique à chaque appel amont. Utiliser des requêtes publiques avec cet exemple, car les fournisseurs reçoivent le texte recherché.

Le test réseau volontaire `npm run test:live` exécute deux recherches réelles et un appel spécifique Purili. Les tests CI ordinaires utilisent des fixtures locales indépendantes des services tiers. Voir [contrat et résultats phase 4](docs/web-search.md).

## Code Mode serveur expérimental

Construire l'image Docker isolée depuis la racine du dépôt (`sandbox` est son unique contexte de build).

```bash
docker build -t betterway-codemode:local sandbox
docker image inspect betterway-codemode:local --format '{{.Id}}'
```

Ajouter le bloc `codeMode` à `config.local.json` avec l'identifiant `sha256:…` exact renvoyé par Docker et les profils explicitement autorisés.

```json
{"codeMode":{"image":"sha256:<identifiant-de-l-image>","profiles":["developer"]}}
```

Lancer le client MCP stdio avec `node src/main.ts --config config.local.json --profile developer --mode codemode`. En HTTP, utiliser `/mcp/codemode` avec le jeton du profil autorisé. L'outil `execute_code` accepte un corps de fonction JavaScript asynchrone et renvoie la valeur JSON sélectionnée par le script.

Pour tester, définir `BETTERWAY_SANDBOX_IMAGE` avec le même identifiant puis lancer `npm run test:codemode` et `npm run benchmark:codemode`. Le runtime passe par QuickJS/Wasm et un conteneur éphémère durci. Cette version est destinée aux installations locales expérimentales. Les modèles de menace, limites, exemples et résultats sont détaillés dans [Code Mode](docs/codemode.md) et [sandbox](docs/sandbox.md).

## Architecture retenue

- **Outils directs** : un noyau réduit de fonctions utiles et accessibles immédiatement.
- **Profils spécialisés** : groupes d'outils et permissions par rôle d'agent.
- **Découverte dynamique** : recherche et chargement de schémas à la demande.
- **Outils universels** : adaptateurs entre fournisseurs fonctionnellement équivalents, sans perdre leurs capacités spécifiques.
- **Code Mode optionnel** : natif chez le client lorsqu'il est adapté, ou exécuté dans un runtime isolé fourni par le gateway.
- **Gouvernance commune** : authentification, autorisation par appel, quotas, confirmations, audit et gestion des secrets.

Les trois surfaces partagent les mêmes politiques et le même registre.

| Surface | Utilité |
| --- | --- |
| `/mcp/native` | Présenter les outils normaux à un client MCP, avec sa découverte ou son Code Mode natif. |
| `/mcp/discovery` | Fournir les outils directs et la découverte sur demande. |
| `/mcp/codemode` (expérimental, opt-in) | Fournir un Code Mode serveur isolé, sans dépendance au runtime natif du client. |

L'objectif est de **ne pas imbriquer inutilement deux Code Modes** et de ne pas faire passer les permissions par de simples instructions au modèle.

## Documentation

- [Installation, Codex et Gmail](docs/installation.md)
- [Critères de validation de la v1.6.0](docs/release-1.6.md)
- [Compatibilité clients MCP (v1.0.0)](docs/compatibility.md)
- [Audit de sécurité de la release](docs/security-audit.md)
- [Politique de sécurité](SECURITY.md)
- [Historique des versions](CHANGELOG.md)

- [Architecture hybride et registre](docs/architecture.md)
- [Décision : Code Mode client ou agrégateur](docs/adr/0001-code-mode.md)
- [Décision : fork, réutilisation ou développement propre](docs/adr/0002-build-or-reuse.md)
- [Sandbox et modèle de sécurité](docs/sandbox.md)
- [Feuille de route et critères d'acceptation](docs/roadmap.md)
- [Protocole de benchmark comparatif](docs/benchmark.md)
- [Instructions de contribution pour les agents](AGENTS.md)
- [Environnement de développement Docker](docs/development-container.md)

## Choix proposés

TypeScript / Node.js 24 LTS (24.15.0 testé), SQLite et FTS5, SDK MCP officiel v2 et Ajv. Les adaptateurs universels et le broker Code Mode réutilisent ce noyau. Le runner isolé utilise JavaScript et QuickJS/Wasm dans Docker. Rust/Wasm accélère les opérations bornées de métriques, de quotas, de transport, de classement et de contrôle des références lorsque l'artefact est installé.

Les choix sont révisables en fonction des mesures. Aucune clé API, configuration personnelle ni donnée privée ne doit être commise dans ce dépôt public.
