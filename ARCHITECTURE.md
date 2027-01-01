# Architecture

Jumeau numérique 3D de l'agglomération de Montréal : une app web statique, sans serveur ni clé d'API.
Seule exception, facultative : le relais des bus en temps réel (voir « Temps réel »). Sans lui, tout le reste fonctionne.
Ce document fixe les contrats entre le pipeline (Python) et le moteur (TypeScript). Le modifier avant le code.

## Vue d'ensemble

```
sources ouvertes ──► pipeline/ (Python, hors ligne) ──► public/data/ (tuiles .bin) ──► src/engine (Three.js) ◄── src/state/store.ts ◄── src/app (React)
```

- `pipeline/` télécharge, nettoie et compile. Aucun calcul géographique lourd dans le navigateur.
- `src/engine/` dessine. Il ne connaît pas React.
- `src/state/store.ts` (Zustand) est le seul pont entre l'interface et le moteur.
- `src/app/` est l'interface. Elle n'importe pas `three`.

## Coordonnées

Mètres locaux, MTM zone 8, origine E 300000 N 5040000 (près de la Place Ville Marie). `lx` = est, `ly` = nord, `z` = altitude CGVD2013.
Dans three.js : `x = lx`, `y = z`, `z = -ly`. Conversions : `pipeline/common/geo.py` et `src/engine/geo.ts`, testées l'une contre l'autre.
WGS84 et NAD83 (SCRS) sont traités comme identiques. Emprise (contexte compris) : lx -40000 à 16000, ly -20000 à 32000.
Le relief se lit avec `pipeline.common.dtm.DTM().sample(lx, ly)` (MNT LiDAR 2023 à 2 m).

## Tuiles

Quadtree : LOD 0 = 500 m, 1 = 1 km, 2 = 2 km, 3 = 4 km. Clé `{tx}_{ty}` = `floor(lx/taille)_floor(ly/taille)`.
Fichiers : `public/data/{couche}/{lod}/{tx}_{ty}.bin` et `public/data/{couche}/manifest.json`.
Conteneur MTT1 gzippé : `pipeline/common/tiles.py` (écriture), `src/engine/tiles/codec.ts` (lecture).

**Géométrie quantifiée.** `position` : i16 x 3, centrée sur la tuile, dans l'ordre three.js :
`x = (lx - cx) / q`, `y = altitude * 64`, `z = -(ly - cy) / q`, avec `q = taille / 32000` (1,56 cm au LOD 0).
Le mesh reçoit `scale = (q, 1/64, q)` ; `TileLayer` le place en `(cx, 0, -cy)`. Une géométrie peut dépasser sa tuile de ± 0,5 taille.
`index` : u32. Triangles antihoraires vus de l'extérieur. Pas de normales : facettes calculées par dérivées écran.
`meta.ymin` et `meta.ymax` (altitudes) sont obligatoires.

**Sélection.** `TileLayer` : une tuile est subdivisée si `distance < taille * refine * detail`. Le parent reste affiché tant que les enfants ne sont pas tous prêts,
échec de téléchargement compris (nouvel essai après 8 s). Une tuile en échec n'est jamais une zone couverte : s'il manque, son parent est redemandé.
Exception : les étiquettes (`labels`, hors `TileLayer`) ont des niveaux additifs. Chaque ancre est rangée dans un seul niveau, selon la
profondeur `d` jusqu'où elle peut paraître (`LEVEL_MIN` de `pipeline/labels.py`, `REACH` de `labels/index.ts`) : on charge tous les
niveaux à portée, aucun n'en remplace un autre.

**Téléchargement.** Un seul ordre pour toutes les couches, `rank()` : ce qui sert l'image d'abord, du plus grossier au plus fin, puis du plus
proche au plus loin. Une tuile qui n'est plus demandée quitte la file. Hors champ, les racines lointaines ne sont pas chargées, sauf le sol
(`prefetch`) : c'est le fond de carte du dézoom.

**Version des données.** Tout fichier de `public/data` se lit par `fetchData` ou `fetchTile` (`codec.ts`). À la publication, l'adresse porte
l'empreinte des données (`VITE_DONNEES`, posée par `pages.yml`) et le navigateur ressert sa copie sans revalider. En développement, la variable
est absente et l'adresse est nue.

## Couches

| Couche | Fichiers | Attributs |
|---|---|---|
| `buildings` | LOD 0 à 3 (1 à 3 hors de l'agglomération) | position, aClass u8, aSeed u8, aH u16 (dm au-dessus du sol), index ; au LOD 0, par bâtiment : bEnd u32 (fin dans index), bH u16 (dm), bKind u8 ; `info/` : noms publics et rues, lus au clic |
| `ground` | LOD 0 à 3 | position, aClass u8, index : partition plane unique (rues, trottoirs, parcs, eau), sans superposition |
| `structures` | LOD 0 à 2 | ponts, viaducs, voies surélevées : même format que `ground` |
| `trees` | LOD 0 à 3 | une ligne par arbre (LOD 0 et 1), triée pour qu'un préfixe soit un bon échantillon ; massifs de canopée (LOD 1 à 3). Colonnes : `pipeline/trees.py` |
| `labels` | LOD 1 à 3 | rues (polylignes), lieux (points) |
| `landmarks` | `landmarks.json` + `<id>-<0 proche, 1 lointain>.bin` (MTT1) | monuments et grands ponts modélisés, voir `pipeline/landmarks.py` |
| `transit` | `transit/*.json`, `*.bin` | voies, arrêts, horaires compilés |

Classes de matériaux : `shared/classes.json`. Couleurs : `src/engine/lighting/palette.ts`. Une couche n'invente pas de couleur fixe :
elle lit les uniformes `shared` pour suivre les ambiances (jour, aube, coucher, soir, nuit).

## Contrat d'une couche

`src/engine/types.ts` : `Layer { id, object, version?, moving?, init?, update?, pending?, pick?, dispose? }`, enregistrée dans `src/engine/layers/index.ts`.
Les `init()` partent ensemble, avant que le relief soit lu : attendre `engine.relief` avant tout appel à `engine.terrain.at`.
Si le réseau lâche (`Coupure`, `codec.ts`), le moteur rappelle `init()` après 1, 2, 4, puis 8 s jusqu'à ce qu'elle passe (`persist`) : elle ne
crée donc rien avant d'avoir lu ses fichiers. Une absence ou un fichier illisible est définitif. Une seule couche en panne ne retient pas la
carte plus de 10 s : elle s'y ajoute à son arrivée.
Ombres et occlusion ne sont refaites que si la caméra, le soleil, un réglage de vue ou la géométrie changent. Une couche annonce donc toute
géométrie fixe montrée ou cachée par `version++` (`TileLayer` s'en charge) et des ombres qui bougent seules par `moving`, vrai seulement les images où elles
ont bougé : horloge en pause et caméra immobile, rien n'est refait.
Chauffe : au démarrage, une image est dessinée avec `engine.warm` ; un modèle qui n'apparaît que plus tard s'y montre à vide, sinon son
programme se compile en plein zoom.
Clic : une couche peut offrir `pick()` ; le moteur garde le résultat le plus proche, l'écarte si le relief le cache, et le publie dans
`live.selection`. Une couche n'offre que ce qui est à l'écran (densité des arbres comprise). Distance 1 : dessiné par-dessus la ville.
Transport : `src/engine/transit/types.ts` sépare l'horaire compilé (`TimetableApi`) du rendu 3D. Étiquettes : `src/engine/layers/labels/types.ts`.
Stations : `layers/transit/align.ts` calcule leurs repères (`Spot`), au centre des voies, là où les rames s'arrêtent. Les coordonnées
publiées ne servent que si aucun quai n'est connu. Une correspondance a plusieurs repères si ses lignes ne se touchent pas, mais un seul nom.
Si deux lignes se croisent, leur repère est au croisement des milieux de voies.
Au terminus, `trimWay` arrête le trait exactement au repère.
Règles : matériaux partagés, aucune allocation par image, respect de `engine.view` et `engine.detail`, ombres portées seulement si utiles.

## Budget (carte graphique dédiée, 1080p à 1440p, 60 images/s)

900 appels de dessin ombres comprises, 5 M de triangles en vue principale, 5 ms de JavaScript, 3 ms de construction de tuiles par image,
500 Mo de géométrie sur le GPU. Données publiées : moins de 700 Mo au total, aucun fichier de plus de 50 Mo.

## Temps

Une seule horloge, `engine.simTime` (ms epoch), pilote les véhicules et le soleil réel. L'interface écrit par `setTime` et `setClock`.
Une image compte pour une seconde réelle au plus : hors direct, l'horloge s'arrête quand l'onglet est caché, au lieu de sauter au retour.
Les horaires sont en heure de Montréal (America/Toronto), avec les départs après minuit rattachés à la date de service de la veille.
L'heure sautée au printemps n'existe pas : `versMs` (interface) et `montrealTime` (lien) la reportent après le changement ; le curseur
recule par-dessus quand on le ramène en arrière.
Règle de l'horaire (`pipeline/transit/allure.py`) : une source à la seconde garde sa seconde publiée ; une source à la minute garde sa minute
publiée, et la seconde du départ y est choisie pour une allure plausible. Un tronçon impossible retarde le véhicule du strict nécessaire, mais
l'heure affichée reste l'heure publiée.

## Temps réel

Bus de la STM à leur position réelle, seulement si le site est construit avec `VITE_RELAIS` (adresse du relais, `relais/LISEZMOI.md`). Vide ou absente :
aucune requête, aucun mot de plus dans l'interface. La clé de la STM reste au relais. Le métro n'a pas de position publiée : il suit l'horaire.

Contrat du relais : `GET /bus` et `GET /trajets` (GTFS temps réel, protobuf), `GET /etat` (JSON de l'API i3), sans modification, avec `x-recu` = heure de
réponse de la STM en ms ; 503 et `{"erreur"}` si rien de récent. L'en-tête `x-simulateur` marque des données inventées : l'interface écrit alors « simulation ».

`src/engine/transit/live/`, sans three ni React :

| Fichier | Rôle |
|---|---|
| `proto.ts` | lecteur protobuf des seuls champs utiles ; saute l'inconnu, garde ce qui précède une coupure |
| `status.ts` | état du service, lecture tolérante : le format n'est documenté que derrière un compte |
| `read.ts`, `worker.ts`, `poll.ts` | demande et décodage hors du fil principal ; rythme du relais (15, 60 et 120 s), puis 5 à 60 s entre les essais |
| `match.ts` | rattachement d'une position à un tracé |
| `motion.ts`, `trace.ts` | mouvement continu entre deux positions, en colonnes sans allocation |
| `LiveBuses.ts` | flotte, passage entre planifié et direct, prochain arrêt et retard |

- **Rythme.** Les demandes partent des images du moteur : onglet caché, rien ne part. `/bus` seulement si l'heure est sur « Maintenant » et les bus affichés ;
  `/trajets` seulement si la fiche ou le suivi d'un bus réel est ouvert ; `/etat` dès que l'heure est sur « Maintenant ».
- **Rattachement.** Ligne, heure de départ et jour de service donnent le départ ; position et cap choisissent le sens. Sinon le tracé de la ligne le plus
  proche (45 m), sinon le bus reste au sol, à l'endroit reçu. Les identifiants de trajet publiés ne sont pas compilés : ligne, heure et jour désignent
  un seul départ dans 92 % des cas en semaine, et un par sens presque toujours dans les autres. Ils ajouteraient 255 Ko aux 1 290 de `stm.bin` et changent à chaque horaire.
- **Mouvement.** Le bus vise l'endroit où il est sans doute rendu, 30 s d'avance au plus (`HORIZON`), puis s'arrête. En avance, il attend ; il ne recule jamais. Un
  écart trop grand ou un changement de tracé se règle par un fondu. Sans nouvelle depuis 2 min, il s'efface.
- **Passage.** L'horaire reste affiché tant que la première réponse n'est pas placée, puis un fondu de 0,8 s. Retour à l'horaire si l'heure est déplacée, si la flotte
  reçue est vide, ou si ses positions ont plus de 90 s. En direct, aucun bus planifié de la STM n'est dessiné ni compté. La fiche et le suivi restent sur le même départ.
- **Avis.** Sans nouvelle copie de `/etat` depuis 4 min, les avis s'effacent : l'incident est peut-être fini. Cette durée se compte sans l'heure de l'appareil, qui peut être fausse.
- **Horloge de l'appareil.** `x-recu` en donne l'écart. Il est corrigé dès que l'âge de la copie ne peut plus l'expliquer : 3 min pour la première réponse, qui peut être
  une copie de secours, 30 s pour une copie qui vient de remplacer la précédente.
- **Trame.** `VehicleFrame.bus` > 0 désigne un bus réel. Identifiant de sélection : `b:<véhicule>`, contre `v<départ>` pour un véhicule planifié.

Essai sans clé : `node scripts/relais-essai.mjs`, puis `VITE_RELAIS=http://127.0.0.1:8787 npm run dev`. Le simulateur ne sert jamais en production.

## Lien

`#lat,lon,distance,cap,inclinaison` puis des paramètres, tous facultatifs. Lecture : `src/engine/hash.ts` ; écriture : `src/app/lib/lien.ts`.
Un paramètre illisible ou coupé est ignoré : il ne doit jamais empêcher la carte de démarrer.

| Paramètre | Effet |
|---|---|
| `lumiere` | `reel` (soleil de l'heure simulée) ou une ambiance : `jour`, `aube`, `coucher`, `soir`, `nuit` |
| `soleil` | `azimut,hauteur` en degrés : soleil déplacé à la main dans l'ambiance |
| `t`, `vitesse` | `AAAA-MM-JJTHH:MM`, heure de Montréal ; secondes simulées par seconde réelle, 0 = pause |
| `transport` | modes affichés : `metro,bus,rem,train` |
| `q`, `couches` | qualité (`basse`, `moyenne`, `elevee`) et couches chargées ; propres à la fenêtre, absents du lien partagé |
| `ui=0` | la carte seule avec son attribution, pour les captures et l'intégration ; absent du lien partagé |

## Outils

- `npm run dev`, `npm run typecheck`, `npm test`.
- Capture : `node scripts/shot.mjs sortie.png "#45.5205,-73.5860,900,20,58&lumiere=soir" [--ui]`. Format du lien : `src/engine/hash.ts`.
- Sources : `python -m pipeline.fetch` puis `python -m pipeline.harvest` (LiDAR vers toits et grilles de 0,5 m, environ 3 h pour l'île).
- Pipeline : `python -m pipeline.<module>`, avec `MTL_WORK` pour le cache (hors dépôt) et `MTL_DATA` pour rediriger la sortie.

## Style

Interface et documentation en français (Québec), sans tiret cadratin. Noms de code en anglais ou en français courts, commentaires utiles seulement.
