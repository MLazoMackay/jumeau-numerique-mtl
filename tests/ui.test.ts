import { afterEach, describe, expect, it, vi } from 'vitest'
import { distance, echelle, encre, lignesUtiles, nombre, plier, pourcent } from '../src/app/lib/format'
import { pastilles } from '../src/app/lib/horaire'
import { parametres } from '../src/app/lib/lien'
import { basculerPanneau, ouvrirPanneau } from '../src/app/lib/panneau'
import { restaurer } from '../src/app/lib/prefs'
import { chercher, normaliser } from '../src/app/lib/recherche'
import { carre, ciel, depuisCadran, direction, journee, minuteProche, NORD_MTL, ombre, versCadran } from '../src/app/lib/soleil'
import { cleDe, dateBreve, dateCourte, dateLongue, grilleDuMois, heure, local, plusJours, versMs } from '../src/app/lib/temps'
import type { Engine } from '../src/engine/Engine'
import { applyHash, montrealTime } from '../src/engine/hash'
import { PRESET_SUN } from '../src/engine/lighting/Lighting'
import { useApp } from '../src/state/store'

const N = '\u00A0'
const noel = { y: 2026, m: 12, d: 29 }

describe('heures et dates de Montréal', () => {
  it('écrit les heures à la québécoise', () => {
    expect(heure(485)).toBe(`8${N}h${N}05`)
    expect(heure(0)).toBe(`0${N}h${N}00`)
    expect(heure(1439.9)).toBe(`23${N}h${N}59`)
  })
  it('écrit les dates', () => {
    expect(dateLongue(noel)).toBe(`mardi 29${N}décembre 2026`)
    expect(dateCourte({ y: 2027, m: 1, d: 1 })).toBe(`1er${N}janv. 2027`)
    expect(dateBreve(noel)).toBe(`mar. 29${N}décembre`)
    expect(dateBreve({ y: 2027, m: 1, d: 11 }, true)).toBe(`lun. 11${N}janv.`)
  })
  it('concorde avec le moteur, été comme hiver', () => {
    for (const s of ['2026-12-29T17:24', '2027-07-04T08:00', '2027-03-14T12:00', '2027-11-07T00:30']) {
      const [d, h] = s.split('T')
      const [y, m, j] = d.split('-').map(Number)
      const [hh, mm] = h.split(':').map(Number)
      expect(versMs({ y, m, d: j }, hh * 60 + mm)).toBe(montrealTime(s))
    }
  })
  it('fait l\'aller-retour, y compris les jours de changement d\'heure', () => {
    for (const j of [noel, { y: 2027, m: 3, d: 14 }, { y: 2027, m: 11, d: 7 }])
      for (const min of [0, 45, 200, 720, 1439]) {
        const l = local(versMs(j, min))
        expect([l.y, l.m, l.d, l.min]).toEqual([j.y, j.m, j.d, min])
      }
  })
  it('reporte l\'heure sautée du 14 mars 2027 dans le sens du geste', () => {
    const j = { y: 2027, m: 3, d: 14 }
    const lu = (min: number, apres?: boolean) => local(versMs(j, min, apres)).min
    expect([119, 120, 150, 179, 180].map((m) => lu(m))).toEqual([119, 180, 210, 239, 180])
    expect([119, 120, 150, 179, 180].map((m) => lu(m, false))).toEqual([119, 60, 90, 119, 180])
    // Au clavier, dans les deux sens et par les deux pas du curseur : on franchit le trou sans tourner en rond
    for (const pas of [1, 15]) {
      const vers = (de: number, a: number) => {
        let m = de
        for (let n = 0; m !== a && n < 2000; n++) {
          const v = m + (a > de ? pas : -pas)
          const suite = lu(v, v > m)
          expect(Math.sign(suite - m)).toBe(Math.sign(a - de))
          m = suite
        }
        return m
      }
      expect(vers(60, 300)).toBe(300)
      expect(vers(300, 60)).toBe(60)
    }
    expect(montrealTime('2027-03-14T02:30')).toBe(versMs(j, 150))
    expect(new Date(montrealTime('2027-03-14T02:30')).toISOString()).toBe('2027-03-14T07:30:00.000Z')
  })
  it('garde la première des deux heures répétées du 7 novembre 2027', () => {
    expect(new Date(versMs({ y: 2027, m: 11, d: 7 }, 90)).toISOString()).toBe('2027-11-07T05:30:00.000Z')
  })
  it('change de jour à minuit, heure locale', () => {
    expect(cleDe(Date.UTC(2026, 11, 30, 4, 59))).toBe('2026-12-29')
    expect(cleDe(Date.UTC(2026, 11, 30, 5, 0))).toBe('2026-12-30')
  })
  it('dresse le mois du dimanche au samedi', () => {
    const g = grilleDuMois(2027, 2)
    expect(g[0][0]).toEqual({ y: 2027, m: 1, d: 31 })
    expect(g.at(-1)!.at(-1)).toEqual({ y: 2027, m: 3, d: 6 })
    expect(plusJours(noel, 3)).toEqual({ y: 2027, m: 1, d: 1 })
  })
})

describe('soleil', () => {
  const j = journee(noel)
  it('se lève vers 7 h 35 et se couche vers 16 h 19 le 29 décembre', () => {
    expect(Math.abs(j.lever - 455)).toBeLessThanOrEqual(1)
    expect(Math.abs(j.coucher - 979)).toBeLessThanOrEqual(1)
    expect(j.midi.alt).toBeGreaterThan(20.8)
    expect(j.midi.alt).toBeLessThan(21.8)
  })
  it('passe bas sur l\'horizon dans l\'axe du boulevard Saint-Laurent au solstice de juin', () => {
    const e = journee({ y: 2027, m: 6, d: 21 })
    const p = e.trace.find((q) => q.min > 720 && q.az >= NORD_MTL)!
    expect(p.alt).toBeGreaterThan(0)
    expect(p.alt).toBeLessThan(5)
    expect(p.min).toBeLessThan(e.coucher)
  })
  it('place et relit un point du cadran', () => {
    expect(versCadran(0, 0, 100)[1]).toBeCloseTo(-100)
    expect(versCadran(90, 45, 100)[0]).toBeCloseTo(50)
    const p = depuisCadran(...versCadran(292, 9, 104), 104)
    expect(p.az).toBeCloseTo(292)
    expect(p.alt).toBeCloseTo(9)
    expect(depuisCadran(500, 0, 104).alt).toBe(0)
  })
  it('retrouve l\'heure en glissant le soleil sur sa course', () => {
    const p = j.trace.find((q) => q.min === 840)!
    expect(minuteProche(j.trace, ...versCadran(p.az, p.alt, 104), 104)).toBe(840)
  })
  it('nomme les directions', () => {
    expect(direction(217)).toBe('sud-ouest')
    expect(direction(359)).toBe('nord')
  })
  it('peint le ruban de la nuit au jour et retour, le lever et le coucher dans l\'orangé', () => {
    for (const d of [noel, { y: 2027, m: 6, d: 21 }, { y: 2027, m: 3, d: 20 }]) {
      const jour = journee(d)
      const c = ciel(jour)
      expect(c.map((x) => x.nom)).toEqual(['nuit', 'aube', 'jour', 'jour', 'crepuscule', 'nuit'])
      expect(c.every((x, i) => x.pc > 0 && x.pc < 100 && (i === 0 || x.pc >= c[i - 1].pc))).toBe(true)
      expect(Math.abs(c[1].pc - jour.lever / 14.4)).toBeLessThan(1)
      expect(Math.abs(c[4].pc - jour.coucher / 14.4)).toBeLessThan(1)
    }
  })
  it('projette l\'ombre à l\'opposé du soleil', () => {
    const o = ombre(16, 14, 0, 180, 45, 200)
    expect(Math.min(...o.map((p) => p[1]))).toBeCloseTo(-8 - 14)
    expect(Math.max(...o.map((p) => p[1]))).toBeCloseTo(8)
    expect(carre(10, 90).every(([x, y]) => Math.abs(Math.abs(x) - 5) < 1e-9 && Math.abs(Math.abs(y) - 5) < 1e-9)).toBe(true)
  })
})

describe('mise en forme', () => {
  it('utilise des espaces insécables et la virgule', () => {
    expect(pourcent(0.75)).toBe(`75${N}%`)
    expect(nombre(1044)).toBe(`1${N}044`)
    expect(distance(200)).toBe(`200${N}m`)
    expect(distance(1500)).toBe(`1,5${N}km`)
  })
  it('choisit une échelle ronde qui tient', () => {
    for (const mpp of [0.03, 0.4, 1.7, 23, 60]) {
      const e = echelle(mpp, 110)
      expect(e.pixels).toBeLessThanOrEqual(110.001)
      expect(e.pixels).toBeGreaterThan(40)
    }
    expect(echelle(1, 110).longueur).toBe(100)
  })
  it('garantit une encre lisible sur les couleurs de ligne', () => {
    expect(encre('#FFD900', '#000000')).toBe('#000000')
    expect(encre('#009EE0', '#FFFFFF')).toBe('#171C24')
    expect(encre('#781B7D', '#FFFFFF')).toBe('#FFFFFF')
  })
  it('ignore accents et traits d\'union dans la recherche', () => {
    expect(plier('Côte-des-Neiges')).toBe('cote des neiges')
    expect(plier('L’Île-Bizard')).toBe('l ile bizard')
    expect(plier('Rosemont–La Petite-Patrie')).toBe('rosemont la petite patrie')
    expect(plier('Avenue J.-J.-Joubert (Sacré-Cœur)')).toBe('avenue j j joubert sacre coeur')
  })
  it('écrit les heures d\'une fiche comme ailleurs et retire la ligne qui répète le titre', () => {
    const l = (label: string, value: string) => ({ label, value })
    expect(lignesUtiles({ title: 'Bus 24', lines: [l('Ligne', '24 Sherbrooke'), l('Prochain arrêt', 'Sherbrooke / Papineau, 17:39'), l('Vers Côte-Vertu', '08:05, 08:11')] }).map((x) => x.value))
      .toEqual(['24 Sherbrooke', `Sherbrooke / Papineau,${N}17${N}h${N}39`, `8${N}h${N}05,${N}8${N}h${N}11`])
    expect(lignesUtiles({ title: 'Résidentiel', lines: [l('Type', 'Résidentiel'), l('Hauteur', '16 m')] })).toEqual([l('Hauteur', '16 m')])
    expect(lignesUtiles({ title: 'Pavillon Lafontaine', lines: [l('Type', 'Institutionnel')] })).toHaveLength(1)
  })
})

describe('lien partageable', () => {
  const base = useApp.getState()
  it('reste court en direct et avec l\'ambiance d\'origine', () => {
    expect(parametres(base, PRESET_SUN)).toBe('&lumiere=jour&transport=metro,rem,train')
  })
  it('garde le soleil déplacé, l\'heure choisie et la vitesse', () => {
    const s = {
      ...base,
      view: { ...base.view, sunAzimuth: 120 },
      clock: { live: false, playing: true, speed: 60, now: versMs({ y: 2027, m: 1, d: 4 }, 485) },
      transit: { ...base.transit, modes: { metro: false, bus: false, rem: false, train: false } },
    }
    expect(parametres(s, PRESET_SUN)).toBe('&lumiere=jour&soleil=120,48&t=2027-01-04T08:05&vitesse=60&transport=')
  })
  it('démarre quel que soit l\'endroit où le lien a été coupé', () => {
    const lien = '#45.50190,-73.56740,1500,0,45&lumiere=soir&soleil=205,9&t=2027-01-04T08:05&vitesse=60&transport=metro,bus'
    const e = { rig: { set: () => undefined } } as unknown as Engine
    const avant = Date.UTC(2026, 11, 29, 17)
    for (let i = 0; i <= lien.length; i++) {
      useApp.setState({ clock: { live: true, playing: true, speed: 1, now: avant } })
      applyHash(e, lien.slice(0, i))
      const { clock } = useApp.getState()
      // Date complète : le bon jour. Date coupée : l'heure n'est pas touchée
      if (clock.now !== avant) expect(cleDe(clock.now), lien.slice(0, i)).toBe('2027-01-04')
      expect(clock.live, lien.slice(0, i)).toBe(clock.now === avant)
      expect(Number.isFinite(clock.speed), lien.slice(0, i)).toBe(true)
    }
    expect(useApp.getState().clock).toEqual({ live: false, playing: true, speed: 60, now: versMs({ y: 2027, m: 1, d: 4 }, 485) })
    useApp.setState(base)
  })
})

describe('recherche', () => {
  const e = (name: string, kind: 'rue' | 'parc' | 'station' | 'quartier', detail = '') => ({ name, kind, x: 0, y: 0, distance: 900, detail })
  const index = normaliser([e('Rue Rachel Est', 'rue'), e('Rachel-Julien', 'rue'), e('Parc La Fontaine', 'parc'), e('Laurier', 'station', 'métro · Le Plateau-Mont-Royal'), e('Avenue Laurier Est', 'rue'), e('Laurier', 'station', 'métro · Le Plateau-Mont-Royal')])
  it('retire les doublons et met les stations avant les rues', () => {
    expect(index).toHaveLength(5)
    expect(chercher(index, 'laurier').map((l) => l.genre)).toEqual(['station', 'rue'])
  })
  it('trouve sans accents ni ordre strict', () => {
    expect(chercher(index, 'fontaine parc')[0].texte).toBe('Parc La Fontaine')
    expect(chercher(index, 'RACHEL')[0].texte).toBe('Rachel-Julien')
    expect(chercher(index, '  ')).toEqual([])
  })
  const reel = normaliser([
    e('Rue Saint-Denis', 'rue'), e('Rue Sainte-Catherine Est', 'rue'), e('Rue Stéphanie', 'rue'), e('Boulevard Saint-Laurent', 'rue'), e('Saint-Laurent', 'station', 'Métro · Ville-Marie'),
    e('Notre-Dame-de-Grâce', 'quartier'), e('Parc Rembrandt', 'parc', 'Côte-Saint-Luc'), e('McGill', 'station', 'Métro · Ville-Marie'), e('Dorval', 'station', 'Train · Dorval'),
    ...['Panama', 'McGill', 'Canora', 'Brossard', 'Kirkland', 'Montpellier', 'Du Ruisseau', 'Bois-Franc', 'Des Sources'].map((n) => e(n, 'station', 'REM · Ici')),
  ])
  const noms = (q: string) => chercher(reel, q).map((l) => l.texte)
  it('comprend les abréviations courantes sans perdre les mots qui commencent pareil', () => {
    expect(noms('st-denis')).toEqual(['Rue Saint-Denis'])
    expect(noms('Ste. Catherine')).toEqual(['Rue Sainte-Catherine Est'])
    expect(noms('boul st-laurent')).toEqual(['Boulevard Saint-Laurent'])
    expect(noms('ndg')).toEqual(['Notre-Dame-de-Grâce'])
    expect(noms('st')).toContain('Rue Stéphanie')
  })
  it('donne toutes les stations d\'un réseau, par ordre alphabétique, avant les noms qui lui ressemblent', () => {
    expect(noms('REM')).toEqual(['Bois-Franc', 'Brossard', 'Canora', 'Des Sources', 'Du Ruisseau', 'Kirkland', 'McGill', 'Montpellier', 'Panama'])
    expect(noms('métro')).toEqual(['McGill', 'Saint-Laurent'])
    expect(noms('remb')).toEqual(['Parc Rembrandt'])
  })
  it('précise un nom par son réseau ou son secteur', () => {
    expect(chercher(reel, 'mcgill rem').map((l) => l.detail)).toEqual(['REM, Ici'])
    expect(noms('gare dorval')).toEqual(['Dorval'])
    expect(noms('panama ici')).toEqual(['Panama'])
    // Un nom répond : le secteur « Saint-Laurent » ne s'y mêle pas
    expect(chercher(normaliser([e('Rue Saint-Denis', 'rue'), e('Place Denis', 'rue', 'Saint-Laurent')]), 'st-denis')).toHaveLength(1)
    expect(noms('metro st-laurent')).toEqual(['Saint-Laurent'])
  })
})

describe('pastilles de ligne', () => {
  const l = (short: string, long: string) => ({ short, long, color: '#73A400', textColor: '#FFFFFF' })
  it('affiche les numéros publics des trains et les branches du REM', () => {
    expect(pastilles([l('VH', '11 - Vaudreuil/Hudson'), l('SJ', '12 - Saint-Jérôme')]).map((x) => [x.short, x.long])).toEqual([['11', 'Vaudreuil/Hudson'], ['12', 'Saint-Jérôme']])
    expect(pastilles([l('A4-A1', 'A4 - Deux-Montagnes / A1 - Brossard'), l('A1', 'Bois-Franc / A1 - Brossard'), l('A3-A1', "A3 - Anse-à-l'Orme / A1 - Brossard")]).map((x) => x.short)).toEqual(['A1', 'A3', 'A4'])
    expect(pastilles([l('1', 'Ligne 1 - Verte')]).map((x) => x.short)).toEqual(['1'])
  })
})

describe('panneau masqué', () => {
  const ids = ['vue', 'transport']
  const ui = () => useApp.getState().ui
  afterEach(() => vi.unstubAllGlobals())
  /** Navigateur minimal : une mémoire locale, et un écran large ou étroit. */
  const navigateur = (memoire: Record<string, unknown> | null, etroit = false) => {
    // L'état d'une page neuve, posé avant la mémoire : les abonnés des essais précédents ne l'écrasent pas
    vi.unstubAllGlobals()
    useApp.setState({ ui: { panel: 'vue', dernier: 'vue', theme: 'auto' } })
    const m = new Map<string, string>(memoire ? [['jumeau.memoire', JSON.stringify({ ui: memoire })]] : [])
    vi.stubGlobal('localStorage', { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => m.set(k, v) })
    vi.stubGlobal('matchMedia', () => ({ matches: etroit }))
    vi.stubGlobal('document', { activeElement: null })
    return () => JSON.parse(m.get('jumeau.memoire')!).ui
  }
  it('rend le dernier panneau ouvert, y compris après un rechargement', () => {
    const lu = navigateur(null)
    restaurer(ids)
    ouvrirPanneau('transport')
    basculerPanneau()
    expect(ui()).toMatchObject({ panel: null, dernier: 'transport' })
    const garde = lu()
    navigateur(garde)
    restaurer(ids)
    expect(ui()).toMatchObject({ panel: null, dernier: 'transport' })
    basculerPanneau()
    expect(ui().panel).toBe('transport')
  })
  it('lit une mémoire d\'avant ce réglage et oublie un panneau disparu', () => {
    navigateur({ panel: 'transport', theme: 'sombre' })
    restaurer(ids)
    expect(ui()).toEqual({ panel: 'transport', dernier: 'transport', theme: 'sombre' })
    navigateur({ panel: 'ancien', dernier: 'ancien' })
    restaurer(ids)
    expect(ui()).toMatchObject({ panel: null, dernier: 'vue' })
  })
  it('laisse la carte dégagée à l\'arrivée sur téléphone', () => {
    navigateur({ panel: 'transport' }, true)
    restaurer(ids)
    expect(ui()).toMatchObject({ panel: null, dernier: 'transport' })
  })
})
