# OAuth fournisseurs et historique SQLite — v1.5.7

## Connexion à un serveur MCP

Configurer un client préenregistré sur un serveur Streamable HTTP. Les deux flux sont optionnels et exclusifs de `tokenEnv`. L'identité appartient au serveur amont configuré. Les profils Betterway continuent d'appliquer les règles locales d'accès aux outils, ressources et prompts.

Pour un compte de service, fournir le secret dans la variable d'environnement indiquée. Exemple de bloc dans `servers`.

```json
{
  "docs": {
    "transport": "http",
    "url": "https://mcp.example.org/mcp",
    "oauth": {
      "flow": "client_credentials",
      "issuer": "https://login.example.org",
      "clientId": "betterway-service",
      "clientSecretEnv": "BETTERWAY_DOCS_SECRET",
      "scope": "docs.read"
    }
  }
}
```

Le client utilise `client_secret_basic`. Les jetons de service restent en mémoire et sont redemandés avant expiration. Pour une connexion interactive, enregistrer un client public avec PKCE S256 et l'URI de retour exacte `http://127.0.0.1:8766/callback`. Exemple de configuration à compléter avec les profils et les règles.

```json
{
  "database": "./betterway.sqlite",
  "servers": {
    "docs": {
      "transport": "http",
      "url": "https://mcp.example.org/mcp",
      "oauth": {
        "flow": "authorization_code",
        "issuer": "https://login.example.org",
        "clientId": "betterway-public",
        "scope": "docs.read offline_access",
        "redirectPort": 8766,
        "keyEnv": "BETTERWAY_OAUTH_KEY"
      }
    }
  },
  "administration": {"historyFile":"./history.sqlite"}
}
```

Fournir à `BETTERWAY_OAUTH_KEY` une clé aléatoire de 32 octets représentée par 64 caractères hexadécimaux. Conserver cette clé hors de la base et la fournir au processus de connexion et au gateway. Utiliser une nouvelle clé dédiée, puis la conserver pour les redémarrages. Lancer la connexion avant le gateway.

```bash
npm run oauth:login -- --config config.local.json --server docs
```

Ouvrir l'adresse locale à usage unique affichée dans le terminal. La fenêtre de connexion expire après trois minutes. Après autorisation, démarrer ou redémarrer le gateway. Pour obtenir un renouvellement automatique, le fournisseur doit délivrer un jeton de rafraîchissement. Sinon, relancer la connexion après expiration. Le flux suppose une seule instance du gateway par configuration.

Le SDK MCP effectue la découverte, la requête d'autorisation et l'échange de jetons. Betterway impose l'émetteur configuré, la même origine pour ses endpoints, HTTPS ou HTTP loopback, le contrôle du paramètre `state` et le refus des redirections réseau. Le jeton est réservé à l'URL du serveur. Le renouvellement est partagé entre demandes concurrentes. Une réponse HTTP 401 invalide le jeton pour la prochaine demande sans rejouer l'appel qui a échoué.

Depuis la v1.5.1, le retour PKCE refuse les paramètres dupliqués et vérifie `iss` lorsqu’il est fourni et l’exige si le fournisseur annonce sa prise en charge. Le coffre conserve l’expiration forcée après un 401. Une réponse tardive pour un ancien jeton laisse le nouveau jeton valide. Une session obsolète doit être redémarrée si une autre connexion a remplacé ses identifiants. [RFC 9207](https://www.rfc-editor.org/rfc/rfc9207.html) · [RFC 9700](https://www.rfc-editor.org/rfc/rfc9700.html)

Les jetons interactifs sont chiffrés en AES-256-GCM dans `betterway_oauth` de la base `database`. Le serveur, l'URL, l'émetteur, l'identifiant client et le scope sont liés au chiffrement. Le vérificateur PKCE et le code restent en mémoire. La clé ou la configuration modifiée impose une nouvelle connexion. L'enregistrement dynamique et l'authentification individuelle des utilisateurs du gateway restent hors périmètre.

## Historique du dashboard

Activer `administration.historyFile` avec un chemin de fichier SQLite. Les chemins relatifs sont résolus depuis le fichier de configuration. Le dossier parent doit exister. Choisir un emplacement privé accessible au compte qui lance le gateway. En l'absence de ce réglage, l'historique reste en mémoire.

L'audit expurgé, les observations HTTP et les incidents résolus sont restaurés au démarrage. Les approbations, quotas et incidents actifs vivent en mémoire. Les limites `retentionMs`, `maxEvents` et `maxIncidents` s'appliquent aux données conservées. Les événements expirés sont purgés au démarrage et périodiquement. L'onglet Activité affiche le mode de stockage et permet de parcourir les événements par pages de 50. Une erreur d'écriture est signalée dans le dashboard. La base d'historique contient les noms de profils et outils autorisés, les états, durées et coûts estimés. Les arguments, résultats, jetons et identifiants refusés sont exclus.

Depuis la v1.5.2, Betterway écrit les événements expurgés dans un journal SQLite adjacent, par exemple `history.sqlite.pending.sqlite` pour `history.sqlite`. Conserver les fichiers d’historique ensemble dans le même dossier privé et accessible en écriture. Le journal respecte les limites par catégorie et la durée de rétention. Les événements déjà perdus avant la mise à jour restent indisponibles.

Depuis la v1.5.3, si le journal refuse une écriture, Betterway crée un fichier de secours adjacent, par exemple `history.sqlite.pending.recovery`. Il contient uniquement les événements expurgés, avec les mêmes plafonds et la même rétention. Conserver ce fichier avec les bases tant qu’il existe. Chaque mise à jour remplace le fichier de manière atomique.

Sous verrou, le dashboard indique un état dégradé. Un verrou exclusif peut masquer temporairement les données de la base concernée. Betterway réessaie à chaque écriture et chaque seconde en période d’inactivité. Après déverrouillage, il transfère les événements au journal puis à la base principale. Chaque transaction enregistre son point de reprise avant le nettoyage, pour éviter les doublons après un arrêt brutal.

Depuis la v1.5.5, l’activation de l’historique SQLite préalloue `<historyFile>.pending.reserve` dans le même dossier. Ce fichier occupe environ 3,32 Mio par défaut et jusqu’à 30,78 Mio aux plafonds maximaux. Conserver la réserve avec les autres fichiers d’historique. Si les plafonds changent, le redimensionnement attend la fin du rejeu d’une réserve active.

Si l’écriture du secours échoue avec `ENOSPC` ou `EDQUOT`, Betterway écrit les événements expurgés dans deux emplacements alternés de la réserve. Il synchronise les données et vérifie leur somme SHA-256 au redémarrage. Après une écriture interrompue, il reprend la dernière copie valide. Le transfert au journal conserve les points de reprise existants.

Depuis la v1.5.6, Betterway réessaie l’allocation si la réserve manque. Si une réserve active refuse l’écriture, il essaie le fichier de secours ordinaire. Au redémarrage, il compare les deux copies d’un même lot et conserve celle dont le dernier numéro est le plus élevé.

Lorsque les deux fichiers refusent l’écriture, Betterway peut enregistrer le lot directement dans la base principale si le journal reste lisible et la base accessible en écriture. Le point de reprise est validé dans la même transaction. Si le nettoyage échoue, l’historique continue de recevoir les événements et le dashboard reste en état dégradé pendant les nouvelles tentatives.

Depuis la v1.5.7, si aucun support ne peut enregistrer les événements, les nouveaux appels d’outils et les lectures amont de ressources et de prompts retournent BUSY avant consommation des quotas ou approbations. Le contrôle porte sur les événements en attente de persistance. Les refus BUSY sans appel amont ne remplacent pas les audits en attente. Les observations HTTP supplémentaires sont ignorées lorsque leur historique est plein pendant la panne.

Le stockage est réessayé chaque seconde. Dès que la file est persistée, les appels redeviennent possibles. Les opérations déjà en cours peuvent encore produire des événements. Un arrêt brutal avant la reprise peut perdre les événements uniquement en mémoire. Une réserve préallouée protège contre la saturation du disque tant que le système de fichiers permet de réécrire les blocs existants.

Le test Docker de la CI utilise un volume temporaire isolé de 4 Mio. Il vérifie la lecture de 42 événements après SIGKILL avec zéro bloc libre, puis leur présence sans doublon après libération d’espace et redémarrage.

Les tests locaux utilisent un émetteur OAuth et un serveur MCP de test, une vraie base SQLite et le dashboard Chromium. Ils couvrent les refus, le renouvellement, le chiffrement, la reprise, la rétention et l'accès opérateur. [Autorisation MCP](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization) · [OAuth pour applications natives](https://www.rfc-editor.org/rfc/rfc8252.html) · [SQLite dans Node.js](https://nodejs.org/api/sqlite.html)
