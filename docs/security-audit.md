# Audit de sécurité interne — v1.0.0

Périmètre : source du gateway TypeScript, schémas MCP et données externes, profils et confirmations, transports, dashboard, observabilité, runner Code Mode expérimental, dépendances, image d'exécution et historique Git. Audit réalisé sur l'environnement local Windows et validé par les tests Linux de la CI avant publication. Le déploiement public, les services upstream eux-mêmes et la sécurité d'un modèle tiers sont hors du contrôle de cette release.

## Méthodes et résultats

| Contrôle | Résultat observé |
| --- | --- |
| Revue manuelle des entrées, autorisations, flux et limites | Corrections détaillées ci-dessous |
| `npm audit` racine, `npm audit --prefix sandbox --omit=dev` | 0 vulnérabilité connue rapportée |
| Gitleaks 8.30.1, historique Git du dépôt | Aucune fuite détectée |
| Semgrep 1.189.0, règles `p/security-audit` sur le gateway et runner | 28 fichiers scannés, 0 finding, 0 erreur |
| Trivy 0.77.0, image d'exécution Docker initiale | Vulnérabilités HIGH BusyBox, npm/promzard/tar |
| Trivy 0.77.0, image d'exécution minimale corrigée | 0 vulnérabilité rapportée (toutes sévérités) |
| Tests adversariaux | Schémas récursifs/expansifs, données volumineuses, catalogue non convergent, sortie invalide, changement de schéma, refus et isolation |
| Tests de compatibilité | [Matrice des clients](compatibility.md) et tests MCP réels |

Les résultats de scan correspondent aux bases de vulnérabilités disponibles lors des exécutions. La CI réexécute les audits npm, Gitleaks et le scan HIGH/CRITICAL de l'image construite, puis les tests de sécurité et de charge. Semgrep est exécuté localement avec métriques désactivées et les règles de sécurité publiques.

## Problèmes corrigés

| Gravité | Constat | Correction |
| --- | --- | --- |
| Élevée | L'image initiale incluait BusyBox vulnérable et les dépendances du gestionnaire npm | Build multi-stage, mises à jour Alpine, image d'exécution avec binaire Node, licence et modules requis. npm et ses dépendances ne sont plus présents à l'exécution. |
| Élevée | Des schémas récursifs ou à références locales expansives pouvaient monopoliser le validateur synchrone | Références JSON Pointer locales acycliques, budget d'expansion et bornes de profondeur/nombre de nœuds, expressions régulières et changements de scope refusés, unicité d'array bornée. |
| Élevée | Le SDK pouvait valider les sorties avec une autre politique, ou sans schéma en cache | Validateur d'output borné du SDK, définition d'outil explicite et vérification du schéma de sortie avant dispatch. Les déclarations dangereuses ou invalides sont exclues du catalogue. |
| Élevée | Taille HTTP et volume de catalogue limités tardivement après parsing | Corps HTTP décodé limité à 4 Mio au niveau du flux, catalogue cumulé 8 Mio / 10 000 outils / 64 pages, rejet des curseurs répétitifs, rafraîchissements simultanés limités à 8, notifications coalescées par 500 ms et délai de catalogue de 30 s. |
| Moyenne | Une modification de schéma entre la validation et le dispatch pouvait invalider le snapshot d'approbation | La définition validée est transmise à l'adaptateur et comparée au catalogue courant avant invocation. |
| Moyenne | Nombre de connexions HTTP non explicitement limité | Limite de 128 connexions, 1 000 requêtes par socket et keep-alive borné. |
| Compatibilité | Les formats JSON Schema communs et certains noms de propriétés pouvaient être rejetés | Formats AJV connus et limités en longueur, références locales acycliques et traitement distinct des noms de propriétés. |

La compilation AJV reste stricte. Les schémas supportés sont des objets Draft 7 ou 2020-12 (par défaut). Les limites incluent 64 Kio, profondeur 32, budget de 1 024 nœuds de schéma expansés, et données bornées à 4 096 nœuds, avec tableaux de 1 024 éléments et objets de 256 propriétés maximum. Les formats autorisés sont `date`, `time`, `date-time`, `uuid`, `uri`, `uri-reference`, `email`, `hostname`, `ipv4` et `ipv6`, avec validation limitée en longueur. Les expressions régulières personnalisées, références externes ou récursives, identifiants de scope et unicité non bornée sont refusés. Cette politique volontairement restrictive peut exclure certains outils amont. L'état de santé contient le nombre de déclarations rejetées. Les schémas sont traités comme données externes et compilés avec cache borné.

## Frontières et contrôles vérifiés

- **Identités et politiques** — jetons HTTP uniques par principal, expiration, profil stdio choisi par l'opérateur, refus par défaut, mêmes grants et quotas par surface. Les alias ne peuvent pas résoudre les identifiants non accordés. Les effets sensibles nécessitent une confirmation HTTP à usage unique liée au profil, à l'outil, au schéma et aux arguments.
- **Transports** — loopback, contrôle des en-têtes Host/Origin, bearer obligatoire pour les données HTTP, redirections amont refusées, transport stdio borné et authentification amont par l'environnement. Les données, catalogues et arguments sont limités avant utilisation.
- **Stockage et administration** — SQL paramétré, recherche FTS filtrée par les grants, historique et métriques bornés, expiration des secrets, audit sans arguments ni résultats. Le dashboard est un shell sans données publiques, protégé par CSP et authentification des API. Le jeton opérateur reste en mémoire navigateur et les valeurs non fiables sont rendues en texte.
- **Code Mode** — aucun code généré exécuté sur le host. QuickJS/Wasm dans Docker non-root, réseau et IPC isolés, image lecture seule, sans montage, capabilities supprimées, limites CPU/mémoire/processus, délais, RPC borné et suppression du conteneur. L'absence de l'image est un refus. Le broker repasse par les autorisations du profil et les confirmations. Les tests inspectent les paramètres exécutés et les tentatives d'accès aux fichiers, secrets et réseau.
- **Chaîne d'approvisionnement** — dépendances npm et sandbox verrouillées, scripts d'installation désactivés, bases d'image épinglées, actualisation des paquets système à la construction et scan du runtime. Le gestionnaire npm du build n'est pas copié dans l'image d'exécution. La licence Node et les fichiers de licence des modules installés sont conservés.

## Risques résiduels et limites de la release

Les commandes stdio amont disposent des permissions du processus qui les lance et doivent être choisies par un opérateur de confiance. Les outils de lecture peuvent retourner des données non fiables, notamment du texte influençant un agent. Les grants et la classification des effets dépendent de la configuration de l'opérateur. Les erreurs, quotas et délais ne peuvent pas annuler un effet externe déjà commis. Les limites allouées aux schémas réduisent les risques de déni de service. Elles ne constituent pas une preuve de temps d'exécution maximal de toutes les validations.

Le runtime Docker/Wasm expérimental est audité par tests internes et exploité localement, avec des risques résiduels liés au moteur, au noyau, au démon Docker et à la chaîne de dépendances. Une revue indépendante et une isolation adaptée au modèle de menace sont requises avant exposition publique ou multi-tenant à faible confiance. L'étape de construction conserve les outils npm de l'image Node pour installer les paquets épinglés par intégrité et sans scripts. Les vulnérabilités des composants npm identifiées par le scan initial concernent donc encore cet environnement de build, réservé aux dépendances de confiance. Les métriques et approbations sont volatiles en mémoire. L'administration de secrets et leur rotation reposent sur l'opérateur. La release reste destinée à l'usage local.

## Références techniques

- [Spécification MCP, changements 2026-07-28](https://modelcontextprotocol.io/specification/2026-07-28/changelog)
- [Ajv — Security considerations](https://ajv.js.org/security.html)
- [Docker container create](https://docs.docker.com/reference/cli/docker/container/create/)
- [Trivy](https://github.com/aquasecurity/trivy), [Gitleaks](https://github.com/gitleaks/gitleaks), [Semgrep](https://semgrep.dev/)
