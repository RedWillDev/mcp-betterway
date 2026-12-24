# Protocole de benchmark : direct vs Code Mode client vs Code Mode agrégateur

Statut : plan expérimental, aucun résultat propre au projet pour l'instant.

## Questions

1. L'agrégateur réduit-il la taille du catalogue visible par rapport aux outils tous directs ?
2. La découverte conserve-t-elle la capacité à sélectionner les bons outils ?
3. À découverte et filtrage comparables, le Code Mode serveur est-il plus rapide, moins coûteux ou plus fiable que le Code Mode natif ?
4. Quelle part du gain provient du transport, de la composition par code ou de la réduction de contexte ?

## Conditions à comparer

| Condition | Catalogue | Exécution |
| --- | --- | --- |
| A | Tous les outils directs (si limite client compatible) | Appels ordinaires |
| B | Découverte dynamique | Appels ordinaires |
| C | Outils/découverte natifs du client | Code Mode natif client |
| D | Noyau + découverte serveur | Code Mode agrégateur |
| E (option) | Découverte comparable | Appels programmatiques contrôlés, mesure de transport isolée |

Comparer C et D avec le même client/modèle lorsqu'ils peuvent coexister sans imbrication et les mêmes schémas/autorisations. Sinon déclarer le changement de client comme facteur confondant. Fixer versions SDK, runtime, modèle, effort, critères de réussite, quotas, budget de résultats, catalogue, outils amont, état initial et réseau. Aucun appel vers un compte de production.

## Corpus

- 1 outil : appel simple.
- 100 fichiers synthétiques : recherche et extraction de références dans certains fichiers.
- 100 appels : agrégation de résultats, test séquentiel et parallélisme borné.
- Trois serveurs : extraction, transformation, création d'un résultat dans un backend simulé.
- Catalogue de 100 / 1 000 / 5 000 outils synthétiques : mesurer sélection et tokens.
- Scénarios de refus (outil non autorisé, arguments invalides, outil indisponible).
- Tâches mixtes avec outils locaux du client : mesurer faisabilité, pas seulement la vitesse.

Inclure réussite attendue objectivement vérifiable pour chaque tâche. Remettre les fixtures à leur état initial entre essais, randomiser l'ordre des conditions, répéter sur plusieurs essais à froid et à chaud et déclarer la taille des échantillons.

## Mesures

- Succès exact et taux d'échec.
- Tokens des schémas, input/output du modèle (et cache si rapporté), tokens de scripts, résultats intermédiaires envoyés au modèle.
- Latence totale p50/p95 : découverte, runtime cold start, transport, exécution amont, inférence.
- Nombre de passages modèle, d'appels MCP et de retries.
- Octets client-gateway et gateway-amont, coût réel des opérations si mesurable.
- Précision/rappel de découverte, violations de politique et effets inattendus.
- CPU/RAM runtime, dépendance à des outils internes au client.

Mesurer en local et à distance avec RTT contrôlé ou mesuré. Plafonner la concurrence amont au même niveau entre conditions. Séparer résultats de sécurité des résultats de performance.

Illustration théorique : avec N appels et un RTT client-gateway de R, la composante réseau séquentielle du runtime client vaut environ N × R, contre environ R pour l'envoi d'un script serveur (hors découverte, contrôle d'approbation, runtime et appels amont). Ce n'est pas une prédiction de latence de bout en bout ; le parallélisme, les connexions persistantes et les implémentations modifient fortement ce terme.

De même, charger M descriptions de taille moyenne T représente environ M × T tokens de catalogue ; en mode découverte, un noyau de K outils et D découvertes représentent environ (K + D) × T, hors outils de découverte, prompts, scripts, résultats, cache et surcharge de sérialisation. Mesurer les tokens réels plutôt que présenter cette formule comme un benchmark.

## Reporting

Exécuter des suites reproductibles, enregistrer les versions et la configuration non secrète, publier les métriques brutes agrégées avec limites et comparer C vs D conditionnellement au succès. Ne pas extrapoler les chiffres Cloudflare ou Anthropic au projet sans mesure.

Décisions à prendre après mesure : seuil de déclenchement du Code Mode, nombre d'outils directs, coût/rappel de la recherche sémantique, pertinence du runtime agrégateur et mode par défaut.
## Mesure locale du MVP

`npm run benchmark` exécute un corpus synthétique déterministe de 1 000 outils (999 autorisés), cinq requêtes, dix résultats par recherche et un schéma chargé à la demande. Sur Node.js 24.15.0 Windows, SQLite en mémoire, js-tiktoken 1.0.21 (`o200k_base`), le catalogue complet du registre sérialisé représente 62 939 tokens et chaque recherche suivie d'un schéma 486 tokens. Les cinq recherches ont retourné dix résultats pertinents et autorisés en 2,19–14,57 ms chacune (une mesure locale, incluant la première recherche à froid). Les chiffres portent sur les structures du registre, hors enveloppes MCP, instructions, appels et résultats du modèle. Ils ne constituent pas une mesure de coût total d'une conversation.

## Mesure locale du Code Mode (phase 5)

`npm run benchmark:codemode` compare les surfaces native, discovery avec filtrage client et codemode serveur avec le même corpus de deux MCP synthétiques. Le benchmark et ses limites sont détaillés dans [Code Mode](codemode.md#tests-et-benchmark-reproductibles).

## Charge et optimisations (phase 6)

`npm run test:load` mesure la recherche et la résolution d'alias sur 1 000 outils, puis réalise 1 000 appels vers deux fixtures MCP réelles en stdio via le gateway HTTP. Voir les [résultats avant/après et critères](administration.md#mesures-locales).

## Accélération Rust (v1.1.0)

`npm run build:rust` puis `npm run benchmark:rust` comparent les calculs de percentiles et les agrégations audit/HTTP exactes, transfert Wasm inclus. Voir les [résultats et décisions](rust.md).

## Transport et routage (v1.2.0)

`npm run benchmark:transport` compare les quotas et le contrôle/décodage de réponses avec les deux moteurs et le chemin de référence historique. `npm run test:load:high` envoie 8 000 appels depuis 32 clients HTTP à deux upstreams MCP réels de test (stdio et Streamable HTTP), avec réponses de grande taille. Voir [résultats et limites](transport-rust.md).

## Catalogues et schémas (v1.3.0)

`npm run benchmark:catalog` mesure les lectures à chaud et à froid, les rafraîchissements identiques sur 1 000 et 10 000 outils, et la validation de schémas. Voir [résultats et limites](catalog-rust.md).
