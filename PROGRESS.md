# Avancement

- Branche `mvp/phase-0-3` récupérée depuis GitHub, changements locaux préservés.
- Phases 0–3 implémentées et vérifiées localement sous Node.js 24.15.0.
- `npm ci`, typecheck, lint, 22 tests, démonstration et benchmark validés. Audit npm production sans vulnérabilité connue.
- Tests MCP stdio et HTTP dans les deux sens, pagination amont, notification de catalogue, approbations et isolation vérifiés.
- SDK MCP v2 et Ajv réutilisés ; Code Mode serveur, fournisseurs universels et Rust réservés aux phases suivantes.
- MVP fusionné dans `main` avec CI réussie (PR #1).
- Phase 4 : `universal.web_search` avec Exa et Purili, coûts estimés, provenance, latence, fallback opt-in et quotas partagés. Deux fournisseurs MCP publics vérifiés par `npm run test:live`, dont un appel spécifique Purili.
- Phase 4 fusionnée dans `main` avec CI réussie (PR #2), 29 tests et documentation.
- Phase 5 : Code Mode local opt-in, broker TypeScript, QuickJS/Wasm et conteneur Docker éphémère, limites, refus, approbations et annulation testés. 31 tests standard et 8 intégrations Docker.
- Benchmark des trois modes : 7 068 tokens de résultats bruts contre 24 transportés en Code Mode serveur, médiane locale 951 ms avec démarrage du conteneur. Agrégation réelle Exa/Purili réussie dans un seul job. Revue indépendante requise avant ouverture publique. CI avant fusion.
