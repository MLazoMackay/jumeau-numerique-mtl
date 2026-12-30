# Véhicules : références à suivre

À lire avant de modéliser. Les modèles sont construits en code, sans fichier téléchargé. Les photos servent seulement
de modèle visuel : elles restent hors du dépôt, dans `$MTL_WORK/vehicules/`. Les OUVRIR avant de dessiner.
Aucun logo, aucune publicité, aucun numéro de véhicule.

## Bus STM : photos fournies par l'utilisateur, à respecter en priorité

Deux livrées circulent. Faire les deux (attribution stable par véhicule ; la répartition réelle est inconnue).

**Nouvelle livrée** (`stm-nouvelle-profil.jpg`, `stm-nouvelle-arriere.jpg`, `stm-nouvelle-avant.jpg`). De l'avant vers l'arrière :
- Avant et montants bleu vif, avec un panneau blanc sous le pare-brise. Le bleu s'arrête en diagonale :
  environ 39 % de la longueur au niveau du toit, 14 % au bas des fenêtres.
- Milieu blanc, toit blanc avec caissons.
- Arrière, de 67 % à 94 % de la longueur : trois pétales arrondis qui se chevauchent, bleu, vert puis jaune.
  C'est le signe distinctif du bus, il doit se reconnaître d'un coup d'oeil. Fond blanc derrière, panneau arrière blanc.
- Bandeau de fenêtres sombre et continu, jupe grise en bas, pare-chocs noirs.

**Ancienne livrée** (`stm-ancienne.jpg`) : caisse et toit blancs, large bande bleue sous les fenêtres qui fait le tour
par l'avant, jupe grise, pare-brise très sombre avec girouette ambrée au-dessus.

| Couleur | Mesurée sur les photos (ombre et reflets compris) | Teinte de départ |
|---|---|---|
| Bleu vif | #0F70C0 à #5FACE7 | #1F8FDB |
| Vert | #14734A à #40734E | #1B8A50 |
| Jaune | #DAC51D, #D7D12A | #E8D41F |
| Bleu, ancienne livrée | #3776A9 | #2F7FC1 |
| Blanc | #DEE4EE à #ECEBEC | #F2F4F6 |
| Jupe | #808083 à #909193 | #8C8E91 |

Dimensions Nova LFS : 12,2 x 2,59 m, hauteur 3,15 à 3,25 m ; articulé 18,9 m (fiches Nova Bus et STM).
Le GTFS ne dit pas quels voyages sont faits en articulé.

## REM : images et cotes officielles (rem.info)

`rem-avant.jpg`, `rem-profil.jpg`. Deux voitures hors pointe, quatre en pointe (76,20 m). Largeur 2,94 m, hauteur 3,90 m
sans le pantographe. Caisse blanche, long bandeau noir qui englobe fenêtres et portes, filet vert en bas de caisse.
Face avant noire vitrée, cernée d'un large contour vert lime (#88A631) qui revient sur les côtés. Pantographe et caissons sur le toit.

## Métro

Cotes : fiche STM citée par Wikipédia (articles MPM-10 et MR-73).

- **Azur (MPM-10)**, `azur-avant.jpg` : rame fixe de 9 voitures, 152,44 m ; voiture 16,81 m, voiture d'extrémité 17,39 m ;
  largeur 2,51 m, hauteur 3,71 m ; intercirculation ouverte. Face gris argent autour d'un grand masque noir vitré,
  fine barre lumineuse blanche horizontale sous le pare-brise. Côtés gris argent, touches bleues, portes et vitres sombres.
- **MR-73** : 3 voitures par élément, rames de 6 ou 9 voitures ; largeur 2,5 m ; voiture d'environ 16,9 m (à confirmer).
  `mr73-avant.jpg` : caisse bleu moyen, face bleue avec un large panneau blanc horizontal sous le pare-brise, phares ronds
  superposés dans deux cadres noirs aux extrémités du panneau, grand pare-brise plat, bande blanche sur les côtés.

| Ligne | Matériel | Voitures par rame |
|---|---|---|
| Orange | Azur | 9 |
| Verte | Azur, et 13 rames MR-73 | 9 |
| Jaune | MR-73 | 9 |
| Bleue | MR-73 | 6 |

## Trains exo

Source : Wikipédia (Exo commuter rail, ALP-45DP, MultiLevel Coach) et photo `exo-voitures.jpg`.

- Livrée actuelle : caisse gris argent, plus claire sur la voiture de tête, sans blanc ni violet. Signe distinctif : un très
  grand U arrondi plein, sur les deux étages, au centre de chaque voiture, bleu (#5585DC) ou menthe (#B4E6D5),
  en alternance d'une voiture à l'autre. Voiture de tête sans U, face grise à grand pare-brise noir.
- Deux rangées de fenêtres foncées sur toute la longueur, deux portes par côté vers les extrémités, bas de caisse sombre.
- Rame photographiée : au moins 6 voitures. Longueur réelle par départ inconnue : prendre 6 voitures.
- Livrée des locomotives non confirmée : gris argent et noir, sobre.
- Locomotives : ALP-45DP (21,8 x 2,95 x 4,4 m) à Mont-Saint-Hilaire, Vaudreuil-Hudson et Saint-Jérôme ; F59PHI à
  Vaudreuil-Hudson, Saint-Jérôme et Candiac ; F59PH à Mont-Saint-Hilaire et Mascouche ; Siemens EC-42 récentes à
  Saint-Jérôme et Vaudreuil-Hudson.
- Voitures : toutes à deux niveaux, les voitures à un niveau sont retirées. MultiLevel (25,91 x 3,05 x 4,42 m), obligatoires
  à Mascouche et Mont-Saint-Hilaire ; BiLevel Bombardier et CRRC sur les autres lignes.
