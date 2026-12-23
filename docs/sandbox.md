# Sandbox : développement et Code Mode serveur

Statut : conception. Les commandes sont des tests de faisabilité, pas un runtime livré.

## 1. Sandbox de développement

Distincte du runtime de l'agrégateur. L'agent de développement travaille dans un workspace dédié au dépôt et conserve des permissions limitées. Pour un environnement Codex CLI compatible, réglages proposés dans la configuration utilisateur :

```toml
sandbox_mode = "workspace-write"
approval_policy = "on-request"

[sandbox_workspace_write]
network_access = false
```

Les règles existantes ou administrées priment. Les installations, accès réseau ou opérations hors workspace nécessitent les autorisations appropriées. Ne pas désactiver les protections pour faire fonctionner le projet.

Sur Windows : vérifier Node.js, Git, Docker Desktop si nécessaire et le moteur Linux (`docker info`, puis `docker run --rm hello-world`). Une erreur de connexion Docker ne prouve pas à elle seule que Docker est absent : il peut être arrêté ou non accessible à la session.

## 2. Runtime Code Mode serveur

But : exécuter des scripts générés par un modèle et autoriser uniquement les capacités confiées au job. Ce code doit être considéré comme non fiable.

```mermaid
flowchart LR
  M[Client MCP] -->|Script + identifiant de session| H[Orchestrateur de confiance]
  H -->|Code et stubs limités| S[Sandbox éphémère]
  S <-->|RPC borné et contrôlé| B[Broker de confiance]
  B --> P[Validation / autorisation / quotas / confirmation]
  P --> A[MCP et API autorisés]
  B --> S
  S -->|Résultat borné| H
  H --> M
```

Le broker possède les connexions MCP et récupère les credentials depuis un store approprié, jamais depuis le script ni depuis son environnement. Les appels du code au broker passent par une interface restreinte (p. ex. RPC sur stdio). Ne pas donner au code un shell du host, un socket Docker ou un réseau libre.

### Règles d'isolation minimales

- Processus/conteneur éphémère sans privilèges ; pas de root, pas de capabilities superflues.
- Pas de montage du host ni d'accès aux fichiers personnels ; image en lecture seule et scratch temporaire borné si nécessaire.
- Pas de réseau direct depuis le script. Egress accordé au broker selon des destinations et des outils autorisés.
- Bornes CPU, mémoire, processus, temps, nombre d'appels, concurrence et sortie ; annulation propagée lorsque possible sans supposer qu'un effet externe déjà commis est réversible.
- Validation du schéma, autorisation authentifiée et approbation par opération, même au sein d'une boucle et même si l'outil amont annonce être read-only.
- Protection des erreurs/logs : pas de clé, de token ni de secret exposé.
- Pas de relance automatique d'une écriture ; contrôle d'idempotence et confirmations selon l'effet.
- Pas d'installation de paquets ni d'import dynamique arbitraire dans le runtime initial. Bibliothèques autorisées fournies par une image figée.
- Séparation stricte des utilisateurs/jobs ; ne jamais réutiliser un état entre tenants.
- Limiter le nombre d'emplois actifs et les coûts cumulés ; tester les flux d'approbation, de timeout et de refus.

### Prototype Docker sous Windows (PowerShell)

Après autorisation réseau, récupérer une image Node pour un test local :

```powershell
docker pull node:24-alpine

docker run --rm `
  --network none `
  --read-only `
  --memory 256m `
  --cpus 0.5 `
  --pids-limit 64 `
  --cap-drop ALL `
  --security-opt no-new-privileges `
  --user node `
  node:24-alpine `
  node -e "console.log('Sandbox OK')"
```

Ce test ne démontre ni l'absence de vulnérabilité ni l'existence d'un broker. Ne pas monter le répertoire du projet dans le conteneur qui exécutera du code non fiable ; la sandbox de développement est un environnement distinct. Pour un déploiement, figer les images par digest, vérifier les mises à jour de sécurité et tester les limites effectives. Docker est une première étape et non une frontière absolue.

## 3. Choix de runtimes à étudier

| Option | Position |
| --- | --- |
| Node.js vm seul | Pas une frontière de sécurité pour code hostile |
| WebAssembly (Wasmtime, etc.) | Isolation à capacités, vérifier les imports et limites |
| Docker durci | PoC local ; analyser le modèle de menace |
| gVisor | Isolation renforcée à étudier sous Linux |
| Firecracker/micro-VM | Option pour multi-tenants à risque élevé |
| Workers isolés ou sandbox cloud managée | Alternative hébergée avec contrôle coût, confidentialité, transport |

## 4. Tests de sécurité avant activation

- Tentative de lecture d'une donnée sentinelle hors sandbox et d'un secret non fourni : refus.
- Tentative d'accès réseau non autorisé : refus.
- Boucle infinie, saturation mémoire, fork excessif, sortie excessive : arrêt borné.
- Appel d'un outil inconnu, non autorisé ou avec arguments invalides : refus sans effet.
- Demande d'écriture sans approbation requise : refus avant appel.
- Séparer deux sessions ; vérifier qu'aucune donnée ne traverse leur état d'exécution.
- Vérifier les traces et résultats expurgés.
- Valider les limitations d'isolation du runtime choisi, effectuer une revue de sécurité indépendante avant toute ouverture publique du service.

## Références

- [Codex Configuration Reference](https://developers.openai.com/codex/config-reference/)
- [Docker rootless mode](https://docs.docker.com/engine/security/rootless/)
- [Cloudflare — Build a Code Mode MCP server](https://developers.cloudflare.com/agents/model-context-protocol/guides/build-codemode-mcp-server/)
- [MCP — Client best practices](https://github.com/modelcontextprotocol/modelcontextprotocol/blob/main/docs/docs/2026-07-28/develop/clients/client-best-practices.mdx)
