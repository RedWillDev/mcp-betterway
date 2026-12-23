# Recherche web universelle (phase 4)

## Contrat MCP

L'outil `universal.web_search` est directement visible sur les surfaces native et discovery lorsque la politique du profil autorise au moins un fournisseur configuré. Son schéma n'énumère que les identifiants de fournisseurs accordés en lecture.

| Entrée | Valeur |
| --- | --- |
| `query` | Texte non vide, maximum 500 caractères |
| `limit` | Entier de 1 à 10, 5 par défaut |
| `provider` | `auto` par défaut, ou identifiant autorisé |

La sortie MCP contient les mêmes données en texte JSON et `structuredContent`, avec un schéma de sortie explicite. `results` est une liste classée et dédupliquée de `{title, url, snippet}` avec limites de longueur (300, 2 000 et 1 000 caractères). Les URLs HTTP(S) proviennent des résultats du fournisseur et sont traitées comme données externes. `provider` et `toolId` identifient la provenance ; `reason` vaut `explicit`, `configured_cost` ou `fallback`. `attempts` expose le fournisseur, l'outil, le coût estimé, le temps observé en ms et l'issue de chaque tentative. Les coûts sont renseignés par l'opérateur, en microdollars USD, ou `null` si inconnus, et correspondent à des estimations par appel.

## Configuration et routage

Le bloc optionnel `webSearch` définit de 1 à 8 fournisseurs. Chaque `toolId` doit correspondre à une règle d'outil explicite d'effet `read`. L'identifiant `auto` est réservé, les identifiants de fournisseur et d'outil doivent être uniques. Les adaptateurs disponibles sont `exa` et `purili`. Ils utilisent l'implémentation MCP existante, y compris les transports stdio et Streamable HTTP.

Avec `auto`, le routeur filtre les grants du profil, puis classe les coûts connus par ordre croissant, les coûts inconnus ensuite, avec l'ordre de configuration comme départage. Le premier candidat est interrogé. Avec `allowFallback: true`, un deuxième candidat autorisé peut être interrogé si le premier est indisponible, renvoie une erreur amont, dépasse le délai ou les limites de sortie. Une sélection explicite, un quota épuisé, un schéma d'argument invalide ou un résultat valide vide arrête le routage. Chaque tentative passe par `Gateway.callTool`, et chaque appel effectivement accepté consomme un quota. L'audit opérateur consigne les appels amont avec profil, outil, issue et durée, sans inclure les arguments ni les résultats.

Le fallback transmet la même requête à un autre fournisseur. L'opérateur peut autoriser cette utilisation en activant explicitement `allowFallback`. Les outils d'écriture et destructifs sont exclus de ce contrat et continuent de suivre leurs politiques de confirmation. Les fonctionnalités propres aux fournisseurs restent accessibles via les outils natifs ou `call_tool` avec leurs grants individuels. L'outil universel réutilise ces mêmes droits.

## Fournisseurs vérifiés

| Fournisseur | Endpoint MCP | Adaptation |
| --- | --- | --- |
| [Exa](https://exa.ai/mcp) | `https://mcp.exa.ai/mcp` | `web_search_exa` (`query`, `objective`, `numResults`), résultats textuels avec titre et URL |
| [Purili](https://puri.li/developer/mcp) | `https://puri.li/mcp` | `web_search` (`query`, `page`), résultats structurés |

Ces endpoints ont été testés sans clé sur leur offre publique. Les conditions, quotas et formats peuvent évoluer. Les extraits sont réduits au format commun ; les champs supplémentaires des fournisseurs et leurs autres opérations restent disponibles via les outils natifs autorisés. Purili retourne une page dont les résultats sont limités côté gateway. Les formats inconnus échouent sans exposer de payload brut.

## Tests

`npm test` couvre les deux réponses simulées, la normalisation, les refus et quotas, le fallback opt-in, l'indisponibilité, les deux surfaces HTTP et la préservation des outils natifs. `npm run test:live` démarre le gateway en stdio, négocie avec les deux véritables fournisseurs HTTP, effectue une recherche publique et vérifie l'appel spécifique `purili:get_index_stats`.

Résultats locaux sur Windows, Node.js 24.15.0, SDK MCP v2, requête « Node.js official SQLite documentation », limite 2 par fournisseur :

| Fournisseur | Résultats avec URL | Durée de la tentative |
| --- | ---: | ---: |
| Exa | 2 | 326 ms |
| Purili | 2 | 79 ms |

L'appel aux statistiques Purili a également réussi. Ces observations ponctuelles incluent le transport et la normalisation. La CI est déterministe et n'envoie aucune requête aux fournisseurs publics.
