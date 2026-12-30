# Jumeau de Montréal

Jumeau numérique 3D de l'agglomération de Montréal, dans le navigateur : bâtiments reconstruits à partir du LiDAR,
arbres à leur position réelle, rues nommées, lumière réglable, et transport en commun animé selon les horaires publiés.

**Site : https://mlazomackay.github.io/jumeau-numerique-mtl/**

État : aperçu. Le centre est détaillé ; ailleurs, les bâtiments sont en volumes simples ou absents tant que leur LiDAR n'est
pas traité. Les véhicules suivent les horaires **planifiés**, pas leur position en temps réel.

## Lancer

```bash
npm install
npm run donnees
npm run dev
```

`npm run donnees` récupère les tuiles publiées (branche `donnees`) dans `public/data`. Un navigateur avec WebGL 2 suffit ;
une carte graphique dédiée est recommandée en qualité élevée.

## Comprendre

- [ARCHITECTURE.md](ARCHITECTURE.md) : coordonnées, format des tuiles, couches, budgets.
- [docs/design.md](docs/design.md) : interface. [docs/maquette-ville.md](docs/maquette-ville.md) : maquettes de la Ville comparées au LiDAR.
- `src/engine` : moteur (three.js), une couche par dossier. `src/app` : interface (React). `pipeline` : production des données (Python).
- Ajouter un panneau : un fichier dans `src/app/panels` et une ligne dans son `index.ts`.

## Sources et licences des données

| Donnée | Source | Licence |
|---|---|---|
| Relief, toits, arbres détectés | LiDAR aéroporté, gouvernement du Québec, diffusé par Ressources naturelles Canada (CanElevation) | Licence du gouvernement ouvert, Canada ; CC-BY 4.0 (Québec) |
| Voirie, inventaire des arbres, parcs, géobase, maquettes 3D 2016 et 2020 | Ville de Montréal, données ouvertes | CC-BY 4.0 |
| Emprises, eau, occupation du sol, rues hors de l'île | Overture Maps, © les contributeurs d'OpenStreetMap | ODbL |
| Horaires | STM, REM, exo, STL, RTL | Conditions de chaque organisme (CC-BY 4.0 pour la STM et exo) |
| Quelques modèles de monuments et de ponts | Voir la fenêtre Sources de l'app | Voir la fenêtre Sources |

Projet indépendant, sans lien avec ces organismes.
