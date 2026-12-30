import type { LightPreset } from '../../engine/lighting/palette'
import type { AppState, TransitMode } from '../../state/store'
import { cle, local } from './temps'

type Soleils = Record<LightPreset, { azimuth: number; altitude: number }>

/** Paramètres du lien partageable, relus par applyHash (src/engine/hash.ts) : lumière, heure, vitesse, modes de transport. */
export function parametres({ view, clock, transit }: Pick<AppState, 'view' | 'clock' | 'transit'>, soleils: Soleils) {
  const p = [`lumiere=${view.lightMode === 'reel' ? 'reel' : view.lightPreset}`]
  if (view.lightMode === 'ambiance') {
    const s = soleils[view.lightPreset]
    const az = Math.round(view.sunAzimuth)
    const alt = Math.round(view.sunAltitude)
    if (az !== s.azimuth || alt !== s.altitude) p.push(`soleil=${az},${alt}`)
  }
  if (!clock.live) {
    const l = local(clock.now)
    const deux = (n: number) => String(Math.floor(n)).padStart(2, '0')
    p.push(`t=${cle(l)}T${deux(l.min / 60)}:${deux(l.min % 60)}`)
    if (!clock.playing || clock.speed !== 1) p.push(`vitesse=${clock.playing ? clock.speed : 0}`)
  }
  p.push(`transport=${(Object.keys(transit.modes) as TransitMode[]).filter((m) => transit.modes[m]).join(',')}`)
  return `&${p.join('&')}`
}

/** Paramètres propres à cette fenêtre (qualité, couches chargées), gardés dans l'adresse mais absents du lien partagé. */
export const locaux = (hash: string) =>
  hash.split('&').slice(1).filter((x) => /^(q|couches|ui)=/.test(x)).map((x) => `&${x}`).join('')
