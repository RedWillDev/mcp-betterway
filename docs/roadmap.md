# Feuille de route

Le noyau local initial a été implémenté et testé. Il ne contient pas encore d'implémentation MCP réseau ou de production.

## Phase 0 — Base de développement

- [ ] Confirmer l'environnement local (Node.js compatible, Git, possibilités réseau).
- [ ] Initialiser TypeScript, linter, tests et CI avec dépendances versionnées.
- [ ] Choisir et vérifier le SDK MCP ; privilégier l'implémentation standard.
- [ ] Définir configuration et schéma de validation, exemples sans secrets.

**Critère :** une installation reproductible et une CI exécutant des tests unitaires.

**Avancement :** Node.js 24.15.0, Git et SQLite/FTS5 vérifiés. Tests TypeScript natifs sans dépendances externes. Le SDK, le type-check statique, le linter et la CI distante restent à valider.

## Phase 1 — MCP Gateway et registre

- [ ] Connexions amont MCP et lifecycle, capacités, transport, health checks.
- [ ] Synchronisation du catalogue et noms sans collision.
- [ ] Registre SQLite, invalidation de cache, pagination et métriques.
- [ ] Gateway MCP exposant les outils autorisés via une interface standards.
- [ ] Pipeline de validation/politique minimal (deny by default).

**Avancement :** registre SQLite avec namespaces et remplacement transactionnel de snapshots ; FTS synchronisé ; modèle de grants explicites et appel filtré dans le noyau. Aucun lifecycle de connexion MCP, polling, pagination amont, métrique ni validateur JSON Schema général n'est encore implémenté.

**Critère :** deux serveurs MCP de test exposent des outils homonymes sans collision ; appels et erreurs propagés correctement ; changement de catalogue observé.

## Phase 2 — Découverte

- [ ] Rechercher par nom, description, tags et groupes avec FTS5.
- [ ] Schémas à la demande : `search_tools`, `get_tool_schema`, `call_tool`.
- [ ] Cache et tailles des réponses bornées ; mesure des tokens.
- [ ] Recherche sémantique optionnelle après mesure du baseline lexical.

**Avancement :** moteur lexical FTS5 et méthodes `searchTools`, `getToolSchema`, `callTool` testées en processus local. Exposition de ces méthodes comme outils MCP à venir ; recherche par tags/groupes, caches et mesure de tokens restent à ajouter.

**Critère :** catalogue synthétique de 1 000 outils, recherche pertinente sur un corpus de requêtes et aucune fuite de description d'un outil interdit.

## Phase 3 — Profils et politiques

- [ ] Profils authentifiés, groupes spécialisés, allow/deny et quotas.
- [ ] Validation par opération et confirmations avant effets sensibles.
- [ ] Audit expurgé, tests d'escalade et séparation des utilisateurs.
- [ ] Exposer les surfaces native et discovery.

**Avancement :** politique locale explicite et deny-by-default ; appels d'écriture bloqués tant qu'aucun système d'approbation n'existe. Bornes simples d'arguments, de sortie, de concurrence et d'attente. Identités, profils authentifiés, quotas cumulés et audit restent à faire.

**Critère :** la découverte, l'appel direct et l'appel via wrapper appliquent exactement les mêmes restrictions.

## Phase 4 — Adaptateurs et outils universels

- [ ] Définir contrat commun pour une capacité (recherche web en premier).
- [ ] Connecter au moins deux adaptateurs simulés et un fournisseur réel autorisé.
- [ ] Politique de routage explicable, provenance, coût et latence.
- [ ] Tester refus, indisponibilité, fallback autorisé et préservation de fonctionnalités spécifiques.

**Critère :** une requête sélectionne uniquement un fournisseur autorisé ; aucun fallback d'écriture non idempotente.

## Phase 5 — Code Mode serveur optionnel

- [ ] Prototype runtime isolé et broker à capacités limitées.
- [ ] Appels typés, découverte, parallélisme borné, filtrage de sortie.
- [ ] Sécurité : trois surfaces avec même politique ; refus propres, limites et confirmations.
- [ ] Adaptations clients, sans imbrication automatique de runtimes.
- [ ] Benchmark comparatif et validation des tests de sécurité.

**Critère :** agréger des résultats de plusieurs MCP avec un seul script autorisé et retourner seulement la sortie sélectionnée. L'accès aux secrets, au host, au réseau libre ou à des outils non accordés échoue.

## Phase 6 — Administration et optimisation

- [ ] Dashboard (catalogue, groupes, politiques, santé, historique, coût).
- [ ] Recommandations de visibilité à partir de mesures de fréquence/latence.
- [ ] Paramètres de rétention, expiration des secrets, suivi des incidents.
- [ ] Tests de charge, fiabilité et documentation opérateur.

## Surfaces de livraison proposées

- MVP : phases 0–3.
- Release suivante : outils universels.
- Code Mode serveur : option expérimentale après validation sécurité.
- UX et optimisation automatique : uniquement lorsque les métriques sont fiables.

Ne pas déployer le runtime serveur publiquement avant la revue de sécurité et les tests. Les décisions de stack et de modes doivent rester révisables.
