# MCP Betterway

Agrégateur MCP indépendant du client : un seul point d'accès pour connecter, découvrir, sélectionner et gouverner de nombreux outils MCP, sans charger systématiquement toutes leurs descriptions dans le contexte du modèle.

> **État : prototype local du noyau (23 décembre 2026).** Le registre SQLite/FTS5, les permissions explicites, la découverte et l'appel via des adaptateurs simulés sont implémentés et testés. Aucun transport MCP réel, serveur réseau, Code Mode ou sandbox serveur n'est encore fourni. Les chemins MCP ci-dessous restent des propositions.

## Tester le prototype

Node.js 24 est nécessaire (TypeScript exécuté nativement et `node:sqlite`). Aucune dépendance npm externe n'est requise pour le noyau actuel.

```bash
npm test
npm run demo
```

La démonstration utilise deux serveurs simulés (`alpha` et `beta`) et une politique administrateur locale. Elle montre la découverte filtrée, le schéma et l'appel d'un outil. Les opérations d'écriture échouent volontairement. Le validateur de démonstration ne prend en charge que le schéma exact des fixtures ; il ne valide pas les JSON Schemas de serveurs réels.

## Architecture retenue

- **Outils directs** : un noyau réduit de fonctions utiles et accessibles immédiatement.
- **Profils spécialisés** : groupes d'outils et permissions par rôle d'agent.
- **Découverte dynamique** : recherche et chargement de schémas à la demande.
- **Outils universels** : adaptateurs entre fournisseurs fonctionnellement équivalents, sans perdre leurs capacités spécifiques.
- **Code Mode optionnel** : natif chez le client lorsqu'il est adapté, ou exécuté dans un runtime isolé fourni par le gateway.
- **Gouvernance commune** : authentification, autorisation par appel, quotas, confirmations, audit et gestion des secrets.

Les trois surfaces d'accès envisagées partagent les mêmes politiques et le même registre :

| Surface proposée | Utilité |
| --- | --- |
| `/mcp/native` | Présenter les outils normaux à un client MCP, avec sa découverte ou son Code Mode natif. |
| `/mcp/discovery` | Fournir les outils directs et la découverte sur demande. |
| `/mcp/codemode` | Fournir un Code Mode serveur en option, sans dépendance au runtime natif du client. |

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

TypeScript / Node.js 24 LTS (24.15.0 testé), SQLite et FTS5 en service dans le prototype. Le SDK MCP officiel v2, les adaptateurs de fournisseurs et le runtime d'exécution séparé restent à intégrer. Docker est une piste de prototypage et non une garantie d'isolation de production.

Les choix sont révisables en fonction des mesures. Aucune clé API, configuration personnelle ni donnée privée ne doit être commise dans ce dépôt public.
