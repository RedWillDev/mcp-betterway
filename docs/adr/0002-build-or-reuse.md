# ADR 0002 — Fork, réutilisation de composants ou développement propre

Date : 2026-12-23
Statut : retenu pour le MVP, révisable après comparaison fonctionnelle.

## Recherche

| Projet | Intérêt | Limite pour notre objectif | Réutilisation envisagée |
| --- | --- | --- | --- |
| [IBM ContextForge](https://github.com/IBM/mcp-context-forge) (Apache-2.0) | Gateway, registre, UI, transports, plugins, politiques, observabilité | Plateforme étendue Python, runtime Rust optionnel ; un fork engage une architecture plus importante que notre noyau TypeScript local | Évaluer comme backend existant ou modèle d'intégration avant de porter des fonctions lourdes |
| [MetaMCP](https://github.com/metatool-ai/metamcp) (MIT) | Agrégation, namespaces, endpoints et middleware | Projet originel archivé en novembre 2026 ; état de maintenance à vérifier pour le fork communautaire | Examiner [le fork communautaire](https://github.com/Umbrella-IT-Group/metamcp) avant toute dépendance ; pas de fork de l'original à ce stade |
| [ToolHive](https://github.com/stacklok/toolhive) (Apache-2.0) | Gestion du cycle de vie des serveurs, registre, sécurité et proxy | Plateforme de gestion, pas uniquement un moteur de découverte d'outils ; composants Go et déploiement à évaluer | Intégration future pour gestion de serveurs et isolation, sans recopier la plateforme |
| [Lunar MCPX](https://github.com/TheLunarCompany/lunar/tree/main/mcpx) | Agrégateur, dispatch dynamique et configuration JSON | Approche remote-first, contrôle et fonctionnalités à comparer ; licence des composants à vérifier avant reprise | Évaluer comme autre backend et référence de configuration |
| [MCP TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk) | Client et serveur MCP officiels, transports et négociation ; v2 est la ligne stable documentée | Ne fournit pas à lui seul notre politique, découverte et routage universel | Dépendances officielles `@modelcontextprotocol/client` et `@modelcontextprotocol/server` v2 à intégrer dès que l'installation est possible |

Un fork complet est intéressant quand les fonctionnalités voulues et l'architecture modulaire existante coïncident ; il implique néanmoins de maintenir les divergences et de bénéficier des mises à jour amont. Pour un noyau différencié, éviter la réimplémentation du protocole MCP lui-même et privilégier les composants spécialisés éprouvés.

## Décision de prototypage

Conserver ce dépôt propre et indépendant pour le registre, les règles de visibilité et la couche de décision. Développer une petite preuve de concept avec SQLite/FTS5 et réutiliser les SDK MCP officiels pour les connexions réelles. Aucun code tiers n'a été copié ou forké dans ce prototype. La licence du projet doit encore être choisie par son propriétaire ; respecter les notices et licences des futures dépendances ou reprises.

Un backend existant (ContextForge, MCPX, MetaMCP communautaire) peut rester une alternative à intégrer si un test prouve qu'il évite du travail sans sacrifier nos trois modes et notre contrôle des permissions. Ne pas décider selon la seule popularité GitHub.

## Sources et limites

Implémentation MVP vérifiée : SDK TypeScript officiel (`client`, `core`, `server` 2.6.0 et `node` 2.1.3, Apache-2.0), Ajv 8.20.0 (MIT) pour JSON Schema, SQLite/FTS5 intégré à Node. Le SDK fournit la négociation, les transports et la pagination. Les outils de développement Oxlint et js-tiktoken sont également réutilisés sous licence MIT. Cette composition apporte les fonctions nécessaires sans fork de gateway complet. Voir [SDK v2](https://github.com/modelcontextprotocol/typescript-sdk), [connexion client](https://github.com/modelcontextprotocol/typescript-sdk/blob/main/docs/clients/connect.md) et [Ajv](https://github.com/ajv-validator/ajv).

- [Architecture ContextForge](https://ibm.github.io/mcp-context-forge/architecture/)
- [Licence ContextForge](https://github.com/IBM/mcp-context-forge/blob/main/LICENSE)
- [Documentation MetaMCP](https://docs.metamcp.com/en)
- [Architecture plateforme ToolHive](https://github.com/stacklok/toolhive-registry-server)
- [MCPX README](https://github.com/TheLunarCompany/lunar/blob/main/mcpx/README.md)
- [MCP TypeScript SDK et versions](https://github.com/modelcontextprotocol/typescript-sdk)

Comparaison documentaire, pas un test de qualité ni de performance des projets. Le fork communautaire MetaMCP n'a pas pu être inspecté directement. Pour décider d'une reprise supplémentaire, exécuter des tests de connexion, isolation, recherche, contrôle des droits et latence sur les candidats pertinents.
