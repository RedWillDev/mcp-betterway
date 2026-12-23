# MCP Betterway

Agrégateur MCP indépendant du client : un seul point d'accès pour connecter, découvrir, sélectionner et gouverner de nombreux outils MCP, sans charger systématiquement toutes leurs descriptions dans le contexte du modèle.

> **État : phase de conception (23 décembre 2026).** Ce dépôt recueille les travaux d'architecture et les décisions de conception. Le gateway, les adaptateurs, la sandbox et le Code Mode ne sont pas encore implémentés. Les exemples de configuration et d'API sont des propositions, pas des interfaces fonctionnelles.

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
- [Sandbox et modèle de sécurité](docs/sandbox.md)
- [Feuille de route et critères d'acceptation](docs/roadmap.md)
- [Protocole de benchmark comparatif](docs/benchmark.md)
- [Instructions de contribution pour les agents](AGENTS.md)

## Choix proposés

TypeScript / Node.js (version LTS compatible à confirmer), SDK MCP officiel, SQLite et FTS5, adaptateurs de fournisseurs et runtime d'exécution séparé. Docker est une piste de prototypage et non une garantie d'isolation de production.

Les choix sont révisables en fonction des mesures. Aucune clé API, configuration personnelle ni donnée privée ne doit être commise dans ce dépôt public.
