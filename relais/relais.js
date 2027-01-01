/**
 * Relais entre le site et les données en temps réel de la STM (Cloudflare Worker, forfait gratuit, sans dépendance).
 *
 * La STM exige une clé secrète et limite le compte à 10 000 requêtes par jour : le navigateur ne peut pas l'appeler lui-même.
 * Le Worker filtre les visiteurs. Un seul objet durable, `Gardien`, parle à la STM pour le monde entier et garde la dernière réponse.
 * La Cache API ne convient pas ici : Cloudflare ne la garantit que sur un domaine personnalisé, pas sur une adresse workers.dev.
 *
 * Requêtes à la STM au pire, avec des visiteurs jour et nuit : une par durée et par chemin, quel que soit leur nombre.
 * 86 400 s / 15 + 86 400 / 60 + 86 400 / 120 = 5 760 + 1 440 + 720 = 7 920 par jour, sur 10 000.
 */
const STM = 'https://api.stm.info/pub/od/'
const PROTOBUF = 'application/x-protobuf'

/** `duree` (ms) : temps minimal entre deux demandes à la STM, réussies ou non. Refaire le calcul ci-dessus avant d'y toucher. */
const CHEMINS = {
  '/bus': { amont: `${STM}gtfs-rt/ic/v2/vehiclePositions`, type: PROTOBUF, duree: 15_000 },
  '/trajets': { amont: `${STM}gtfs-rt/ic/v2/tripUpdates`, type: PROTOBUF, duree: 60_000 },
  '/etat': { amont: `${STM}i3/v2/messages/etatservice`, type: 'application/json; charset=utf-8', duree: 120_000 },
}
/** Si la STM flanche, la dernière bonne copie sert encore 2 minutes après sa durée normale. */
const SECOURS = 120_000
/** Après un refus 429, attendre au moins une minute. */
const PAUSE_429 = 60_000
const DELAI = 8_000
/** Une valeur du stockage est limitée en taille : une réponse est rangée par morceaux. */
const MORCEAU = 1_000_000

const SITE = 'https://mlazomackay.github.io'
const LOCAL = /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d{1,5})?$/
const admise = (origine) => origine === SITE || LOCAL.test(origine ?? '')

const json = (status, erreur, headers) =>
  new Response(JSON.stringify({ erreur }), {
    status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', vary: 'origin', ...headers },
  })

export default {
  async fetch(requete, env) {
    const origine = requete.headers.get('origin')
    if (!admise(origine)) {
      // Adresse ouverte directement : dire au propriétaire si tout est en place, sans rien livrer
      const cle = env.STM_CLE?.trim() ? 'clé enregistrée' : 'clé STM_CLE absente'
      return json(403, `Relais en ligne, ${cle}. Il ne répond qu'au site du jumeau de Montréal.`)
    }
    const cors = { 'access-control-allow-origin': origine, 'access-control-expose-headers': 'x-recu', vary: 'origin' }
    if (requete.method === 'OPTIONS')
      return new Response(null, { status: 204, headers: { ...cors, 'access-control-allow-methods': 'GET, OPTIONS', 'access-control-max-age': '86400' } })
    if (requete.method !== 'GET') return json(405, 'Méthode non permise.', { ...cors, allow: 'GET, OPTIONS' })
    const { pathname } = new URL(requete.url)
    if (!Object.hasOwn(CHEMINS, pathname)) return json(404, 'Adresse inconnue.', cors)
    try {
      const gardien = env.GARDIEN.get(env.GARDIEN.idFromName('stm'), { locationHint: 'enam' })
      const reponse = await gardien.fetch(`https://gardien${pathname}`)
      const headers = new Headers(reponse.headers)
      for (const [nom, valeur] of Object.entries(cors)) headers.set(nom, valeur)
      return new Response(reponse.body, { status: reponse.status, headers })
    } catch {
      return json(503, 'Le relais est indisponible.', cors)
    }
  },
}

/** Exemplaire unique : tient les copies, espace les demandes à la STM et retient les deux s'il est mis en veille. */
export class Gardien {
  /** Par chemin : `prochain` (pas de demande avant), `recu` (réponse de la STM), `morceaux`, `erreur`, puis `corps` en mémoire seulement. */
  #copies = {}
  #enCours = {}
  #stockage
  #cle

  constructor(etat, env) {
    this.#stockage = etat.storage
    this.#cle = env.STM_CLE?.trim()
    etat.blockConcurrencyWhile(() => this.#relire())
  }

  async fetch(requete) {
    const { pathname: chemin } = new URL(requete.url)
    const { type, duree } = CHEMINS[chemin]
    if (!this.#cle) return json(503, 'La clé de la STM manque au relais.')
    if (!this.#enCours[chemin] && Date.now() >= this.#copies[chemin].prochain)
      this.#enCours[chemin] = this.#demander(chemin).finally(() => { delete this.#enCours[chemin] })
    await this.#enCours[chemin]
    const { corps, recu, erreur } = this.#copies[chemin]
    if (!corps || Date.now() - recu >= duree + SECOURS) return json(503, erreur ?? 'La STM ne répond pas.')
    return new Response(corps, { headers: { 'content-type': type, 'cache-control': 'no-store', 'x-recu': String(recu) } })
  }

  async #demander(chemin) {
    const { amont, duree } = CHEMINS[chemin]
    const copie = this.#copies[chemin]
    // Noté avant l'appel : même si l'objet redémarre au milieu, la demande est comptée
    copie.prochain = Date.now() + duree
    await this.#noter(chemin)
    let statut = 0
    try {
      // Pas de redirection suivie : elle emporterait la clé vers un autre serveur
      const reponse = await fetch(amont, { headers: { apikey: this.#cle }, redirect: 'manual', cache: 'no-store', signal: AbortSignal.timeout(DELAI) })
      statut = reponse.status
      const recu = Date.now()
      const corps = new Uint8Array(await reponse.arrayBuffer())
      const page = reponse.headers.get('content-type')?.startsWith('text/html')
      if (statut === 200 && corps.length && !page) {
        Object.assign(copie, { corps, recu, morceaux: Math.ceil(corps.length / MORCEAU), erreur: undefined })
        return await this.#noter(chemin, corps)
      }
    } catch {
      // Ne jamais montrer ni consigner l'erreur d'origine : elle peut citer l'en-tête, donc la clé
    }
    console.warn(`STM ${chemin} : ${statut || 'pas de réponse'}`)
    // La STM répond 400 « Invalid API Key » à une clé absente ou fausse (constaté le 1er janvier 2027)
    copie.erreur = [400, 401, 403].includes(statut) ? 'La STM refuse la clé du relais.'
      : statut === 429 ? 'La limite de requêtes de la STM est atteinte.' : 'La STM ne répond pas.'
    if (statut === 429) copie.prochain = Math.max(copie.prochain, Date.now() + PAUSE_429)
    await this.#noter(chemin)
  }

  #noter(chemin, corps) {
    const { corps: _, ...fiche } = this.#copies[chemin]
    const lignes = { [chemin]: fiche }
    // slice et non subarray : sinon chaque morceau emporterait la réponse entière
    if (corps) for (let i = 0; i < fiche.morceaux; i++) lignes[`${chemin}:${i}`] = corps.slice(i * MORCEAU, (i + 1) * MORCEAU)
    return this.#stockage.put(lignes)
  }

  async #relire() {
    const fiches = await this.#stockage.get(Object.keys(CHEMINS))
    for (const chemin of Object.keys(CHEMINS)) {
      const copie = { prochain: 0, recu: 0, morceaux: 0, ...fiches.get(chemin) }
      this.#copies[chemin] = copie
      if (!copie.morceaux || Date.now() - copie.recu >= CHEMINS[chemin].duree + SECOURS) continue
      const cles = Array.from({ length: copie.morceaux }, (_, i) => `${chemin}:${i}`)
      const lus = await this.#stockage.get(cles)
      if (lus.size === cles.length) copie.corps = new Uint8Array(await new Blob(cles.map((c) => lus.get(c))).arrayBuffer())
    }
  }
}
