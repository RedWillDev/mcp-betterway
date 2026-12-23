# ADR 0001 — Localisation du Code Mode

Date : 2026-12-23  
Statut : architecture hybride retenue, prototype serveur expérimental validé localement en phase 5.

## Contexte

Le Code Mode, ou appel programmatique d'outils, permet au modèle de produire un script qui effectue plusieurs appels, filtre et réduit les résultats avant de les lui restituer. Il ne remplace ni MCP ni la validation des opérations.

Le projet doit fonctionner avec plusieurs clients, dont Hermes Agent, Codex et OpenCode.

## Options

| Critère | Runtime client | Runtime agrégateur |
| --- | --- | --- |
| Économie de contexte | Excellente avec découverte + filtrage | Excellente avec découverte + filtrage |
| Composition avec les outils internes du client | Naturelle si exposés au runtime | Indisponible sauf pont explicite et autorisé |
| Appels réseau client-gateway | Un appel par opération, parallélisable | Un dépôt de script + résultat, opérations à proximité du gateway |
| Intégration de l'UX et approbations du client | Naturelle | Doit être conçue explicitement |
| Compatibilité | Fonction des capacités du client | Tout client MCP capable d'appeler l'outil d'exécution |
| Runtime / gestion des secrets / maintenance | Pris en charge par le client pour son environnement | À concevoir et maintenir dans le projet |
| Gouvernance | Gateway peut toujours autoriser chaque appel | Centralisation du runtime, des quotas et de l'audit |
| Risque | Dépendance aux fonctionnalités et à l'isolation du client | Surface supplémentaire d'exécution de code non fiable |

La position du runtime ne suffit pas pour déterminer la consommation de tokens. Le catalogue visible, les outils chargés, les scripts, les résultats et le nombre de passages du modèle doivent être mesurés. Le gain réseau serveur dépend de la distance, du parallélisme, du temps des appels amont, du runtime et des appels de découverte. Sur un PC local, il peut être négligeable.

## Éléments de recherche

- Cloudflare MCP Portals offre un Code Mode serveur utilisant deux outils de recherche et d'exécution et prévoit des politiques d'activation/désactivation pour éviter l'imbrication avec le Code Mode client.
- Cloudflare rapporte approximativement 1 000 tokens pour une interface couvrant plus de 2 500 opérations API (cas Cloudflare, pas une mesure de MCP Betterway).
- Anthropic rapporte une réduction moyenne de tokens d'environ 37 % pour des tâches complexes avec ses appels programmatiques, comparés à ses appels traditionnels. Ces chiffres ne comparent pas deux emplacements d'exécution à conditions identiques.
- MCP documente également la composition programmatique côté client.
- Codex documente un Code Mode expérimental et des exclusions de visibilité des outils (direct, deferred, code_mode).
- OpenCode documente le Code Mode MCP et une option par serveur `codemode: false` pour exposer directement les outils.
- Hermes Agent expose un `execute_code` Python, mais les capacités MCP accessibles depuis son runtime sont dépendantes de la version et limitées dans le code examiné. Vérifier la version installée avant d'activer des intégrations. Ne pas traiter une proposition de fonctionnalité comme une capacité livrée.

Sources consultées le 23 décembre 2026 :

1. [Cloudflare — MCP server portals, politiques Code Mode](https://developers.cloudflare.com/agents/model-context-protocol/cloudflare/mcp-portal/)
2. [Cloudflare — Code Mode: give agents an entire API in 1,000 tokens](https://blog.cloudflare.com/code-mode-mcp)
3. [Anthropic — Introducing advanced tool use](https://www.anthropic.com/research/advanced-tool-use)
4. [MCP — Client best practices](https://github.com/modelcontextprotocol/modelcontextprotocol/blob/main/docs/docs/2026-07-28/develop/clients/client-best-practices.mdx)
5. [Codex — Configuration Reference](https://developers.openai.com/codex/config-reference/)
6. [OpenCode — Tools](https://opencode.ai/docs/tools/)
7. [Hermes — Runtime execute_code](https://github.com/NousResearch/hermes-agent/blob/main/tools/code_execution_tool.py)
8. [Model Context Gateway — Code Mode](https://spelech.github.io/model-context-gateway/user-guide/code-mode)

## Décision proposée

Architecture hybride : conserver les outils MCP standards, la découverte dynamique et un Code Mode serveur en option. Ne pas imposer le Code Mode serveur aux clients ayant un bon runtime natif. Le serveur doit permettre d'opter explicitement pour le mode choisi.

Configuration illustrative, propre à MCP Betterway :

```yaml
clients:
  codex: { mode: native }
  opencode: { mode: native }
  hermes: { mode: aggregator_code }
  other: { mode: discovery }
```

Ce sont des préférences simples pour une installation de référence, non des droits accordés par nom de client. Une configuration réelle vérifie les capacités, l'identité et les autorisations du client, et permet des overrides explicites. Le mode serveur ne doit pas être activé tant que son isolation et son pipeline d'autorisation n'ont pas été validés.

## Conséquences

- Une seule couche de registre, de routage et de politique réutilisée par les trois modes.
- Noyau fonctionnel avant l'implémentation du runtime serveur.
- Coût de maintenance supplémentaire accepté uniquement si les tests démontrent un bénéfice et si l'isolation est suffisante.
- Éviter les Code Modes imbriqués (client -> wrapper d'exécution -> autre runtime) sauf besoin explicite et analysé.
- Documenter les incompatibilités et les limites au lieu de déclarer une compatibilité non testée.

Aucun benchmark contrôlé client vs agrégateur avec les mêmes outils, modèle et tâches n'a été identifié dans cette recherche initiale. Voir [plan de benchmark](../benchmark.md).

## Validation phase 5

Le Code Mode serveur repose sur QuickJS/Wasm et un conteneur Docker éphémère, avec broker TypeScript et séparation explicite des trois surfaces. Le benchmark synthétique local mesure les résultats transportés et le temps de trois modes sur les mêmes deux upstreams MCP. Le filtrage serveur réduit fortement le volume retourné au client, mais le démarrage du conteneur augmente la latence locale. Le mode reste optionnel et réservé aux installations locales expérimentales avant revue indépendante de sécurité. Voir [mesures et contrat](../codemode.md).
