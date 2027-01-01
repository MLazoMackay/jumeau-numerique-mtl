# Relais des bus en temps réel

La STM donne la position de ses bus à qui présente une clé secrète. Un site public ne peut pas cacher une clé :
ce petit programme, hébergé gratuitement chez Cloudflare, la garde et fait suivre les données au site.
Tant qu'il n'est pas branché, le site suit les horaires planifiés, comme avant.

## Mise en route (une fois, environ 15 minutes, possible sur un téléphone)

Il faut : la clé de la STM (portail des développeurs de la STM) et un accès au dépôt GitHub du site.
Utiliser le navigateur, pas l'application GitHub. Les menus de Cloudflare sont en anglais.

**1. Créer le compte.** Sur `dash.cloudflare.com/sign-up`, courriel et mot de passe, puis confirmer le courriel. Le forfait gratuit suffit :
ni carte de crédit ni nom de domaine.

**2. Publier le relais.**

1. Menu **Workers & Pages**, puis **Create application**.
2. Choisir GitHub, autoriser Cloudflare pour le seul dépôt `jumeau-numerique-mtl`, puis le sélectionner.
3. Remplir, sans toucher au reste :
   - nom du projet : `jumeau-relais` (exactement, sinon la publication échoue) ;
   - **Root directory** : `relais` (ce champ peut être dans **Advanced settings**, sous le nom **Path**) ;
   - **Deploy command** : `npx wrangler deploy` (déjà inscrit).
4. **Save and Deploy**, puis attendre la fin. Si Cloudflare demande un sous-domaine `workers.dev`, en choisir un : il sera public.

**3. Ajouter la clé.** Dans le Worker `jumeau-relais` : **Settings**, **Variables and Secrets**, **Add**.
Type **Secret**, nom `STM_CLE`, valeur : la clé. Puis **Deploy**. Ne jamais mettre la clé ailleurs, surtout pas dans GitHub.

**4. Vérifier.** L'adresse est dans **Settings**, **Domains & Routes** (ou l'onglet **Domains**) : `https://jumeau-relais.<sous-domaine>.workers.dev`.
L'ouvrir dans le navigateur. La réponse attendue est un refus, et c'est normal :

> Relais en ligne, clé enregistrée. Il ne répond qu'au site du jumeau de Montréal.

Si elle dit « clé STM_CLE absente », refaire l'étape 3. Ce message ne dit pas si la STM accepte la clé : l'étape 5 le montrera.

**5. Brancher le site.** Sur GitHub, dans le dépôt :

1. **Settings**, **Secrets and variables**, **Actions**, onglet **Variables**, **New repository variable**.
   Nom `RELAIS`, valeur : l'adresse de l'étape 4, sans barre oblique à la fin. **Add variable**.
2. **Actions**, **Publier sur GitHub Pages**, **Run workflow**, branche `main`, **Run workflow**.
3. Quelques minutes plus tard, recharger le site.

Pour débrancher : supprimer la variable `RELAIS` et relancer la publication.

## Si les bus en direct ne paraissent pas

Dans Cloudflare, Worker `jumeau-relais`, section des journaux (**Observability** ou **Logs**) :

| Ligne | Sens |
|---|---|
| `STM /bus : 400`, `401` ou `403` | clé refusée : la vérifier sur le portail de la STM, puis refaire l'étape 3 |
| `STM /bus : 429` | limite de la STM atteinte, souvent parce que la même clé sert ailleurs ; retour au plus tard le lendemain |
| `STM /bus : 5..` ou `pas de réponse` | panne de la STM, rien à faire |

## Limites

La STM accorde 10 000 requêtes par jour à tout le compte. Le relais la consulte à intervalles fixes, et seulement si le site est ouvert quelque part :

| Adresse | Contenu | Au plus une demande par | Par jour, au pire |
|---|---|---|---|
| `/bus` | positions | 15 s | 5 760 |
| `/trajets` | heures prévues, annulations | 60 s | 1 440 |
| `/etat` | état du service | 120 s | 720 |
| | | **Total** | **7 920** |

Ce total ne dépend pas du nombre de visiteurs : un seul objet durable (`Gardien`) parle à la STM pour le monde entier, et une panne n'accélère rien.
Il reste environ 2 000 requêtes pour des essais avec la même clé. Avec 12, 45 et 90 s, le total serait de 10 080, donc trop.
Si la STM flanche, la dernière bonne copie sert encore 2 minutes après sa durée normale, avec sa vraie heure (`x-recu`), puis le relais répond 503.

Cloudflare accorde 100 000 requêtes par jour. Un site ouvert qui suit ces intervalles en fait 330 par heure : environ 300 heures de visite par jour.
Au-delà, Cloudflare refuse jusqu'à minuit UTC (19 h ou 20 h à Montréal) et rien n'est facturé.

## Pour qui modifie le code

- `relais.js` est tout le programme, `wrangler.jsonc` sa configuration. Chaque changement poussé sur `main` est republié par Cloudflare.
  Pour ne republier que si ce dossier change : **Settings**, **Build**, **Build watch paths**, `relais/*`.
- Tests : `npm test` à la racine, sans réseau. Essai local : `npx wrangler dev` dans ce dossier, avec la clé dans `.dev.vars` (à ne jamais ajouter au dépôt).
- Le fichier principal n'exporte que le Worker et sa classe : Cloudflare refuse de démarrer s'il exporte un nombre ou un texte.
- L'origine se falsifie hors d'un navigateur : elle décourage la réutilisation par d'autres sites, rien de plus. La clé et la limite de la STM n'en dépendent pas.
- Coller le fichier dans l'éditeur du tableau de bord ne suffit pas : l'objet durable est déclaré dans `wrangler.jsonc`.

## Non vérifié

- Aucune réponse de la vraie STM avec une clé valide : ni le format, ni la fréquence des mises à jour. Sans clé valide, elle répond 400 « Invalid API Key ».
- Aucune publication sur un vrai compte Cloudflare. Le programme a tourné dans son moteur local (workerd), contre une fausse STM.
- Les menus viennent de recherches dans la documentation de Cloudflare et de GitHub, le 1er janvier 2027, sans les avoir ouverts : un libellé peut différer.

Données : STM, licence CC-BY 4.0. Projet indépendant, sans lien avec la STM.
