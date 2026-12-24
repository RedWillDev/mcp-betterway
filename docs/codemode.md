# Code Mode serveur isolé (phase 5)

Prototype expérimental local, désactivé par défaut. Le broker TypeScript exécute chaque script JavaScript dans un contexte QuickJS/Wasm neuf à l'intérieur d'un conteneur Docker éphémère. Le Code Mode ne peut être demandé que sur la surface MCP dédiée par un profil explicitement configuré.

## Installation et activation

Depuis la racine du dépôt, construire l'image et récupérer son ID immuable.

```bash
docker build -t betterway-codemode:local sandbox
docker image inspect betterway-codemode:local --format '{{.Id}}'
```

Copier `config.example.json` vers `config.local.json`, ajouter `codeMode` avec l'identifiant exact `sha256:…` et les profils autorisés. Pour tester une agrégation alpha/beta avec le profil de démonstration `developer`, l'opérateur peut ajouter le groupe `research` à ce profil.

```json
{"codeMode":{"image":"sha256:<identifiant-de-l-image>","profiles":["developer"]}}
```

Exemple de configuration MCP stdio pour un client compatible, avec la racine du dépôt comme répertoire de travail.

```json
{
  "command": "node",
  "args": ["src/main.ts", "--config", "config.local.json", "--profile", "developer", "--mode", "codemode"]
}
```

Pour Streamable HTTP, démarrer `node src/main.ts --config config.local.json --http` avec la configuration d'authentification du [README](../README.md) et utiliser `http://127.0.0.1:8765/mcp/codemode`. La surface native reste adaptée aux clients qui disposent de leur propre Code Mode, et discovery reste accessible aux clients qui chargent les schémas à la demande. Les intégrations ont été vérifiées avec le SDK MCP public via stdio et HTTP. Le comportement spécifique de chaque client (Codex, Hermes, OpenCode) dépend de sa version et de sa configuration.

## Contrat `execute_code`

L'outil reçoit `{ "code": "…" }`, un corps de fonction JavaScript asynchrone. `return` renvoie une valeur JSON au client. Les signatures ci-dessous décrivent les capacités accessibles. Le code envoyé utilise la syntaxe JavaScript.

```ts
type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type ToolSummary = { id: string; name: string; server: string; description: string; tags: string[]; groups: string[] };
interface Tools {
  search(query: string, limit?: number, filters?: { server?: string; group?: string }): Promise<ToolSummary[]>;
  schema(id: string): Promise<{ id: string; inputSchema: Json; outputSchema?: Json }>;
  call(id: string, args: Record<string, Json>): Promise<{ content: Json[]; structuredContent?: Json; isError?: boolean }>;
  webSearch(args: { query: string; limit?: number; provider?: string }): Promise<Json>;
}
```

Exemple de script qui charge les schémas autorisés, appelle en parallèle les outils `echo` disponibles et retourne uniquement leurs textes.

```js
const found = await tools.search("echo", 4);
const schemas = await Promise.all(found.map(tool => tools.schema(tool.id)));
const results = await Promise.all(schemas.map(tool =>
  tools.call(tool.id, {text: "bonjour"})
));
return results.map(result => result.content[0].text);
```

Les erreurs broker sont des exceptions avec `code` et, pour une confirmation opérateur, `approvalId`. Un script peut les traiter en `try/catch` et restituer ces champs à l'utilisateur. Une erreur broker non traitée est renvoyée avec son code de confiance et son identifiant d'approbation éventuel. Les autres exceptions renvoient `SCRIPT_ERROR`. Pour un appel sensible, l'opérateur approuve l'identifiant via l'API admin HTTP, puis le script doit être relancé avec les mêmes arguments. Les confirmations sont à usage unique et l'effet autorisé est toujours celui défini par l'administrateur. En stdio, les opérations sensibles sont refusées.

`tools.webSearch` est disponible lorsque la configuration et le profil autorisent la recherche universelle. Ses appels utilisent les mêmes quotas et règles de fallback que [la surface web](web-search.md). Le broker ne propose pas de capacité d'exécuter un autre Code Mode.

## Limites par job

| Limite | Valeur |
| --- | --- |
| Source / résultat JSON | 16 Kio / 64 Kio |
| Demandes broker / simultanées | 16 / 4 |
| Trafic JSON sur stdio | 2 Mio dans chaque sens, une ligne au plus 320 Kio |
| Jobs | 2 par instance du gateway, 1 par profil, 20 démarrages par profil/minute |
| Délai absolu broker | 20 s, plus nettoyage Docker borné |
| QuickJS | Heap 16 Mio, pile 256 Kio, 2 s d'exécution continue, 15 s de fenêtre d'interruption |
| Conteneur | 128 Mio de mémoire sans swap, 0,5 CPU, 10 s CPU par processus, 32 processus |

Les appels amont gardent les limites du gateway. Une recherche universelle avec fallback peut déclencher au plus deux appels amont dans une demande broker. Une annulation arrête le job et est propagée aux appels en attente. Un effet externe déjà commis ne peut pas être annulé par le broker. Les appels et jobs sont audités sans source, arguments, résultats ni messages détaillés.

Le broker valide un seul résultat, puis attend la fin du flux et un code de sortie nul. Une sortie incomplète, des données supplémentaires ou une fin anormale invalident le résultat. Le délai du job couvre cette attente.

Le runner ne reçoit aucun secret, montage ou accès réseau. Son moteur JavaScript n'expose aucun module natif, environnement ou système de fichiers. Le broker vérifie chacune de ses requêtes et n'exécute jamais le code sur le host. Docker est une frontière supplémentaire, avec image figée, utilisateur non privilégié et protections détaillées dans [sandbox.md](sandbox.md). Cette implémentation est un prototype local, avec revue indépendante et étude d'une isolation renforcée avant un déploiement public ou multi-tenant à confiance faible.

## Tests et benchmark reproductibles

PowerShell :

```powershell
$env:BETTERWAY_SANDBOX_IMAGE = docker image inspect betterway-codemode:local --format '{{.Id}}'
npm run test:codemode
npm run benchmark:codemode
```

Bash :

```bash
export BETTERWAY_SANDBOX_IMAGE=$(docker image inspect betterway-codemode:local --format '{{.Id}}')
npm run test:codemode
npm run benchmark:codemode
```

Les tests vérifient les trois surfaces, deux upstreams MCP, les grants et refus, les approbations, les quotas, les imports, l'accès aux secrets et fichiers sentinelles, l'accès réseau, les limites heap/pile/CPU, les délais, la taille du résultat, l'admission et l'isolation des jobs. Ils inspectent aussi les paramètres Docker effectifs et vérifient le nettoyage après annulation. L'absence de l'image déclenche un refus.

Le benchmark local compare deux lectures MCP renvoyant 80 enregistrements chacune, puis sélectionne un identifiant par serveur. Trois essais par mode, même corpus, transport client HTTP et upstream stdio. Node 24.15.0, Docker Desktop Linux moteur 28.5.1, QuickJS Emscripten 0.32.0, encodage `o200k_base`.

| Mode | Temps médian | Appels MCP client | Tokens des résultats transportés | Tokens sélectionnés pour le modèle |
| --- | ---: | ---: | ---: | ---: |
| Native (résultats complets) | 12,23 ms | 2 | 7 068 | 7 068 |
| Code Mode client simulé | 8,12 ms | 2 | 7 068 | 9 |
| Code Mode serveur | 950,55 ms | 1 | 24 | 9 |

Les tokens sont ceux de la sérialisation des résultats MCP ou de la valeur sélectionnée. Le coût des déclarations d'outils, des scripts et des requêtes, les enveloppes réseau, la latence du modèle et la qualité d'une réponse complète sont hors mesure. Dans ce cas local, le démarrage du conteneur représente un surcoût important. Le filtrage côté serveur réduit les résultats transportés et le nombre d'allers-retours client, tandis que le runtime client simulé conserve le même résultat sélectionné. Les chiffres sont des observations locales, à reproduire sur les charges et clients réels avant de prendre une décision de performance.

Un essai réseau supplémentaire a agrégé les deux fournisseurs MCP publics de la phase 4 au sein d'un seul job isolé (configuration `config.web-search.example.json`, profil `researcher` activé pour Code Mode). Le script a lancé les deux appels `tools.webSearch` en parallèle pour « Node.js SQLite documentation », limite 2 par fournisseur, et a retourné uniquement le fournisseur et le nombre de résultats. Exa et Purili ont chacun retourné 2 résultats, en 1 192 ms pour le job entier. La disponibilité externe peut évoluer et cet essai réseau n'est pas exigé par la CI.
