# Installer MCP Betterway et vérifier le premier appel

## Installation avec Docker

Téléchargez [compose.yaml](https://github.com/RedWillDev/mcp-betterway/releases/download/v1.5.7/compose.yaml) dans un dossier privé. Démarrez Docker Desktop en mode conteneurs Linux. Depuis ce dossier, créez les deux jetons une seule fois dans PowerShell.

```powershell
if (Test-Path .env) { throw "Conservez le fichier .env existant." }
@(
  "BETTERWAY_CLIENT_TOKEN=$([guid]::NewGuid().ToString('N'))"
  "BETTERWAY_ADMIN_TOKEN=$([guid]::NewGuid().ToString('N'))"
) | Set-Content .env -Encoding ascii
```

Le Compose utilise `ghcr.io/redwilldev/mcp-betterway:1.5.7`. Si GitHub Container Registry exige une connexion, téléchargez l’[archive Linux amd64](https://github.com/RedWillDev/mcp-betterway/releases/download/v1.5.7/betterway-1.5.7-linux-amd64.tar.gz) et sa [somme SHA-256](https://github.com/RedWillDev/mcp-betterway/releases/download/v1.5.7/betterway-1.5.7-linux-amd64.tar.gz.sha256) dans le même dossier. Vérifiez et importez l’image avant le démarrage.

```powershell
$archive = 'betterway-1.5.7-linux-amd64.tar.gz'
$expected = (Get-Content "$archive.sha256" -Raw).Split(' ')[0]
if ((Get-FileHash $archive -Algorithm SHA256).Hash -ne $expected) { throw "Empreinte invalide" }
docker load -i $archive
```

Démarrez avec `docker compose up -d --wait`. Le service `relay` transmet les connexions du PC au port local de Betterway dans le conteneur. Les deux services utilisent la même image. Le [dashboard](http://127.0.0.1:8767/admin) demande le jeton admin. Le volume `history` conserve l’historique. Pour arrêter, utilisez `docker compose down`.

Pour Codex, définissez `BETTERWAY_CLIENT_TOKEN` dans l’environnement qui lance le client. Le fichier `.env` est lu par Compose. Ajoutez cette section à `config.toml`.

```toml
[mcp_servers.betterway]
url = "http://127.0.0.1:8767/mcp/discovery"
bearer_token_env_var = "BETTERWAY_CLIENT_TOKEN"
```

Le profil `reader` donne accès à `alpha:echo` pour vérifier la connexion. Pour vos fournisseurs, montez une configuration de confiance sur `/app/config.json` avec la ligne prévue dans le Compose. Conservez le port interne 8767 et les noms des deux variables de jeton. L’image contient le moteur TypeScript et les dépendances de production.

## 1. Installer la version stable

Installez Git et Node.js 24 LTS (24.15.0 ou supérieur). Ces commandes fonctionnent dans PowerShell et dans un terminal Unix. Docker est nécessaire uniquement pour les tests Docker, la compilation Rust et le Code Mode serveur.

```sh
node --version
git clone --branch v1.5.7 --depth 1 https://github.com/RedWillDev/mcp-betterway.git
cd mcp-betterway
npm ci --ignore-scripts
npm run typecheck
npm run demo
```

Le dépôt contient deux fournisseurs locaux de démonstration. Le test suivant lance Betterway et ces fournisseurs par stdio, puis ferme les processus. Gardez le terminal dans la racine du dépôt.

## 2. Vérifier la connexion MCP et les permissions

Enregistrez le script suivant dans `check-local.mjs` à la racine du dépôt.

```js
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

const client = new Client({ name: "check-local", version: "1.0.0" });
const transport = new StdioClientTransport({
  command: process.execPath,
  args: ["src/main.ts", "--config", "config.example.json",
    "--profile", "developer", "--mode", "discovery"]
});
try {
  await client.connect(transport);
  const { tools } = await client.listTools();
  assert.ok(tools.some(tool => tool.name === "call_tool"));
  const invoke = id => client.callTool({
    name: "call_tool", arguments: { id, arguments: { text: "bonjour" } }
  });
  const result = await invoke("alpha:echo");
  assert.equal(result.content[0].text, "alpha:bonjour");
  assert.equal((await invoke("beta:echo")).isError, true);
  console.log("alpha:bonjour | beta:echo refusé");
} finally {
  await client.close();
}
```

Exécutez `node check-local.mjs`. Le résultat attendu est `alpha:bonjour | beta:echo refusé`. Le profil `developer` a accès au groupe `core`. Le groupe `research` de `beta:echo` appartient au profil `researcher`.

## 3. Connecter Codex

Dans le fichier `config.toml` de Codex, ajoutez cette section en remplaçant le chemin par celui du dépôt. Sous Windows, utilisez des barres obliques comme dans l’exemple. Si `node` est absent du PATH de Codex, récupérez son chemin avec `node -p "process.execPath"` et utilisez-le comme commande.

```toml
[mcp_servers.betterway]
command = "node"
cwd = "C:/Projets/mcp-betterway"
args = ["src/main.ts", "--config", "config.example.json", "--profile", "developer", "--mode", "discovery"]
startup_timeout_sec = 30
tool_timeout_sec = 30
```

Redémarrez Codex et vérifiez l’entrée avec `codex mcp list`. Dans une session, demandez « Utilise Betterway pour appeler alpha:echo avec le texte bonjour ». Codex lance le serveur à la demande. Pour un autre client, reprenez la commande, les arguments et le répertoire de travail. [Compatibilité des clients](compatibility.md) · [Configuration MCP de Codex](https://developers.openai.com/codex/mcp/)

## 4. Brancher un fournisseur réel

Créez `config.local.json` à partir de `config.example.json`. Remplacez les fournisseurs de test par vos serveurs de confiance et accordez uniquement les outils nécessaires dans `tools`. Les identifiants suivent la forme `serveur:outil`. Dans Codex, remplacez le nom du fichier et le profil dans `args`. Pour un fournisseur HTTP, utilisez son URL HTTPS et un nom de variable d’environnement dans `tokenEnv`. Gardez les secrets hors du dépôt.

Pour l’historique persistant, indiquez `administration.historyFile` dans un dossier privé accessible en écriture. Si tous les supports échouent, les appels amont peuvent retourner `BUSY` jusqu’à la reprise. [OAuth et historique](oauth-history.md) · [Administration HTTP](administration.md)

## 5. Gmail en lecture seule

**L’installation seule ne donne pas accès à la boîte de réception.** Google propose un serveur MCP officiel. Pour un compte personnel, suivez la procédure Google pour activer Gmail et son service MCP, créer un client OAuth destiné aux agents et autoriser votre compte. Limitez l’autorisation à `https://www.googleapis.com/auth/gmail.readonly`. Les comptes Workspace peuvent nécessiter l’accord de l’administrateur. [Configuration Gmail MCP](https://developers.google.com/workspace/gmail/api/guides/configure-mcp-server) · [Autorisations Gmail](https://developers.google.com/workspace/gmail/api/auth/scopes)

Betterway impose une origine commune aux endpoints OAuth du fournisseur. Google utilise des domaines distincts pour l’autorisation et l’échange de jetons. Utilisez un jeton d’accès Google obtenu séparément avec un client OAuth de confiance. Fournissez-le dans l’environnement du processus qui lance Betterway, sous le nom `BETTERWAY_GMAIL_TOKEN`. Renouvelez le jeton à expiration et relancez le serveur. [OAuth Google](https://developers.google.com/identity/protocols/oauth2/web-server)

Voici un exemple minimal pour `config.local.json`. Choisissez le profil `reader` dans la configuration de Codex. L’endpoint `v1self` convient aux clients sans formulaire de consentement MCP.

```json
{
  "servers": {
    "gmail": {
      "transport": "http",
      "url": "https://gmailmcp.googleapis.com/mcp/v1self",
      "tokenEnv": "BETTERWAY_GMAIL_TOKEN"
    }
  },
  "tools": [
    { "id": "gmail:get_draft", "groups": ["mail"], "effect": "read" }
  ],
  "profiles": { "reader": { "groups": ["mail"] } }
}
```

Demandez à Codex de rechercher `get_draft` via `search_tools`. Pour lire un brouillon, il faut son identifiant `draftId`. La découverte publique a été vérifiée sans connexion à une boîte mail. Le test a accepté `get_draft` et refusé `get_message`, `list_labels` et `search_threads`, dont les schémas contiennent des formats numériques non pris en charge. Pour lire les messages reçus, il faut un fournisseur Gmail MCP compatible avec les schémas de Betterway. Un connecteur local de confiance peut être déclaré en stdio. [Catalogue Google](https://developers.google.com/workspace/guides/mcp-server-tools)

## Dépannage

- Si Codex ne voit aucun outil, vérifiez le répertoire de travail, la version de Node et le profil. Testez d’abord `node check-local.mjs`.
- Si un outil manque, vérifiez la règle exacte, le groupe et le schéma publié par le fournisseur. Les outils dont les schémas sont incompatibles sont exclus.
- Si Gmail refuse un appel, vérifiez le jeton, son expiration, le scope et l’activation du service MCP. Évitez de copier les jetons ou les messages dans les journaux de diagnostic.
