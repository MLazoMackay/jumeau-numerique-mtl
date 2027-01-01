# Interface : direction et règles

Une seule horloge commande la ville : la même heure déplace le soleil et les véhicules. L'interface reste sans couleur pour laisser la carte parler.
La couleur vive est réservée aux lignes de transport, au soleil et à son ciel sur le ruban, et à la pointe de la boussole. L'élément signature est le cadran.

La direction vient de la maquette validée (`docs/maquette/`), avec une décision ultérieure de l'utilisateur : le rail et le panneau sont collés au bord de la fenêtre, le reste flotte.

Inspirations : la densité et les neutres de T3 Code, les commandes noires et le détail automatique de Curbcut. Rien n'en est copié (ni code, ni police, ni logo).

## Jetons

Définis dans `src/styles.css` (variables CSS, exposées à Tailwind par `@theme`).

| Jeton | Clair | Sombre | Usage |
|---|---|---|---|
| surface | #FCFDFE | #1B2130 | rail, panneaux, éléments flottants |
| surface-2 | #F2F4F7 | #232A3B | encadrés, fond du cadran |
| control | #E6E9EE | #2E374B | fond des contrôles, survol |
| raised | #FCFDFE | #4A5670 | segment choisi |
| ink | #171C24 | #EEF2F8 | texte, contrôle actif, focus |
| ink-2, ink-3 | #4A5361, #5D6777 | #B4BDCC, #9BA6B8 | texte secondaire, notes (AA, 4,5:1 au moins sur surface) |
| line, edge | #D9DEE5, #7F8998 | #333D52, #77849C | filets, contours de contrôle (3:1) |
| sun | #F2B53C | #F2B53C | le soleil seulement, toujours cerné |
| ciel | #33415F, #F0B787, #CFE3EF, #F2A973 | les mêmes | ruban de 24 h : nuit, aube, jour, crépuscule |
| nord | #D8432F | #D8432F | pointe de la boussole |

- Rayons par rôle : case à cocher 4 px, contrôle 8 px, surface flottante 12 px, pastille ronde pour les numéros de ligne. Le rail et le panneau ancré n'en ont pas.
- Ombre seulement sur ce qui flotte au-dessus de la carte. Aucun `backdrop-filter` : il serait recalculé à chaque image du canvas.
- Thème : suit `live.dark` (lumière de la scène), fondu de 400 ms, ou « Clair » et « Sombre » au choix.
- Inter variable, chiffres tabulaires. 17 px l'horloge, 16 px les titres, 14 px les groupes, 13 px le courant, 12 et 11 px les notes et les axes.
- Mouvement : 280 ms `cubic-bezier(.32,.72,0,1)` (`--duree`, `--glide`), seulement en réponse à un geste. `prefers-reduced-motion` coupe tout.

## Couleurs de la carte

Elles appartiennent au moteur (`src/engine/lighting/palette.ts`). Point de départ : couleurs relevées à la pipette sur des captures d'Apple Maps, en plein jour.

| Élément | Relevé |
|---|---|
| toit gris, façades gauche et droite | #E0E0DE à #E7E5E3, #B1B1AF, #BBBCB9 |
| toit commercial, façades gauche et droite | #F0EADC à #F7F1E1, #BCB7AB, #C4BFB3 |
| sol, sol commercial | #FAF8F4, #FCF1D5 |
| parc, eau, chaussée | #B9E891, #8CD6F6, #BAC1C1 |
| noms : quartier, rue, parc, halo | #747676, #82837E, #2C753D, #FBFBFA |

Lignes de transport : couleurs des horaires publiés (GTFS), et valeurs de repli dans `src/app/lib/horaire.ts` tant que l'horaire n'est pas chargé.

## Disposition

```
+--+-----------------+------------------------------------+
|# | panneau 320 px  |          [ recherche ]     [fiche] |
|<||                 |                                    |
|--|                 |                                    |
|* |                 |        carte plein cadre           |
|= |                 |                              [N ]  |
|  |                 |                              [+-]  |
|^ |                 |  [ > heure  ruban  vitesses ] [2D] |
|i |                 |  lieu, échelle        attribution  |
+--+-----------------+------------------------------------+
 56
```

Le canvas remplit toujours la fenêtre. Deux surfaces sont collées au bord gauche ; tout le reste flotte dans la **zone libre** (`.scene`), à droite du panneau,
et s'y recentre. Ouvrir ou masquer le panneau déplace d'un même mouvement le tiroir, la zone libre et le centre optique de la caméra
(`cadrer` dans `src/app/Map.tsx`, par `setViewOffset`, même durée et même courbe que le CSS).

| Élément | Place et taille |
|---|---|
| Rail | collé à gauche, pleine hauteur, 56 px, filet côté carte, toujours visible. Icônes seules dans des cases de 40 px, nom en infobulle et en `aria-label`. De haut en bas : logo, bouton du panneau, panneaux du registre (l'actif sur une case d'encre), puis Partager, Thème, Sources |
| Panneau | collé au rail, pleine hauteur, 320 px |
| Recherche | en haut au centre de la zone libre, 360 sur 40 px, à 16 px du bord, toujours visible |
| Fiche | en haut à droite, 288 px : libellé à gauche, valeur à droite, filets, bouton « Suivre » plein. Une ligne qui répète le titre est retirée, une heure ne passe jamais seule à la ligne (`lignesUtiles` dans `format.ts`). Le rappel du suivi se range sous la recherche |
| Barre de temps | en bas au centre, 800 sur 60 px au plus, à 32 px du bord |
| Commandes | en bas à droite, 44 px : boussole, zoom, 2D ou 3D, vue initiale, plein écran |
| Dernière ligne | à 8 px du bord : lieu et échelle à gauche, attribution à droite, sans fond, avec un halo. Rien ne la recouvre et elle n'est jamais tronquée |

### Masquer le panneau

- Un seul bouton, juste sous le logo, qui ne change jamais de place : « Masquer le panneau », puis « Afficher le panneau », qui rend le dernier ouvert. Raccourci Ctrl B (Cmd B sur Mac).
- Une icône de panneau ouvre directement le sien, même quand tout est masqué ; l'icône active le masque. Échap aussi, depuis le panneau ou la carte.
- L'état et le dernier panneau (`ui.panel`, `ui.dernier`) sont retenus d'une visite à l'autre.
- Passer d'un panneau à l'autre ne fait rien glisser. Si le focus était dans le panneau masqué, il revient à son icône.

### Quand la place manque

La zone libre décide (requêtes de conteneur `scene`), pas la fenêtre.

| Largeur de la zone libre | Effet |
|---|---|
| moins de 992 px, fiche ouverte | la fiche pousse la recherche vers la gauche, puis la rétrécit |
| 960 px et moins | barre de temps plus serrée |
| 880 px et moins | mois abrégé, un seul bouton de vitesse |
| 720 px et moins | pas de nom de lieu au bas |
| 640 px et moins | barre de temps sur deux rangées, commandes au-dessus, fiche sous la recherche, attribution courte |

Fenêtre de moins de 520 px de haut : commandes réduites à l'essentiel, fiche à leur gauche.
Sous 768 px : le rail devient une barre en bas (icône et nom : panneaux et Sources), le panneau une feuille à deux crans (48 % et 86 %), la recherche prend toute la largeur en haut.
Les commandes passent dessous à droite, avec le partage, et une fiche longue se place devant elles ; le thème se règle dans le panneau Vue.

### Clavier

| Touche | Effet |
|---|---|
| Ctrl K ou / | recherche. Échap ferme la liste, puis vide le champ et rend le clavier à la carte |
| Ctrl B | masquer ou afficher le panneau |
| Espace | lecture ou pause, quand rien n'a le focus ou la carte |
| Échap | masquer le panneau, ou fermer ce qui est ouvert au-dessus |

Dans un champ de texte ou une fenêtre ouverte, Ctrl B et / ne font rien (`src/app/lib/clavier.ts`).
L'anneau de focus de la carte s'éteint au clic. Seules les touches qui mènent à la carte ou la déplacent (Tab, flèches, + et -) le rallument, jamais un raccourci.

## Temps réel

Dans le panneau Transport, sous « Bus » : point d'encre, « STM en direct » et l'âge des positions, en une ligne. Le point est noir, comme celui de « Maintenant » :
la couleur reste aux lignes. Sous la liste, un encadré pour le direct (combien de bus, source) précède celui des horaires planifiés (tout le reste).
Un avis du métro se place sous « Métro », avec la pastille de sa ligne, et seulement à l'heure « Maintenant ». Il s'efface si la STM ne le confirme plus.
Le nombre de lignes de bus touchées ne paraît qu'en direct : sans bus réel, aucune fiche ne porterait l'avis.
Fiche d'un bus réel : ligne, direction, prochain arrêt, horaire (« 3 min de retard », « À l'heure »), affluence, puis « Position en direct » et son âge.
Une ligne sans donnée ne paraît pas. Hors de son tracé, le prochain arrêt devient « Hors du trajet prévu ». L'avis de la STM sur la ligne suit, en note.
Sans relais (`VITE_RELAIS`), rien de tout cela n'existe à l'écran.

## Recherche

`src/app/lib/recherche.ts`, sans accents, majuscules ni ponctuation. Dans l'ordre : nom exact, famille de stations, début du nom, début d'un mot, tous les mots.

- Abréviations : st, ste, mt, bd, blvd, mtl, ndg, cdn. La saisie telle quelle compte aussi : « st » trouve encore « Stéphanie ».
- « REM », « métro », « train » ou « station » donnent toutes les stations du réseau, par ordre alphabétique.
- Le réseau et le secteur précisent un nom (« mcgill rem », « gare dorval »), seulement si aucun nom ne répond à lui seul.
- « Effacer la recherche » reste atteignable au clavier et par un lecteur d'écran, liste ouverte comprise.

## Cadran

La ville vue du dessus : l'horizon au bord, le zénith au centre, le nord vrai en haut. La bande grise couvre toutes les positions possibles du soleil
à Montréal, entre les deux solstices ; la courbe est la course du jour, un point par heure, un gros point aux trois heures.
Le pointillé est l'axe du boulevard Saint-Laurent (303°), le « nord » des Montréalais. Au centre, un immeuble aligné sur la trame projette son ombre réelle.

- Mode ambiance : on place le soleil où l'on veut (souris, doigt, flèches, ou champs Azimut et Hauteur).
- Soleil réel : on glisse le soleil le long de sa course, et l'heure suit.
- Le petit anneau montre où est le vrai soleil quand on s'en écarte. Soir et Nuit montrent une lune.

## Temps

Une rangée : lecture ou pause, l'heure et la date (le tout ouvre le calendrier), le ruban, le lien entre lumière et heure, les vitesses, « Maintenant ».
Le ruban couvre 24 h de la date affichée. Ses couleurs sont calculées (`ciel` dans `src/app/lib/soleil.ts`) : nuit sous -9°, orangé à l'horizon, plein jour au-dessus de 8°.
Sous lui, les heures réelles du lever et du coucher (centre du disque à -0,833°), et midi, qui s'efface s'il reste moins de 12 px entre deux heures. Le soleil rond est le curseur : souris, doigt ou flèches.
« Maintenant » revient au direct, et son point est plein quand on y est. Le bouton soleil lie la lumière à l'heure. Changer l'heure ou la vitesse quitte le direct.
Un lien partagé en pause montre 1x, la vitesse à laquelle la lecture reprendra.

## Mots

- « En direct » est réservé aux bus de la STM dont la position réelle est reçue, toujours avec son âge (« il y a 8 s »). Tout le reste est « planifié ».
- Une panne se dit en une ligne, sans alarme : « STM : positions en direct indisponibles, horaire planifié. » Des données d'essai se disent « simulation », jamais « en direct ».
- Les avis de la STM sont cités dans ses mots, sous « Avis de la STM ». Rien ne s'affiche quand le service est normal.
- Ne jamais laisser croire à un site officiel : la STM est nommée comme source, pas comme auteur.
- Heures « 8 h 05 », dates « mardi 29 décembre 2026 », espaces insécables avant : ; ? ! % et les unités (`src/app/lib/temps.ts`, `format.ts`).
- Une action garde son nom du début à la fin : « Partager : copier le lien », puis « Lien copié ».

## Code

- `src/app/panels/index.ts` : registre des panneaux. Un nouveau panneau = un fichier et une ligne : le rail, la barre du téléphone, le tiroir et la mémoire suivent.
- `src/app/Rail.tsx` : rail et tiroir. `src/app/lib/panneau.ts` : ouvrir et basculer. Les largeurs 56 et 320 px sont dans `styles.css` (`--rail`, `--panneau`) et dans `App.tsx` (`RAIL`, `PANNEAU`).
- `src/app/ui/controles.tsx` : interrupteur, case, curseur, segments, section repliable, bouton à icône (Base UI).
- Chaque composant s'abonne à la plus petite tranche du store. Boussole et échelle lisent la caméra à chaque image et écrivent dans le DOM sans passer par React (`useImage`).
- `src/app/lib/moteur.ts` charge three et le moteur après l'interface. `src/app` n'importe jamais three.
- Lien : `src/app/Map.tsx` l'écrit au plus une fois par seconde, `src/engine/hash.ts` le lit. `&soleil=azimut,hauteur` garde un soleil déplacé à la main ; `&ui=0` affiche la carte seule avec son attribution.
- Mémoire locale : panneau ouvert ou masqué, dernier panneau, thème, sections ouvertes, qualité et niveau de détail. Le reste vient du lien.
