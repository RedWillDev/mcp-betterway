# Environnement Docker de développement (optionnel)

Ce conteneur est destiné au développement, **pas** à exécuter des scripts Code Mode non fiables. Il monte uniquement le dépôt en écriture et utilise des volumes distincts pour les dépendances Linux et l'état de Codex. Aucun socket Docker, dossier personnel Windows ni secret de l'hôte n'est monté. Les permissions internes du client restent en vigueur.

Depuis PowerShell, dans la racine du dépôt, après avoir ouvert Docker Desktop et vérifié `docker info` :

```powershell
docker compose -f compose.dev.yaml run --rm --build dev
```

Dans le conteneur :

```bash
npm install
npm test
codex login --device-auth
codex --sandbox workspace-write --ask-for-approval on-request
```

Suivre le lien d'authentification dans le navigateur soi-même. Ne jamais transmettre de code, token ou fichier d'authentification dans le chat. Le login est stocké dans un volume Docker local privé. La session Codex dans le conteneur est une nouvelle session ; reprendre depuis le README, AGENTS.md et la roadmap. Pour les tâches durables, utiliser `/goal` avec les critères de validation.

Ne pas retirer les sandbox et protections par défaut si la sandbox interne ne fonctionne pas dans Docker. Utiliser une configuration Dev Containers compatible ou une session locale autorisée. Le Docker CLI de la session ChatGPT actuelle peut rester inaccessible même si Docker Desktop est actif ; la commande de lancement doit alors être exécutée par l'utilisateur dans son terminal.

Les conteneurs de travail ne doivent jamais monter le socket Docker ou l'intégralité du profil utilisateur. Ne pas ajouter de credentials de production. Une installation par npm a lieu dans le volume Linux, sans écraser un `node_modules` Windows.
