# Architecture hybride MCP Betterway

Statut : architecture cible. Le MVP implémente le noyau `src/core/`, les transports `src/mcp/` et les profils authentifiés. La phase 4 ajoute la recherche web universelle, la phase 5 le broker et le runtime Code Mode expérimental opt-in, et la phase 6 le dashboard et l'observabilité locale.

## Objectifs

- Un point d'entrée MCP pour de nombreux serveurs MCP et adaptateurs.
- Éviter la consommation systématique de tokens par les descriptions et les résultats inutiles.
- Donner aux clients le choix du mode d'accès, sans changement de politiques de sécurité.
- Conserver les fonctionnalités originales d'un fournisseur et faciliter leur découverte.
- Rendre les décisions du routeur explicables et mesurables.

## Flux

```mermaid
flowchart TD
  C[Hermes / Codex / OpenCode / autre client]
  C --> N[Native]
  C --> D[Discovery]
  C --> E[Code Mode optionnel]
  N --> G[Gateway MCP]
  D --> G
  E --> X[Runtime isolé]
  X --> G
  G --> P[Autorisation et validation par appel]
  P --> R[Registre et routeur]
  R --> A[Adaptateurs MCP ou fournisseurs]
  A --> S[Serveurs MCP et API]
  P --> L[Audit expurgé]
```

Le gateway maintient ses connexions MCP amont, découvre les outils par les méthodes standard `tools/list` et appelle les outils par `tools/call`. Lorsque le serveur signale une modification de son catalogue via `notifications/tools/list_changed`, invalider le cache concerné et synchroniser le registre. Sinon, prévoir un rafraîchissement périodique avec backoff.

## Les cinq couches

### 1. Noyau directement accessible

Un petit ensemble par session (hypothèse initiale : 10 à 20, ajuster selon fréquence et coût en tokens). Trois opérations de découverte proposées :

- `search_tools(query, limit?, filters?)` : candidats autorisés, identifiants stables, description courte et raison du score.
- `get_tool_schema(id)` : schéma exact et capacités d'un outil autorisé.
- `call_tool(id, arguments)` : appel d'un outil découvert, validation et politique identiques à un appel direct.

Ne pas prétendre qu'un client peut automatiquement ajouter un nouveau schéma à ses outils natifs. Si le client prend en charge la découverte native, utiliser cette capacité avec la surface native.

### 2. Profils par agent

Un profil représente des capacités et des autorisations, pas simplement un prompt.

```yaml
profiles:
  researcher:
    groups: [core, web_search, documentation]
    effects: [read]
  developer:
    groups: [core, filesystem, github, tests]
    effects: [read, write]
    approval_required: [destructive, external_write]
  roblox:
    groups: [core, roblox_studio]
    effects: [read, write]
    approval_required: [destructive]
```

Le profil actif découle de l'identité authentifiée et de la politique configurée par l'administrateur. Une requête ou un agent ne peut pas s'attribuer un profil supérieur. Aucun droit n'est accordé par une simple annotation déclarée par un serveur.

### 3. Registre et recherche progressive

Catalogue proposé :

- serveur, transport, namespace, état, version et horodatage du dernier rafraîchissement ;
- ID stable (namespace serveur + nom original), description, schémas d'entrée/sortie, groupes ;
- métadonnées déclarées par l'amont, classification administrateur, coût/latence observés, fournisseur ;
- appartenance au profil et règles de disponibilité/approbation (dans une couche de politique distincte).

Indexation initiale avec SQLite FTS5 (recherche lexicale et noms exacts). Ajout ultérieur d'embeddings pour la recherche sémantique et d'un classement combiné. Filtrer par autorisations avant de rechercher/retourner les outils. Les signaux de popularité ou fiabilité n'accordent aucun droit. Les outils indisponibles sont étiquetés ou exclus du routage selon le contexte.

### 4. Code Mode (optionnel)

Prévoir trois surfaces indépendantes, sans exécutions imbriquées automatiques :

| Surface | Exposition |
| --- | --- |
| /mcp/native | Outils MCP ordinaires autorisés ; découverte et Code Mode propres au client. |
| /mcp/discovery | Noyau direct et recherche progressive. |
| /mcp/codemode | Recherche et exécution de scripts dans un runtime QuickJS/Wasm isolé dans Docker, avec noyau direct autorisé. |

En mode serveur, le script appelle un objet `tools` à capacités limitées fourni par le broker TypeScript. Le runner QuickJS/Wasm ne reçoit ni credentials ni transport amont brut. Le broker valide et autorise chaque opération avec le gateway du profil. Le script peut utiliser des boucles, agrégations et appels parallèles bornés et renvoie la valeur JSON sélectionnée. Voir [Code Mode](codemode.md).

Voir [ADR 0001](adr/0001-code-mode.md) et [sandbox](sandbox.md).

### 5. Fournisseurs universels

`universal.web_search({query, limit, provider:"auto"})` implémente la première capacité commune. Les adaptateurs Exa et Purili traduisent les arguments vers leurs schémas MCP respectifs et normalisent titres, URLs et extraits. Le routeur dépend du gateway du profil ; chaque tentative utilise sa politique, son validateur, son quota et son audit. Les outils natifs restent disponibles selon les grants. Voir [contrat de recherche web](web-search.md).

Pistes de familles : recherche web, extraction URL, conversion de documents, synthèse vocale, génération d'image, recherche vectorielle.

Le choix d'un fournisseur dépend des autorisations, de la préférence explicite de l'utilisateur, des exigences de confidentialité, de ses capacités, de sa disponibilité, de la latence et des coûts mesurés. Pas de fallback silencieux vers un fournisseur non approuvé. Pas de retry ni de bascule d'une opération d'écriture sans garantie d'idempotence ou confirmation adéquate.

## Sécurité et observabilité transversales

Le même pipeline s'applique à tous les modes :
identité -> autorisation -> validation du schéma et des limites -> confirmation éventuelle -> quotas -> appel -> normalisation et audit expurgé.

Instrumenter latence, volumes, erreurs, cache, taille de schéma, coût de contexte mesuré et taux de succès par mode. Logs et traces ne contiennent pas de secrets ni de payloads sensibles par défaut.

## Stack proposée (à confirmer par un prototype)

- TypeScript, Node.js LTS, SDK MCP officiel.
- SQLite + FTS5 pour registre et découverte initiale ; embeddings optionnels.
- Gateway HTTP Streamable HTTP et/ou stdio selon les besoins. Évaluer Fastify sans imposer un framework non nécessaire.
- Adapters de fournisseurs et profils déclaratifs.
- Vitest ou runner de tests natif ; Docker durci pour prototype du runtime serveur, avec isolation de production évaluée séparément.
- Interface d'administration statique HTML/CSS/JavaScript desservie par le serveur HTTP local. Les API restent protégées par le jeton opérateur et le navigateur est testé avec Playwright/Chromium. Voir [administration](administration.md).
- Accélérateur Rust/Wasm optionnel, sans dépendance externe ni import du host, pour les percentiles, les quotas, le contrôle des réponses MCP, le classement des grands catalogues et le budget des références de schémas. Chaque profil dispose de son état de quota indépendant. SQLite/FTS5 présélectionne les outils autorisés et Ajv valide les données. Voir [accélération progressive](rust.md), [transport et routage](transport-rust.md) et [catalogue et schémas](catalog-rust.md).

Arborescence cible, non implémentée à ce stade :

```text
src/
  gateway/
  mcp-client/
  registry/
  discovery/
  router/
  profiles/
  universal-tools/
  adapters/
  code-mode/
  sandbox/
  security/
  telemetry/
config/
tests/
dashboard/
data/
```

## Références

- [MCP — Tools](https://modelcontextprotocol.io/specification/2025-11-25/server/tools)
- [MCP — Client best practices / programmatic tool calling](https://github.com/modelcontextprotocol/modelcontextprotocol/blob/main/docs/docs/2026-07-28/develop/clients/client-best-practices.mdx)
- [Cloudflare — MCP server portals](https://developers.cloudflare.com/agents/model-context-protocol/cloudflare/mcp-portal/)
