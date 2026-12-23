# Avancement

- Branche `mvp/phase-0-3` récupérée depuis GitHub, changements locaux préservés.
- Phases 0–3 implémentées et vérifiées localement sous Node.js 24.15.0.
- `npm ci`, typecheck, lint, 22 tests, démonstration et benchmark validés. Audit npm production sans vulnérabilité connue.
- Tests MCP stdio et HTTP dans les deux sens, pagination amont, notification de catalogue, approbations et isolation vérifiés.
- SDK MCP v2 et Ajv réutilisés ; Code Mode serveur, fournisseurs universels et Rust réservés aux phases suivantes.
- MVP fusionné dans `main` avec CI réussie (PR #1).
- Phase 4 : `universal.web_search` avec Exa et Purili, coûts estimés, provenance, latence, fallback opt-in et quotas partagés. Deux fournisseurs MCP publics vérifiés par `npm run test:live`, dont un appel spécifique Purili.
- 7 tests ciblés supplémentaires, documentation et configuration d'exemple ajoutées. Fusion de la phase 4 après validation GitHub Actions.
