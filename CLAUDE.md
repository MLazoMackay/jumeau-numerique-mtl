# Consignes du projet

- Lire ARCHITECTURE.md avant de toucher au format des tuiles, aux coordonnées ou au store.
- Interface, documentation et messages de commit en français. Jamais de tiret cadratin.
- `three` reste épinglé à 0.187.0 : la version 0.188 retire les passes dont dépendent n8ao et postprocessing.
- Vérifier visuellement avec `node scripts/shot.mjs` en plus de `npm run typecheck` et `npm test`.
- Les fichiers bruts et le cache vont dans `$MTL_WORK`, jamais dans le dépôt.
