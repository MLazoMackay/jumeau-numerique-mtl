# La maquette 3D de la Ville comparée au LiDAR

La Ville de Montréal a produit une maquette LOD2 par photogrammétrie (bâtiments en volumes, sans texture) pour cinq secteurs centraux. Le jumeau
numérique la compare, bâtiment par bâtiment, à la reconstruction automatique tirée du LiDAR 2023, et garde la meilleure des deux.
Code : `pipeline/maquette.py`. Chiffres du 29 décembre 2026, pour les 34 tuiles de 1 km du centre dont le LiDAR était alors prêt ;
`bilan` donne l'état courant.

## Ce qui a été lu

| Archive | Contenu | Année |
|---|---|---|
| `vm_2020_dwg_-sans_texture.zip` | Ville-Marie, 18 DWG | 2020 |
| `cnndg_2020_dwg_-sans_texture.zip` | Côte-des-Neiges-NDG, 21 DWG | 2020 |
| `o_2020_dwg_-sans_texture.zip` | Outremont, 3 DWG | 2020 |
| `tuiles_3d_dwg_sans_texture.zip` | les trois précédents, Plateau (11) et Sud-Ouest (11), 64 DWG | 2016 |

Le secteur Verdun annoncé pour 2016 ne figure pas dans l'archive reçue. Les 106 DWG sont lus en entier, hors ligne : 105 sont au format R12,
que `pipeline/maquette.py` décode directement, et un seul (Outremont 01, 2020) passe par LibreDWG. Chaque bâtiment y est livré en trois
maillages (sol, murs, toit) ; les calques ne sont pas fiables, la nature se lit donc dans les normales. Certains fichiers répètent des blocs
entiers (40 306 maillages en double dans Ville-Marie 07) : un seul exemplaire est gardé.

## Calage

- **Horizontal** : MTM fuseau 8, comme le reste du projet. Écart mesuré avec le LiDAR : 0,1 m ou moins, aucune correction.
- **Vertical** : la maquette est en CGVD28, le projet en CGVD2013. Le décalage est mesuré tuile par tuile sur les toits plats, et non supposé :
  médiane de -0,74 m en 2020 et -0,70 m en 2016 (de -0,47 à -0,88 m selon la tuile), environ 0,2 m d'écart absolu médian.
- **Par bâtiment** : un dernier recalage vertical de 1,2 m au plus, égal à l'écart médian du toit. Au-delà, rien n'est corrigé et la note en souffre.

## Mesure

Pour chaque emprise, les deux toits sont comparés à la grille LiDAR de 0,5 m (points classés bâtiment). La note est l'erreur moyenne de hauteur
sur la réunion des surfaces, plafonnée à 5 m par cellule, et de 5 m là où il manque un toit d'un côté ou de l'autre. Elle punit donc d'un même
geste une hauteur fausse, une aile oubliée et une partie démolie. Le concurrent est le toit que la couche `buildings` dessinerait
réellement : reconstruction LoD 2.2, ou paliers tirés de la grille quand celle-ci échoue.

Le juge est le LiDAR, ce qui avantage la reconstruction qui en est issue. La règle en tient compte pour les grands bâtiments.

## Règle de décision

La maquette est **écartée d'office** si elle couvre moins de 80 % du bâtiment actuel, si plus de 15 % de sa surface tombe là où il n'y a plus de
bâtiment, ou si moins de la moitié de son toit est à 1 m près. Sinon elle est **retenue** dans l'un des cas suivants :

1. sa note est meilleure d'au moins 0,10 m (et sous 2,5 m) ;
2. le bâtiment est grand (25 m de haut ou 1 500 m² et plus), sa note reste à 0,30 m près de celle du LiDAR et sous 2 m, et la part du toit
   fausse de plus de 4 m ne dépasse pas celle du LiDAR de plus de 6 points (sinon le bâtiment a changé depuis) ;
3. la reconstruction LiDAR n'a rien produit, et la note de la maquette est sous 2,5 m.

Le cas 2 repose sur un examen visuel, côte à côte, de 25 grands bâtiments d'une tuile du centre-ville : à précision voisine, la maquette donne des arêtes droites, des édicules
nets et des clochers, là où la reconstruction automatique laisse des lamelles et des coins rognés. Pour les petits bâtiments, l'écart visuel ne justifie
pas une perte de précision. S'il existe deux versions, 2020 a priorité à note égale (avantage de 0,05 m).

## Résultats

| | Emprises |
|---|---:|
| Dans les 34 tuiles | 28 243 |
| Couvertes par la maquette | 19 851 |
| **Retenues** | **2 210** (11 %) |
| dont plus justes que le LiDAR | 1 420 |
| dont aussi justes, et grandes | 735 |
| dont sans toit LiDAR | 55 |
| Écartées, LiDAR plus juste | 16 633 |
| Écartées, périmées ou incomplètes | 997 |
| Écartées, transformées depuis | 11 |

Sur les 18 799 bâtiments à jour, l'écart médian entre les toits de la maquette et le LiDAR est de 0,11 m : la maquette est bonne. Mais elle
simplifie les petits toits, d'où une note moyenne moins bonne que celle du LiDAR dans toutes les classes de taille.

| Hauteur | Bâtiments | Retenus | Note médiane, Ville | Note médiane, LiDAR |
|---|---:|---:|---:|---:|
| moins de 8 m | 3 288 | 253 | 0,56 | 0,31 |
| 8 à 15 m | 14 573 | 1 164 | 0,58 | 0,37 |
| 15 à 25 m | 1 192 | 201 | 0,61 | 0,47 |
| 25 à 50 m | 540 | 420 | 0,67 | 0,55 |
| plus de 50 m | 258 | 172 | 0,85 | 0,66 |

Des 1 048 grands bâtiments, 816 (78 %) viennent de la maquette. Pour l'ensemble des bâtiments retenus, la note moyenne passe de 0,74 m à 0,51 m.

| Secteur et année | Comparés | Retenus |
|---|---:|---:|
| Ville-Marie 2020 | 4 994 | 931 |
| Plateau 2016 | 11 543 | 845 |
| Sud-Ouest 2016 | 2 047 | 258 |
| Outremont 2020 | 1 050 | 127 |
| Autres (en bordure de la zone pilote) | 217 | 49 |

**Démolis ou construits depuis** : 134 solides de plus de 10 m² sur 7 941 (1,7 %) de la maquette de 2020 et 188 sur 22 785 (0,8 %) de celle de
2016 n'ont plus de bâtiment au LiDAR de 2023. À l'inverse, 8 392 emprises des 34 tuiles ne sont pas couvertes :
hors des cinq secteurs, trop petites pour être mesurées (moins de 15 m² au LiDAR), ou construites depuis.

## Nettoyage

Les sols sont retirés, les faces dégénérées ou en double aussi. Les toits sont tournés vers le haut et les murs vers l'extérieur ; leur pied descend 1 m sous
le terrain. Un bâtiment de plus de 3 600 triangles est décimé vers 3 000, ou vers un triangle par mètre carré s'il fait plus de 3 000 m². Total : 823 737 triangles
pour 2 210 bâtiments, médiane 164.

## Limites

- La mesure d'un bâtiment à cheval sur deux tuiles ne porte que sur la partie située dans sa tuile d'attache.
- Les façades de la maquette sont des murs droits : porte-à-faux, arcades et passages couverts n'y sont pas.
- Le LiDAR juge aussi ses propres défauts : un toit vitré mal capté fait baisser la note de la maquette.
- Quelques murs isolés peuvent rester tournés vers l'intérieur dans les solides très complexes.

## Refaire

```
python -m pipeline.maquette extraire     # environ 1 min, une seule fois
python -m pipeline.maquette comparer     # 3 à 4 min pour 34 tuiles, reprend où il en était
python -m pipeline.maquette bilan        # le tableau des mesures, à jour
```

Relancer `comparer` après chaque avancée du LiDAR, et avec `--force` si la règle ou la couche `buildings` change.
