# Architecture

Jumeau numérique 3D de l'agglomération de Montréal : une app web statique, sans serveur ni clé d'API.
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

**Sélection.** `TileLayer` : une tuile est subdivisée si `distance < taille * refine * detail`. Le parent reste affiché tant que les enfants ne sont pas prêts.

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

`src/engine/types.ts` : `Layer { id, object, init?, update?, pending?, dispose? }`, enregistrée dans `src/engine/layers/index.ts`.
Clic : une couche peut offrir `pick()` ; le moteur garde le résultat le plus proche et le publie dans `live.selection`.
Transport : `src/engine/transit/types.ts` sépare l'horaire compilé (`TimetableApi`) du rendu 3D. Étiquettes : `src/engine/layers/labels/types.ts`.
Règles : matériaux partagés, aucune allocation par image, respect de `engine.view` et `engine.detail`, ombres portées seulement si utiles.

## Budget (carte graphique dédiée, 1080p à 1440p, 60 images/s)

900 appels de dessin ombres comprises, 5 M de triangles en vue principale, 5 ms de JavaScript, 3 ms de construction de tuiles par image,
500 Mo de géométrie sur le GPU. Données publiées : moins de 700 Mo au total, aucun fichier de plus de 50 Mo.

## Temps

Une seule horloge, `engine.simTime` (ms epoch), pilote les véhicules et le soleil réel. L'interface écrit par `setTime` et `setClock`.
Les horaires sont en heure de Montréal (America/Toronto), avec les départs après minuit rattachés à la date de service de la veille.

## Outils

- `npm run dev`, `npm run typecheck`, `npm test`.
- Capture : `node scripts/shot.mjs sortie.png "#45.5205,-73.5860,900,20,58&lumiere=soir" [--ui]`. Format du lien : `src/engine/hash.ts`.
- Sources : `python -m pipeline.fetch` puis `python -m pipeline.harvest` (LiDAR vers toits et grilles de 0,5 m, environ 3 h pour l'île).
- Pipeline : `python -m pipeline.<module>`, avec `MTL_WORK` pour le cache (hors dépôt) et `MTL_DATA` pour rediriger la sortie.

## Style

Interface et documentation en français (Québec), sans tiret cadratin. Noms de code en anglais ou en français courts, commentaires utiles seulement.
