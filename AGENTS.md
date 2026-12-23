# Instructions pour les agents — MCP Betterway

Contribuer à un agrégateur MCP indépendant du client. L'objectif est de centraliser le catalogue, la découverte, le routage, la gouvernance et les adaptateurs, et de proposer un Code Mode serveur facultatif.

## Avant de modifier le dépôt

- Lire README.md, docs/architecture.md, docs/roadmap.md et docs/adr/0001-code-mode.md.
- Vérifier l'état réel du code, ne pas annoncer une fonctionnalité livrée si elle est seulement documentée.
- Respecter les changements existants et maintenir les liens de documentation.
- Préférer une implémentation itérative testable. Mettre à jour la documentation et l'état de la roadmap quand une étape est vérifiée.

## Invariants

- Le registre et le pipeline de validation/autorisation sont partagés entre les modes.
- Aucun outil non autorisé ne doit être découvert ou invoqué ; pas d'élévation de privilèges via options ou prompts.
- Pas de secrets, données personnelles, jetons, logs privés ni chemins locaux personnels dans Git. Ce dépôt est public.
- Valider les entrées, borner la concurrence, la taille et la durée, expurger les logs.
- Ne pas exposer un runtime qui exécute du code généré non fiable sur le host. Respecter docs/sandbox.md et obtenir les validations nécessaires avant activation.
- Ne pas imbriquer automatiquement des Code Modes ; conserver la compatibilité avec les clients MCP natifs.
- Tester les opérations positives et les refus. Documenter les limites des tests et les différences de version.
- Éviter les abstractions spéculatives et les dépendances inutiles.

## Mesures

Présenter comme résultats uniquement les benchmarks effectivement exécutés, avec versions, configuration et critères de réussite. Les chiffres provenant de tiers ou des estimations doivent rester clairement attribués. Voir docs/benchmark.md.
