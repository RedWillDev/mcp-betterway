# MCP Betterway — v1.5.7

- Quand tous les supports d’historique refusent l’écriture, Betterway suspend les nouveaux appels amont jusqu’à la persistance du lot en mémoire. Les refus répétés ne remplacent pas les appels déjà enregistrés.
- Les tests couvrent l’arrêt brutal, la reprise automatique et la conservation des événements déjà validés. Un événement uniquement en mémoire reste vulnérable à un arrêt brutal.
- [Installation et connexion à Codex](https://github.com/RedWillDev/mcp-betterway/blob/v1.5.7/docs/installation.md) et [préparation de la v1.6.0](https://github.com/RedWillDev/mcp-betterway/blob/v1.5.7/docs/release-1.6.md).

## v1.5.6

- Une allocation de réserve refusée est réessayée sans bloquer l’historique. Une réécriture impossible permet de revenir au fichier de secours ordinaire.
- Si les deux fichiers échouent, Betterway peut enregistrer les événements dans la base principale lorsque le journal reste lisible. Les points de reprise évitent les doublons après redémarrage.
- Un échec du nettoyage de la réserve ne bloque plus le transfert du journal vers l’historique. Voir le [guide opérateur](https://github.com/RedWillDev/mcp-betterway/blob/v1.5.6/docs/oauth-history.md).

## v1.5.5

- Betterway préalloue une réserve pour l’historique SQLite. En cas de disque plein ou de quota atteint, il écrit dans deux emplacements alternés et vérifie l’intégrité de la dernière copie au redémarrage.
- La CI vérifie la récupération de 42 événements après SIGKILL sur un volume sans bloc libre, puis leur transfert sans doublon après libération d’espace.
- La réserve occupe environ 3,32 Mio avec les plafonds par défaut. Voir le [guide opérateur](https://github.com/RedWillDev/mcp-betterway/blob/v1.5.5/docs/oauth-history.md).

## v1.5.4

- Si l’écriture du fichier de secours échoue, Betterway garde les événements expurgés en mémoire dans les limites existantes. Il réessaie sans attendre de nouvel appel et tente une dernière écriture à l’arrêt.
- Dès que le journal accepte les écritures, Betterway peut y transférer directement les événements en attente. Le dashboard retrouve son état normal après la reprise.
- Une écriture partielle préserve le dernier fichier valide. En cas d’arrêt brutal sans stockage accessible, les événements encore en mémoire peuvent être perdus.

## v1.5.3

- Si le journal SQLite est verrouillé, Betterway conserve les événements expurgés dans `<historyFile>.pending.recovery`. Ce fichier respecte la rétention et les plafonds existants.
- La reprise automatique transfère les événements au journal puis à la base principale. Un point de reprise dans chaque transaction évite les doublons après un arrêt brutal.
- Les tests couvrent les verrous d’écriture et exclusifs, y compris les deux bases verrouillées simultanément. Voir le [guide opérateur](https://github.com/RedWillDev/mcp-betterway/blob/v1.5.3/docs/oauth-history.md).

## v1.5.2

- Les événements d’audit, observations HTTP et incidents résolus sont conservés dans un journal SQLite séparé pendant le verrouillage de l’historique. La reprise fonctionne après redémarrage et respecte la rétention.
- Un point de reprise transactionnel empêche les doublons si le processus s’arrête après la validation de la transaction. Le dashboard retrouve son état normal après la reprise.
- Le fichier adjacent `<historyFile>.pending.sqlite` doit rester accessible en écriture. Voir le [guide opérateur](https://github.com/RedWillDev/mcp-betterway/blob/v1.5.2/docs/oauth-history.md).

## v1.5.1

- Code Mode expérimental. Le broker attend une sortie propre du conteneur et refuse les données supplémentaires après le résultat.
- OAuth. Une réponse 401 invalide aussi le jeton interactif en base. Une session ancienne ne peut plus écraser des identifiants renouvelés. Le retour PKCE vérifie l’émetteur fourni.
- Reprise. Tests de reconnexion MCP, de verrouillage SQLite et de renouvellement après redémarrage.

## v1.5.0

- OAuth amont avec client credentials ou code d'autorisation PKCE, renouvellement et coffre SQLite chiffré pour les jetons interactifs.
- Historique SQLite optionnel, restauration des observations et incidents résolus, navigation par pages dans le dashboard.
- Tests d'autorisation, de refus de rejeu, de confidentialité et de rétention. [Guide](docs/oauth-history.md)

## v1.4.0

- Ressources et prompts MCP par profil, avec alias par serveur, pagination, validation des arguments et contrôle des ressources intégrées.
- Quotas et limites de concurrence partagés avec les outils.
- Export optionnel des métriques Prometheus sur `/metrics` avec jeton opérateur et des traces OpenTelemetry via OTLP HTTP/JSON.
- Tests stdio et HTTP, refus entre profils, contrôle des données exportées. [Guide opérateur](docs/content-telemetry.md)

## v1.3.0

Release stable locale avec index de classement compact Rust/Wasm et garde de références JSON Schema.

- Sur 10 000 outils, recherche à chaud 1,88× plus rapide et rafraîchissement sans changement 6,09× plus rapide face à v1.2.0. La première recherche large construit l'index.
- Contrôle des références 3,30× plus rapide. Sur 256 schémas simples, compilation et validation 12,18× plus rapides grâce à la réutilisation Ajv.
- Isolation des droits, cache cohérent avec SQLite persistant, tests de parité et ABI 3. Installer l'artefact Wasm correspondant à cette release.

[Détails des mesures et contrôles](docs/catalog-rust.md).

## v1.2.0

Release stable locale : optimisation du transport et du routage avec Rust/Wasm.

- Quotas glissants Rust indépendants par profil, avec maintien des limites, confirmations et du repli TypeScript.
- Codec MCP de réponse borné et sérialisation unique pour stdio/HTTP, garde Rust des gros résultats et effacement du buffer Wasm.
- Requête de résolution SQLite préparée, jusqu'à 375× sur le microbenchmark de 10 000 admissions, 2,10× sur le codec de 182 Ko par rapport à la v1.1.0.
- Charge mixte de 8 000 appels, 32 clients, 1 000 outils : médiane 614 appels/s et p95 68,5 ms (gain de débit 11,0 % face à v1.1.0).
- ABI 2, artefact Wasm et SHA-256 publiés après vérification par CI. Reconstruire ou remplacer le Wasm v1.1.0 lors de la mise à jour.

[Détails des mesures et contrôles](docs/transport-rust.md).

## v1.1.0

Release stable locale avec accélération Rust progressive.

- Module Rust/Wasm optionnel pour les percentiles de l'audit et des métriques HTTP, avec fallback TypeScript et activation automatique quand l'artefact est présent.
- Sur 10 000 observations locales, calcul p50/p95 14,37× plus rapide, agrégation complète audit 3,98× et HTTP 3,18× plus rapides. Les résultats décrivent les calculs opérateur.
- Optimisation du filtrage SQL et du classement TypeScript de découverte. Le prototype de classement Rust/Wasm a été écarté après mesure du surcoût de transfert.
- Contrôles de parité, bornes de mémoire et des entrées, absence d'import hôte, Clippy, tests Cargo et construction CI épinglée. Publication de l'artefact Wasm avec SHA-256 vérifié.
- Code Mode reste expérimental et opt-in pour usage local.

Installation et résultats : [accélération progressive](docs/rust.md).

## v1.0.0

Première release stable du gateway MCP local, en TypeScript avec Node.js 24 et le SDK MCP officiel.

## Fonctionnalités

- Agrégation de serveurs MCP stdio et Streamable HTTP, registre SQLite/FTS5, recherche progressive et surfaces native/discovery.
- Profils, groupes et grants explicites, validation d'arguments, quotas, confirmations opérateur et audit expurgé.
- Recherche web universelle Exa/Purili avec sélection explicite ou automatique, provenance et fallback opt-in.
- Dashboard local authentifié, santé, catalogue, politiques, rétention, expiration des identifiants, incidents et observabilité.
- Surface `codemode` expérimentale, opt-in, broker à capacités limitées et JavaScript QuickJS/Wasm exécuté dans un conteneur Docker éphémère.

## Durcissement de la release

- Image d'exécution Code Mode minimale et mise à jour, sans npm embarqué, scan Trivy sur les dépendances et paquets système.
- Validation bornée des schémas d'entrée et de sortie, références locales acycliques, formats communs limités et exclusion des déclarations dangereuses.
- Limite de taille des réponses HTTP décodées, catalogues paginés bornés, refus des curseurs répétitifs et limite de rafraîchissement concurrent.
- Refus d'une invocation si le schéma du catalogue a changé entre validation et dispatch, et limites de connexions HTTP.
- Résolution des chemins de configuration depuis son répertoire pour permettre le lancement de clients depuis différents workspaces.
- Compatibilité vérifiée avec SDK MCP historique/moderne, Codex, Hermes et OpenCode. La CI valide tests, charge, Chromium, isolation Docker, scans de dépendances, image et historique Git ainsi que les tests Codex et OpenCode.

## Installation et documentation

Cloner le tag `v1.0.0`, utiliser Node.js 24 LTS et `npm ci`. Voir [README](README.md), [guide opérateur](docs/administration.md), [compatibilité](docs/compatibility.md) et [audit de sécurité](docs/security-audit.md).

Le gateway HTTP reste local sur loopback. Une revue de sécurité indépendante reste requise avant une ouverture publique ou une utilisation multi-tenant à faible confiance, en particulier pour le Code Mode expérimental. La release GitHub distribue les sources du dépôt. Le projet reste privé sur npm et aucune licence de projet n'est attribuée sans décision du propriétaire.
