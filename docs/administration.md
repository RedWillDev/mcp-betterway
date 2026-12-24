# Administration et observabilité (phase 6)

## Démarrer le dashboard

Node.js 24 et `npm ci` sont nécessaires. Copier `config.example.json` vers `config.local.json`, puis configurer des variables d'environnement distinctes pour le jeton opérateur et les profils HTTP qui seront utilisés.

Exemple de fragment de configuration, à fusionner avec les profils et serveurs existants :

```json
{
  "http": {"port":8765,"adminTokenEnv":"BETTERWAY_ADMIN_TOKEN"},
  "profiles": {"developer":{"groups":["core","operator"],"tokenEnv":"BETTERWAY_DEV_TOKEN","maxCalls":120,"maxConcurrent":8}},
  "administration":{"retentionMs":86400000,"maxEvents":1000,"maxIncidents":256,"approvalTtlMs":120000}
}
```

Générer des jetons aléatoires uniques d'au moins 24 caractères dans l'environnement du processus. Démarrer `node src/main.ts --config config.local.json --http` puis ouvrir `http://127.0.0.1:8765/admin`. Saisir le jeton opérateur sur la page de connexion. Il est gardé en mémoire dans la page et effacé à la déconnexion. Les identifiants sont lus depuis l'environnement par le gateway.

Le dashboard expose cinq vues :

- Vue d'ensemble (santé, latences, volume, estimation de coût et recommandations de visibilité).
- Catalogue (outils actuellement disponibles, recherche et pagination, effet, groupes, visibilité, profils accordés).
- Profils et politiques (quotas, groupes, règles détaillées par profil, refus explicites, expiration des identifiants, activation Code Mode).
- Activité et incidents (historique, métriques par profil et surface HTTP, incidents upstream actifs/résolus).
- Approbations (examen des arguments exacts et décisions opérateur).

Les politiques et l'expiration des identifiants sont administrées dans le fichier de configuration local. Le dashboard propose des recommandations et les commandes d'approbation existantes. L'application automatique des recommandations est désactivée. Le serveur HTTP reste lié à loopback avec validation Host/Origin et authentification Bearer sur les données. Le shell HTML/CSS/JS est public sur le port local et ne contient aucune donnée d'administration. Sa politique CSP limite les scripts, styles et connexions à la même origine et interdit l'encadrement. Les données sont insérées comme texte.

## API opérateur

Toutes les routes de données exigent `Authorization: Bearer <jeton opérateur>`.

| Route | Fonction |
| --- | --- |
| `GET /admin/overview` | Santé, profils, groupes, métriques, incidents, recommandations et 50 derniers événements |
| `GET /admin/catalog?query=...&after=...&limit=50` | Métadonnées de catalogue, pagination par identifiant, limite 1–100 |
| `GET /admin/policy?profile=...&after=...&limit=50` | Décisions effectives et règles configurées, y compris outils momentanément indisponibles |
| `GET /admin/health` | Santé des connexions upstream |
| `GET /admin/audit` | Historique expurgé des événements conservés |
| `GET /admin/approvals` | Demandes avec arguments exacts pour le seul opérateur |
| `POST /admin/approvals/<id>/approve` ou `/deny` | Décision opérateur, sans corps |

Les états et recommandations ne modifient pas les grants. `frequent_read` propose de rendre directement visible un outil de lecture déjà autorisé et actuellement configuré en découverte, après au moins trois appels réussis observés. Le compteur et le p95 contextualisent la suggestion. Examiner les usages et les groupes avant de modifier `direct`.

## Rétention, secrets et incidents

| Paramètre `administration` | Défaut | Bornes |
| --- | ---: | --- |
| `retentionMs` | 86 400 000 (24 h) | 1 s–30 jours |
| `maxEvents` | 1 000 | 1–10 000 (audit et HTTP chacun) |
| `maxIncidents` | 256 | 1–1 000 incidents résolus |
| `approvalTtlMs` | 120 000 (2 min) | 1 s–10 min |

Les événements sont purgés à la lecture et périodiquement. Les demandes d'approbation expirées sont purgées au plus tard au prochain cycle de maintenance, et sont refusées dès leur échéance. Les incidents actifs sont limités par le nombre de serveurs configurés, puis passent dans l'historique résolu lorsque la connexion redevient disponible. Les incidents utilisent des motifs fixes (`refresh_failed`, `connection_closed`, `credentials_expired`) et ne capturent pas les erreurs brutes. Avec `administration.historyFile`, les journaux, observations HTTP et incidents résolus survivent au redémarrage. Les demandes restent en mémoire. Voir [configuration SQLite](oauth-history.md#historique-du-dashboard).

Les champs optionnels `profiles.<nom>.tokenExpiresAt`, `http.adminTokenExpiresAt` et `servers.<nom>.credentialsExpireAt` acceptent un timestamp Unix en millisecondes et exigent une liaison configurée à un secret. Les deux premiers refusent les nouvelles authentifications à expiration. Pour un upstream, le gateway ferme la connexion et retire le catalogue à échéance, avec une vérification supplémentaire avant chaque appel. La rotation se fait via les variables d'environnement et la configuration opérateur, suivie d'un redémarrage. L'état `unbounded` indique une liaison sans échéance renseignée. Les valeurs des secrets, noms des variables d'environnement, commandes, URLs et chemins locaux ne sont pas inclus dans les nouvelles réponses d'administration.

## Métriques

L'audit regroupe les appels acceptés et refusés par outil et profil, et les jobs Code Mode. La latence p50/p95 est calculée sur les durées des événements conservés. Les appels amont amorcés par le gateway sont marqués `dispatched`. Pour les outils associés à un fournisseur web configuré, le coût estimé est additionné d'après `estimatedCostMicrosUsd`. Les autres appels et ceux dont l'estimation est inconnue sont comptés séparément. Ces estimations ne représentent pas des factures. Les appels rejetés avant dispatch n'ajoutent pas de coût estimé. Les requêtes HTTP sont comptées dans un historique séparé par surface, avec p95 et erreurs 4xx/5xx, y compris les refus d'authentification. Aucun chemin arbitraire, argument de recherche, token ou résultat n'est enregistré par ces métriques.

## Tests et performance

```bash
npm run test:load
npx playwright install --only-shell chromium
npm run test:dashboard
```

La CI exécute les tests standard, les tests Chromium, la charge de 1 000 appels, les tests de sécurité Docker et les benchmarks. Le test Chromium vérifie la connexion, la navigation, la recherche, les règles de profils, l'examen et l'approbation d'une demande, l'absence de stockage du jeton et le rendu sur mobile. Les tests d'API vérifient les permissions, la rétention, l'expiration, les coûts et les recommandations.

### Mesures locales

Node.js 24.15.0 sous Windows. Microbenchmark sur 1 000 outils et 100 répétitions après 20 échauffements, catalogue SQLite en mémoire.

| Opération | p50 avant → après | p95 avant → après |
| --- | ---: | ---: |
| Recherche FTS avec classement autorisé | 8,582 → 6,345 ms | 9,946 → 7,025 ms |
| Résolution de l'alias natif (1 000 grants) | 5,601 → 0,019 ms | 7,586 → 0,036 ms |

Les scores lexicaux sont calculés une seule fois par résultat avant tri. La résolution des alias met en cache les correspondances immuables entre grants et noms MCP, avec lecture du catalogue courant à chaque invocation. Les tests couvrent les grants directs, les refus et les changements de catalogue. Les valeurs sont des mesures locales du chemin ciblé et excluent le réseau.

Le test de charge démarre deux véritables fixtures MCP stdio de 500 outils chacune (catalogues paginés), puis réalise 1 000 appels Streamable HTTP, moitié native et moitié discovery, sur 10 clients concurrents. Un essai complet local a réussi les 1 000 appels en 1 437 ms (696 appels/s), p50 13,040 ms et p95 20,378 ms. Le quota a refusé 3 appels sur 8, la saturation a refusé 6 appels sur 8, puis un appel de récupération a réussi. Le test automatisé vérifie la cohérence et les refus attendus, sans imposer de seuil de vitesse dépendant de la machine.

Ces performances sont celles de fixtures locales avec des délais synthétiques. Elles dépendent du matériel, des fournisseurs, du volume de résultats et du mode d'accès.
