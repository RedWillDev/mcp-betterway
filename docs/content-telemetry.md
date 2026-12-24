# Ressources, prompts et télémétrie — v1.4.0

## Droits par profil

Ajouter les règles suivantes à la configuration locale, en adaptant les noms du serveur et des profils existants. Les autorisations sont explicites, par paire serveur/identifiant. Un profil doit être nommé dans chaque règle pour accéder à son contenu.

```json
{
  "resources": [
    {"server":"alpha","uri":"docs://public","profiles":["researcher"]}
  ],
  "prompts": [
    {"server":"alpha","name":"summary","profiles":["researcher"]}
  ],
  "telemetry": {
    "prometheus":true,
    "otlpEndpoint":"http://127.0.0.1:4318/v1/traces"
  }
}
```

Le client utilise les identifiants retournés par `resources/list` et `prompts/list` pour `resources/read` et `prompts/get`. Les URI et noms publics sont stables et propres au serveur. Les trois modes MCP appliquent les mêmes règles. Les profils sans règle pour une catégorie ne l'annoncent pas. Les droits sur les outils restent indépendants. Les ressources sont lues via le serveur MCP d'origine, sans accès direct du gateway au fichier ou à l'URL. Une ressource inconnue ou interdite produit la même erreur `-32602`. [Spécification MCP](https://modelcontextprotocol.io/specification/2026-07-28/server/resources)

Les listes suivent les pages amont (64 pages, 10 000 entrées et 8 Mio par catégorie et serveur). Les pages publiques contiennent jusqu'à 50 entrées et 256 Kio. Les modèles d'URI et abonnements sont hors périmètre. Les notifications amont déclenchent une actualisation. Un échec de synchronisation du contenu le rend indisponible jusqu'à la prochaine actualisation. Les outils restent accessibles si leur synchronisation réussit.

Les arguments déclarés des prompts acceptent des chaînes de 4 096 unités UTF-16 au maximum, dans une enveloppe de 64 Kio. Les arguments obligatoires sont vérifiés. Les ressources intégrées ou liées exigent une autorisation séparée sur le même serveur. Un résultat de lecture dont l'URI diffère de celle demandée est refusé. Les réponses sont limitées à 256 Kio et 64 niveaux. Les lectures et rendus partagent les quotas, la concurrence et les délais des outils. Le journal enregistre des catégories génériques. Le contenu retourné reste une donnée externe à traiter comme telle.

## Prometheus

Activer `telemetry.prometheus` et configurer `http.adminTokenEnv` en mode HTTP. Le scrape utilise le jeton opérateur, via un fichier protégé sur la machine locale. Exemple pour Prometheus sur le même hôte.

```yaml
scrape_configs:
  - job_name: betterway
    metrics_path: /metrics
    authorization:
      type: Bearer
      credentials_file: /run/secrets/betterway-admin
    static_configs:
      - targets: ["127.0.0.1:8765"]
```

- `betterway_mcp_requests_total` compte les méthodes MCP et leurs succès ou erreurs.
- `betterway_mcp_duration_seconds` mesure leur durée avec un histogramme.
- `betterway_http_requests_total` compte les requêtes par surface et classe de statut HTTP.

Les compteurs sont propres au processus et repartent à zéro au redémarrage. Le stockage des séries relève de Prometheus. La route `GET /metrics` utilise les contrôles Host et Origin du gateway, avec authentification opérateur. Les profils ordinaires sont refusés.

## OpenTelemetry

`telemetry.otlpEndpoint` active les traces en stdio et HTTP, indépendamment de Prometheus. Utiliser un collecteur OTLP HTTP/JSON sur `/v1/traces`, en HTTPS ou en HTTP sur loopback. Les URL avec identifiants, paramètres ou fragments sont refusées. Les variables de headers OTLP sont incompatibles avec ce mode. Les exports utilisent des lots de 64 spans, une file de 512 et un délai d'export borné. Les traces peuvent être perdues en cas de saturation ou d'indisponibilité du collecteur.

Les spans racine portent le nom de la méthode MCP, la durée et le statut. Les attributs sont fixes. Aucun argument, identifiant de profil, jeton, nom d'outil, URI de ressource, texte de prompt ou résultat n'est ajouté aux métriques ou aux traces. Les deux exports sont désactivés par défaut.

Le test `node --test tests/content.test.ts` utilise des serveurs MCP stdio et Streamable HTTP, un collecteur HTTP local et un scrape authentifié. Il vérifie notamment les refus, les collisions de noms, les quotas, les données exportées et l'absence de valeurs sensibles. [Prometheus](https://github.com/prometheus/client_js) · [Export OTLP](https://open-telemetry.github.io/opentelemetry-js/modules/_opentelemetry_exporter-trace-otlp-http.html)
