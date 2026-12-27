# Sécurité de MCP Betterway

Les versions 1.5.x prennent en charge les installations locales avec une configuration opérateur de confiance. Les surfaces HTTP écoutent uniquement sur loopback et imposent l'authentification des profils et de l'opérateur. Les commandes stdio upstream configurées par l'opérateur sont des exécutables de confiance.

Le Code Mode est expérimental et désactivé par défaut. Il doit utiliser l'image isolée construite depuis le Dockerfile du dépôt. La revue indépendante requise avant une ouverture publique ou des tenants à faible confiance reste distincte de l'audit interne de la release.

Pour signaler une vulnérabilité, contacter le mainteneur en privé via les fonctions de signalement de sécurité du dépôt GitHub lorsqu'elles sont disponibles. Éviter les tickets publics contenant des secrets, des données privées ou des instructions d'exploitation avant correction. Indiquer la version, le prérequis, un scénario reproductible sans données sensibles et l'impact observé.

Consulter le [rapport d'audit v1.0.0](docs/security-audit.md), le [modèle sandbox](docs/sandbox.md) et le [guide opérateur](docs/administration.md) pour les limites et mesures de sécurité.

Les contrôles supplémentaires de la v1.1.0 concernant l'accélérateur Rust/Wasm et son artefact sont décrits dans [la documentation de l'accélérateur](docs/rust.md#sécurité-et-chaîne-de-construction).

Les contrôles ABI 2, l'isolation des quotas et les bornes du codec transport de la v1.2.0 sont décrits dans [transport et routage](docs/transport-rust.md#sécurité-et-compatibilité).

Les contrôles ABI 3 de la v1.3.0 sont décrits dans [catalogues et schémas](docs/catalog-rust.md#sécurité-et-compatibilité).

La v1.4.0 limite les accès au contenu par profil et les labels exportés à des valeurs fixes. Voir [droits et télémétrie](docs/content-telemetry.md).

La v1.5.0 lie les jetons OAuth chiffrés au serveur et au client. L'historique SQLite est optionnel et expurgé. Voir [OAuth et historique](docs/oauth-history.md).
