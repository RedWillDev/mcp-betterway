# Préparation de MCP Betterway 1.6.0

Le périmètre stable couvre le gateway local, ses profils, les transports stdio et HTTP, le catalogue, les politiques et l’historique optionnel. La référence de validation est la v1.5.7. Le Code Mode reste expérimental et désactivé par défaut. Une exposition publique ou à des utilisateurs non fiables exige une revue indépendante de l’isolation.

## Conditions de publication

| Contrôle | Critère sur le candidat |
| --- | --- |
| Installation | Installation propre à partir du tag avec `npm ci --ignore-scripts`. Le [tutoriel](installation.md) doit obtenir un appel autorisé et un refus. |
| Compatibilité | Suites TypeScript et Rust/Wasm, SDK MCP, Codex, OpenCode, dashboard Chromium et deux transports validés. |
| Sécurité | Lint, typecheck, audits npm, Gitleaks et scan Trivy sans erreur. Vérifier les refus par profil, les approbations, les réponses OAuth 401, PKCE et les limites Docker. |
| Stabilité | Tests de charge mixtes, 8 000 appels réussis, quotas et reprise après déconnexion. |
| Stockage | Rejouer les tests de verrouillage, de saturation, d’arrêt brutal et de reprise. Sur volume plein, récupérer 42 événements sur 42 sans doublon. Quand toutes les écritures échouent, refuser les nouveaux appels amont jusqu’à la persistance du lot. |
| Publication | CI verte sur le commit candidat, la demande de fusion et le commit de fusion. Vérifier la concordance des versions npm, Rust et TypeScript avant le tag. Après la CI du tag, comparer le Wasm publié au binaire local, contrôler la somme SHA-256 et l’ABI 3. |

## Validation et exploitation

Exécuter `npm run typecheck`, `npm run lint`, `npm test`, `npm run build:rust`, puis `npm test` avec `BETTERWAY_ACCELERATOR=rust`. Vérifier ensuite `npm run test:dashboard`, `npm run test:load:high` et les intégrations de la [CI](../.github/workflows/test.yml). La CI utilise un volume temporaire isolé pour l’essai sur disque plein.

Avant mise à jour, arrêter le gateway et sauvegarder ensemble la configuration et les fichiers SQLite, journal, réserve et secours éventuel. Conserver les secrets dans leur stockage privé. Pour revenir à la version précédente, arrêter le gateway et restaurer l’ensemble cohérent de la sauvegarde. Contrôler les profils et le catalogue avant de reprendre les appels.

Les événements uniquement en mémoire restent vulnérables à un arrêt brutal. Le [guide de reprise](oauth-history.md) décrit les limites et le comportement dégradé. Les outils Gmail dépendent des schémas publiés par Google. Le [tutoriel](installation.md) indique les opérations vérifiées. La validation de la v1.5.7 constitue la base du prochain candidat. La publication de la v1.6.0 exige une CI propre à son commit et à son tag.
