# Compatibilité MCP — v1.0.0

## Résultats vérifiés

Les tests utilisent des requêtes publiques ou des fixtures locales et des jetons de test. Les configurations de test des véritables clients sont isolées de leurs profils personnels. Aucun appel de modèle n'est requis.

| Client | Version testée | Validation |
| --- | --- | --- |
| SDK MCP TypeScript v1 | 1.32.3 | Négociation historique, stdio discovery, HTTP native authentifié, appels positifs et refus |
| SDK MCP TypeScript v2 | 2.6.0 | Négociation épinglée 2026-07-28 en stdio et HTTP, appels et refus |
| Codex CLI | 0.162.1 | App-server réel, découverte stdio, appel natif HTTP, `execute_code` HTTP avec image isolée, outil interdit refusé |
| Hermes Agent | 0.21.6+675.g79b45d1 | Connecteur installé, découverte, appels autorisés et refus en stdio et HTTP authentifié via son propre gestionnaire MCP |
| OpenCode | 1.19.6 | CLI réelle, état connecté pour les deux transports |
| Exa et Purili (serveurs amont) | Endpoints MCP publics | Appels de recherche réels et statistiques Purili, après durcissement |

Le test Codex utilise le protocole JSON-RPC de l'app-server pour lister les serveurs et appeler les outils depuis un thread éphémère. Le test Hermes utilise les fonctions du client MCP installé dans une configuration locale temporaire, pour éviter de modifier la configuration personnelle ou de réinstaller ses dépendances. Avec son interpréteur installé, le test appelle également un outil et vérifie un refus via la session MCP Hermes. Le CLI OpenCode vérifie la connexion des deux serveurs. Le comportement d'un modèle dans chaque client et les intégrations OAuth tierces ne font pas partie de cette mesure.

## Configuration client

Pour un serveur stdio, utiliser le chemin complet vers `src/main.ts` et `config.local.json`, ou fixer le répertoire de travail à la racine du dépôt. Depuis v1.0.0, les répertoires de travail amont stdio et le chemin relatif du registre persistant sont résolus depuis le dossier du fichier de configuration afin que les clients puissent lancer la même configuration depuis différents projets. Le profil suivant est choisi par l'opérateur du processus. Les profils HTTP sont choisis par leur jeton Bearer.

### Codex

Exemple `config.toml` avec un répertoire de travail à adapter localement :

```toml
[mcp_servers.betterway]
command = "node"
args = ["src/main.ts", "--config", "config.local.json", "--profile", "developer", "--mode", "native"]
cwd = "/chemin/vers/mcp-betterway"
startup_timeout_sec = 30
tool_timeout_sec = 30
```

En HTTP, remplacer cette entrée par `url = "http://127.0.0.1:8765/mcp/native"` et `bearer_token_env_var = "BETTERWAY_DEV_TOKEN"`. Voir [documentation Codex](https://developers.openai.com/codex/config-reference/).

### Hermes

```yaml
mcp_servers:
  betterway:
    command: node
    args: [src/main.ts, --config, config.local.json, --profile, developer, --mode, discovery]
    cwd: /chemin/vers/mcp-betterway
```

Pour HTTP, utiliser `url: http://127.0.0.1:8765/mcp/discovery` et `headers: {Authorization: "Bearer ${BETTERWAY_DEV_TOKEN}"}` selon la [configuration Hermes](https://github.com/NousResearch/hermes-agent/blob/main/apps/docs/content/en/reference/mcp-config-reference.md).

### OpenCode 1.x

```json
{
  "mcp": {
    "betterway": {
      "type": "local",
      "command": ["node", "/chemin/vers/mcp-betterway/src/main.ts", "--config", "/chemin/vers/mcp-betterway/config.local.json", "--profile", "developer", "--mode", "native"],
      "enabled": true
    }
  }
}
```

Pour HTTP, utiliser `type: "remote"`, `url` vers `/mcp/native`, `oauth: false` et un en-tête `Authorization` alimenté par l'opérateur. Les versions 2.x emploient une structure de configuration différente. Voir [documentation OpenCode](https://opencode.ai/docs/mcp-servers).

Pour les clients ayant leur propre Code Mode ou une découverte native, utiliser `/mcp/native`. Le mode serveur s'utilise explicitement via `/mcp/codemode` ou `--mode codemode` sur un profil configuré. Le Code Mode reste expérimental et local.

## Reproduction

```bash
npm test
npm run test:live
npm run test:compat-codex
npm run test:compat-clients -- hermes
npm run test:compat-clients -- opencode
```

Les deux derniers scripts exigent les clients installés. `BETTERWAY_CODEX_BINARY`, `BETTERWAY_HERMES_BINARY` et `BETTERWAY_OPENCODE_BINARY` permettent de sélectionner un exécutable. Pour une installation Hermes Windows gérée avec environnement isolé, `BETTERWAY_HERMES_PYTHON` désigne l'interpréteur de dépendances installé et `BETTERWAY_HERMES_SOURCE` le checkout Hermes. Le test Codex utilise aussi `BETTERWAY_SANDBOX_IMAGE` si l'image expérimentale est disponible. La CI exécute les tests SDK et les versions épinglées Codex et OpenCode.
