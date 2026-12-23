# MCP Betterway

Agrégateur MCP indépendant du client : un seul point d'accès pour connecter, découvrir, sélectionner et gouverner de nombreux outils MCP, sans charger systématiquement toutes leurs descriptions dans le contexte du modèle.

> **État : MVP (phases 0–3).** Registre SQLite/FTS5, connexions MCP stdio et Streamable HTTP, découverte et surfaces native/discovery, profils, quotas et approbations opérateur. Les tests utilisent des serveurs MCP de démonstration locaux. Le Code Mode serveur reste prévu pour une phase ultérieure.

## Installer et tester

Node.js 24.15.0 ou supérieur (branche LTS 24) est recommandé. Depuis la racine du dépôt :

```bash
npm ci
npm run typecheck
npm run lint
npm test
npm run demo
npm run benchmark
```

La démonstration du noyau utilise des adaptateurs locaux. Les tests d'intégration démarrent de véritables serveurs MCP de test (`alpha`, `beta`) et vérifient les transports, la validation Ajv et les refus.

## Utiliser le gateway

En stdio, configurer le client avec `node` comme commande et `src/main.ts --config config.example.json --profile developer --mode discovery` comme arguments, depuis la racine du dépôt. Choisir `--mode native` pour la liste MCP standard. Le profil est choisi par l'opérateur qui lance le processus. Les effets sensibles sont refusés en stdio.

En HTTP, copier `config.example.json` vers `config.local.json`, ajouter `tokenEnv` à chaque profil utilisé (par exemple `BETTERWAY_DEV_TOKEN`) et définir ces variables d'environnement avec des secrets aléatoires uniques d'au moins 24 caractères. Pour les approbations, définir aussi `http.adminTokenEnv` et son secret distinct.

```bash
node src/main.ts --config config.local.json --http
```

Configurer le client Streamable HTTP sur `http://127.0.0.1:8765/mcp/discovery` ou `/mcp/native` avec l'en-tête `Authorization: Bearer <secret-du-profil>`. Les routes opérateur `/admin/health`, `/admin/audit` et `/admin/approvals` exigent le secret opérateur. Pour approuver une demande, envoyer `POST /admin/approvals/<id>/approve` sans corps, puis relancer le même appel. `/deny` permet de refuser. Les autorisations sont limitées au profil, à l'outil, au schéma et aux arguments exacts et ne sont utilisables qu'une fois.

Pour connecter vos serveurs, configurer `servers` avec `transport: "stdio"`, `command`, `args` et éventuellement `envFrom`, ou `transport: "http"`, `url` et éventuellement `tokenEnv`. Les règles `tools` accordent explicitement les groupes, tags, effets et visibilité directe de chaque identifiant `serveur:outil`. Un outil sans règle approuvée reste inaccessible.

Le HTTP entrant écoute uniquement sur loopback. Un jeton correspond à un profil et ses quotas partagés. Utiliser un profil distinct par identité. Les approbations et l'audit sont bornés et conservés en mémoire. Le validateur refuse les schémas non pris en charge, notamment les expressions régulières et références externes. Le MVP a été testé avec des fixtures locales, sans validation de fournisseurs tiers ni déploiement public.

## Architecture retenue

- **Outils directs** : un noyau réduit de fonctions utiles et accessibles immédiatement.
- **Profils spécialisés** : groupes d'outils et permissions par rôle d'agent.
- **Découverte dynamique** : recherche et chargement de schémas à la demande.
- **Outils universels** : adaptateurs entre fournisseurs fonctionnellement équivalents, sans perdre leurs capacités spécifiques.
- **Code Mode optionnel** : natif chez le client lorsqu'il est adapté, ou exécuté dans un runtime isolé fourni par le gateway.
- **Gouvernance commune** : authentification, autorisation par appel, quotas, confirmations, audit et gestion des secrets.

Les deux surfaces MVP partagent les mêmes politiques et le même registre. Une troisième est prévue :

| Surface proposée | Utilité |
| --- | --- |
| `/mcp/native` | Présenter les outils normaux à un client MCP, avec sa découverte ou son Code Mode natif. |
| `/mcp/discovery` | Fournir les outils directs et la découverte sur demande. |
| `/mcp/codemode` (ultérieur) | Fournir un Code Mode serveur en option, sans dépendance au runtime natif du client. |

L'objectif est de **ne pas imbriquer inutilement deux Code Modes** et de ne pas faire passer les permissions par de simples instructions au modèle.

## Documentation

- [Architecture hybride et registre](docs/architecture.md)
- [Décision : Code Mode client ou agrégateur](docs/adr/0001-code-mode.md)
- [Décision : fork, réutilisation ou développement propre](docs/adr/0002-build-or-reuse.md)
- [Sandbox et modèle de sécurité](docs/sandbox.md)
- [Feuille de route et critères d'acceptation](docs/roadmap.md)
- [Protocole de benchmark comparatif](docs/benchmark.md)
- [Instructions de contribution pour les agents](AGENTS.md)
- [Environnement de développement Docker](docs/development-container.md)

## Choix proposés

TypeScript / Node.js 24 LTS (24.15.0 testé), SQLite et FTS5, SDK MCP officiel v2 et Ajv. Les adaptateurs universels et le runtime d'exécution séparé appartiennent aux phases suivantes. Rust pourra être évalué après mesure des besoins de performance.

Les choix sont révisables en fonction des mesures. Aucune clé API, configuration personnelle ni donnée privée ne doit être commise dans ce dépôt public.
