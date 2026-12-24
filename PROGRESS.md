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
- Phase 5 fusionnée dans `main` avec CI réussie (PR #3), 39 tests, benchmark Code Mode et agrégation réelle Exa/Purili. Revue indépendante requise avant ouverture publique.
- Phase 6 : dashboard opérateur local, politiques détaillées, santé, historique, métriques HTTP, estimations, recommandations, incidents, rétention et expiration des identifiants. Tests API et Chromium validés.
- Phase 6 fusionnée dans `main` avec CI réussie (PR #4), 45 tests et charge de 1 000 appels réussis sur 1 000 outils.
- Release 1.0.0 locale : validation de schémas et transport durcis, image Docker minimale, audits npm/Gitleaks/Trivy/Semgrep, compatibilité SDK MCP historique/moderne et clients Codex, Hermes, OpenCode vérifiée. Audit documenté, Code Mode expérimental. Publication GitHub conditionnée à la CI du tag.
- Release 1.1.0 : profilage, découverte optimisée, accélérateur Rust/Wasm pour percentiles audit/HTTP, repli TypeScript, parité, build vérifiable et benchmark. Classement Wasm écarté après mesure du surcoût. Publication conditionnée aux tests et à la CI du tag.
- Release 1.2.0 : quota glissant Rust par profil, codec MCP borné, registre préparé, ABI 2 et benchmark de 8 000 appels mixtes. Validation de parité et publication conditionnée à la CI du tag.
- Release 1.3.0 : index de classement et budget de références Rust, instantanés identiques réutilisés, compilation Ajv optimisée. Benchmarks sur 10 000 outils, parité, sécurité et ABI 3. Publication conditionnée à la CI du tag.
- Release 1.4.0 : droits sur les ressources et prompts, scrape Prometheus authentifié et traces OTLP. Tests locaux stdio/HTTP et collecteur. Publication conditionnée à la CI.
- Release 1.5.0 : OAuth fournisseurs avec PKCE et client credentials, renouvellement, historique SQLite borné et navigation. Publication conditionnée à la CI.
