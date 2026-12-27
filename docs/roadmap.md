# Feuille de route

Le MVP, les outils universels, le prototype Code Mode expérimental et l'administration locale intègrent les phases 0–6. Les cases ci-dessous correspondent aux fonctions vérifiées localement. Le contrôle CI précède la fusion dans main.

## Phase 0 — Base de développement

- [x] Confirmer l'environnement local (Node.js compatible, Git, possibilités réseau).
- [x] Initialiser TypeScript, linter, tests et CI avec dépendances versionnées.
- [x] Choisir et vérifier le SDK MCP ; privilégier l'implémentation standard.
- [x] Définir configuration et schéma de validation, exemples sans secrets.

**Critère :** une installation reproductible et une CI exécutant des tests unitaires.

**Avancement :** Node.js 24.15.0, Git, réseau npm et GitHub, SQLite/FTS5 vérifiés. Installation verrouillée par `npm ci`, SDK v2, TypeScript, Oxlint et workflow GitHub Actions.

## Phase 1 — MCP Gateway et registre

- [x] Connexions amont MCP et lifecycle, capacités, transport, health checks.
- [x] Synchronisation du catalogue et noms sans collision.
- [x] Registre SQLite, invalidation de cache, pagination et métriques.
- [x] Gateway MCP exposant les outils autorisés via une interface standard.
- [x] Pipeline de validation/politique minimal (deny by default).

**Avancement :** connexions stdio et HTTP, pagination SDK, notification de changement de catalogue et polling avec backoff, remplacement transactionnel SQLite, noms qualifiés, état de santé et audit de durée. Ajv filtre les entrées. Tests de transport, pagination et retrait des outils indisponibles.

**Critère :** deux serveurs MCP de test exposent des outils homonymes sans collision ; appels et erreurs propagés correctement ; changement de catalogue observé.

## Phase 2 — Découverte

- [x] Rechercher par nom, description, tags et groupes avec FTS5.
- [x] Schémas à la demande : `search_tools`, `get_tool_schema`, `call_tool`.
- [x] Cache et tailles des réponses bornées ; mesure des tokens.
- [ ] Recherche sémantique optionnelle après mesure du baseline lexical (hors MVP).

**Avancement :** FTS5 avec métadonnées et filtres, trois outils MCP de découverte, catalogues bornés et cache de validation limité à 128 schémas. Le benchmark lexical de 1 000 outils couvre cinq requêtes et mesure les tokens du registre sérialisé avec `o200k_base`. Voir [benchmark](benchmark.md).

**Critère :** catalogue synthétique de 1 000 outils, recherche pertinente sur un corpus de requêtes et aucune fuite de description d'un outil interdit.

## Phase 3 — Profils et politiques

- [x] Profils authentifiés, groupes spécialisés, allow/deny et quotas.
- [x] Validation par opération et confirmations avant effets sensibles.
- [x] Audit expurgé, tests d'escalade et séparation des utilisateurs.
- [x] Exposer les surfaces native et discovery.

**Avancement :** jetons HTTP par profil, profil stdio choisi au démarrage, grants/denies, quotas d'appels et concurrence partagés par surface, approbations HTTP à usage unique et audit expurgé en mémoire. Tests de refus, séparation des profils, CSRF/host-origine, quotas et appels directs/wrappers.

**Critère :** la découverte, l'appel direct et l'appel via wrapper appliquent exactement les mêmes restrictions.

## Phase 4 — Adaptateurs et outils universels

- [x] Définir contrat commun pour une capacité (recherche web en premier).
- [x] Connecter au moins deux adaptateurs simulés et un fournisseur réel autorisé.
- [x] Politique de routage explicable, provenance, coût et latence.
- [x] Tester refus, indisponibilité, fallback autorisé et préservation de fonctionnalités spécifiques.

**Avancement :** `universal.web_search` exposé sur les surfaces native et discovery, adaptateurs Exa et Purili vérifiés par deux fixtures MCP et par des appels Streamable HTTP publics réels. Routage à coût estimé, quota et audit partagés, provenance et latence par tentative, fallback optionnel limité à la lecture. Voir [contrat et tests](web-search.md).

**Critère :** une requête sélectionne uniquement un fournisseur autorisé ; aucun fallback d'écriture non idempotente.

## Phase 5 — Code Mode serveur optionnel

- [x] Prototype runtime isolé et broker à capacités limitées.
- [x] Appels typés, découverte, parallélisme borné, filtrage de sortie.
- [x] Sécurité : trois surfaces avec même politique ; refus propres, limites et confirmations.
- [x] Adaptations clients, sans imbrication automatique de runtimes.
- [x] Benchmark comparatif et validation des tests de sécurité.

**Avancement :** `execute_code` sur la surface opt-in `codemode`, runtime QuickJS/Wasm dans Docker éphémère, broker TypeScript avec politique, quotas, annulation et approbations partagés. Tests de sécurité sur conteneurs réels et benchmark de trois modes. La diffusion reste locale et expérimentale en attendant une revue indépendante avant ouverture publique. Voir [documentation](codemode.md).

**Critère :** agréger des résultats de plusieurs MCP avec un seul script autorisé et retourner seulement la sortie sélectionnée. L'accès aux secrets, au host, au réseau libre ou à des outils non accordés échoue.

## Phase 6 — Administration et optimisation

- [x] Dashboard (catalogue, groupes, politiques, santé, historique, coût).
- [x] Recommandations de visibilité à partir de mesures de fréquence/latence.
- [x] Paramètres de rétention, expiration des secrets, suivi des incidents.
- [x] Tests de charge, fiabilité et documentation opérateur.

**Avancement :** dashboard local authentifié, historique expurgé et métriques HTTP/outil/profil, coûts estimés réglables, recommandations manuelles, expiration des identifiants et incidents upstream avec récupération. Tests Chromium et charge reproductible de 1 000 appels sur 1 000 outils, optimisations mesurées de FTS et de résolution des alias. Voir [guide opérateur](administration.md).

## v1.5.7 — Panne complète du stockage

- [x] Suspendre les appels amont si un événement reste uniquement en mémoire et reprendre après persistance.
- [x] Tester les refus, le redémarrage brutal et la reprise sans doublon. Documenter l’installation et les limites de Gmail.
- Préparation de la v1.6.0 selon les [critères de publication](release-1.6.md).

## v1.5.6 — Reprise en cas d’indisponibilité de la réserve

- [x] Réessayer l’allocation indépendamment du journal et reprendre depuis le fichier de secours ou la base principale.
- [x] Vérifier la reprise après réécriture interrompue, l’échec du nettoyage et la continuité des numéros d’événement après redémarrage.
- Publication après validation de la CI. Périmètre fonctionnel identique à la v1.5.5.

## v1.5.5 — Réserve disque pour la reprise

- [x] Préallouer deux emplacements pour l’historique lorsque le stockage SQLite est activé. Vérifier la dernière copie valide après une écriture interrompue.
- [x] Tester la reprise après SIGKILL sur un volume de 4 Mio sans bloc libre, puis le rejeu sans doublon après libération d’espace.
- Publication après validation de la CI. Périmètre fonctionnel identique à la v1.5.4.

## v1.5.4 — Reprise après échec d’écriture

- [x] Conserver la file bornée en mémoire et réessayer automatiquement après saturation SQLite ou échec d’écriture du secours.
- [x] Vérifier le retour à l’état normal, la reprise à l’arrêt et la préservation du dernier fichier valide après arrêt brutal.
- Publication après validation de la CI. Périmètre fonctionnel identique à la v1.5.3.

## v1.5.3 — Reprise sous verrou du journal SQLite

- [x] Conserver les événements expurgés dans un fichier de secours borné quand le journal SQLite refuse l’écriture.
- [x] Vérifier la reprise après arrêt brutal sous verrou d’écriture et exclusif sur la base, le journal ou les deux. Tester la rétention et le rejeu sans doublon.
- Publication après validation de la CI. Périmètre fonctionnel identique à la v1.5.2.

## v1.5.2 — Reprise de l’historique SQLite

- [x] Conserver les événements en attente dans un journal SQLite borné, avec reprise automatique après déverrouillage.
- [x] Vérifier le redémarrage sous verrou d’écriture et exclusif, la rétention et l’absence de doublons après validation de la transaction.
- Publication après validation de la CI. Périmètre fonctionnel identique à la v1.5.1.

## v1.5.1 — Sécurité et stabilité

- [x] Code Mode local expérimental, résultat unique et sortie propre du conteneur.
- [x] OAuth, contrôle de l’émetteur au retour PKCE et persistance de l’invalidation après HTTP 401.
- [x] Reprise des appels MCP après panne HTTP et des écritures SQLite après libération du verrou.
- Publication après validation de la CI sur la branche, la demande de fusion, main et le tag. Périmètre fonctionnel identique à la v1.5.0.

## Surfaces de livraison proposées

- Release v1.5.0 : OAuth amont et historique SQLite avec rétention. Voir [guide opérateur](oauth-history.md).

- Release v1.4.0 : ressources et prompts par profil, métriques Prometheus et traces OTLP. Voir [guide opérateur](content-telemetry.md).

- Release stable v1.3.0 (gateway local) : index compact et classement Rust, rafraîchissement SQLite sans réécriture des instantanés identiques, contrôle Rust des références de schéma, réutilisation Ajv mesurée sur 256 schémas. Voir [catalogue et schémas](catalog-rust.md).

- Release stable v1.2.0 (gateway local) : quotas glissants Rust/Wasm, codec borné des réponses MCP stdio/HTTP, requête de registre préparée et test de charge mixte de 8 000 appels. Voir [transport et routage](transport-rust.md).

- Release stable v1.1.0 (gateway local) : optimisation de la recherche et intégration progressive de Rust/Wasm pour l'observabilité. Tests de parité et de sécurité, benchmark comparatif, construction par CI et artefact vérifié. Voir [accélération progressive](rust.md).

- Release stable v1.0.0 (gateway local) : audit de sécurité, durcissement des schémas et transports, image minimale scannée, compatibilité MCP historique/moderne, Codex, Hermes et OpenCode vérifiés. Le Code Mode reste expérimental et opt-in. Voir [audit](security-audit.md) et [compatibilité](compatibility.md).

- MVP : phases 0–3.
- Release suivante : outils universels.
- Code Mode serveur : option expérimentale après validation sécurité.
- UX et optimisation automatique : uniquement lorsque les métriques sont fiables.

Ne pas déployer le runtime serveur publiquement avant la revue de sécurité et les tests. Les décisions de stack et de modes doivent rester révisables.
