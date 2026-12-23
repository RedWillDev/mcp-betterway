# Feuille de route

Toutes les étapes ci-dessous sont à réaliser. Le dépôt ne contient pas encore d'implémentation de production.

## Phase 0 — Base de développement

- [ ] Confirmer l'environnement local (Node.js compatible, Git, possibilités réseau).
- [ ] Initialiser TypeScript, linter, tests et CI avec dépendances versionnées.
- [ ] Choisir et vérifier le SDK MCP ; privilégier l'implémentation standard.
- [ ] Définir configuration et schéma de validation, exemples sans secrets.

**Critère :** une installation reproductible et une CI exécutant des tests unitaires.

## Phase 1 — MCP Gateway et registre

- [ ] Connexions amont MCP et lifecycle, capacités, transport, health checks.
- [ ] Synchronisation du catalogue et noms sans collision.
- [ ] Registre SQLite, invalidation de cache, pagination et métriques.
- [ ] Gateway MCP exposant les outils autorisés via une interface standards.
- [ ] Pipeline de validation/politique minimal (deny by default).

**Critère :** deux serveurs MCP de test exposent des outils homonymes sans collision ; appels et erreurs propagés correctement ; changement de catalogue observé.

## Phase 2 — Découverte

- [ ] Rechercher par nom, description, tags et groupes avec FTS5.
- [ ] Schémas à la demande : `search_tools`, `get_tool_schema`, `call_tool`.
- [ ] Cache et tailles des réponses bornées ; mesure des tokens.
- [ ] Recherche sémantique optionnelle après mesure du baseline lexical.

**Critère :** catalogue synthétique de 1 000 outils, recherche pertinente sur un corpus de requêtes et aucune fuite de description d'un outil interdit.

## Phase 3 — Profils et politiques

- [ ] Profils authentifiés, groupes spécialisés, allow/deny et quotas.
- [ ] Validation par opération et confirmations avant effets sensibles.
- [ ] Audit expurgé, tests d'escalade et séparation des utilisateurs.
- [ ] Exposer les surfaces native et discovery.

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
