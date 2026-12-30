import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { gunzipSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import { lonLatToLocal } from '../src/engine/geo'
import { wrapText } from '../src/engine/layers/labels/font'
import { Limites, type LimitesFile } from '../src/engine/layers/labels/limites'
import { flipped, ScreenGrid, unsquash, Walker } from '../src/engine/layers/labels/place'
import { decode } from '../src/engine/tiles/codec'

const DATA = 'public/data/labels'
const json = <T>(f: string) => JSON.parse(readFileSync(`${DATA}/${f}`, 'utf8')) as T

describe('sens de lecture des noms de rue', () => {
  it('se lit toujours de gauche à droite', () => {
    expect(flipped(1, 0)).toBe(false)
    expect(flipped(-1, 0)).toBe(true)
  })
  it('se lit de bas en haut à la verticale', () => {
    expect(flipped(0.01, 1)).toBe(false)
    expect(flipped(0.01, -1)).toBe(true)
  })
  it('garde le sens courant près de la verticale, sans osciller', () => {
    for (const r of [-0.1, -0.02, 0.02, 0.1]) {
      expect(flipped(r, 1, 0)).toBe(false)
      expect(flipped(r, 1, 1)).toBe(true)
    }
    expect(flipped(-0.3, 1, 0)).toBe(true)
  })
})

describe('marche le long du tracé', () => {
  // Second tracé du tampon : coude à angle droit, 10 m puis 20 m
  const pts = new Float32Array([9, 9, 9, 0, 1, 0, 10, 2, 0, 10, 4, 20])
  const arc = new Float32Array([0, 0, 10, 30])
  const w = new Walker()
  it('avance, recule et tourne au coude', () => {
    w.open(pts, arc, 1, 4)
    const at = (s: number) => (w.to(s), [w.x, w.y, w.z])
    expect(at(5)).toEqual([5, 1.5, 0])
    expect(at(20)).toEqual([10, 3, 10])
    expect(at(5)).toEqual([5, 1.5, 0])
  })
  it('prolonge les bouts en ligne droite, sans extrapoler l\'altitude', () => {
    w.open(pts, arc, 1, 4)
    w.to(-5)
    expect([w.x, w.y, w.z]).toEqual([-5, 1, 0])
    w.to(40)
    expect([w.x, w.y, w.z]).toEqual([10, 4, 30])
  })
})

describe('grille d\'occupation', () => {
  it('refuse les chevauchements, accepte le voisin et le hors-écran', () => {
    const g = new ScreenGrid()
    g.reset(600, 300)
    g.fill(60, 60, 119, 77)
    expect(g.free(100, 70, 200, 90)).toBe(false)
    expect(g.free(126, 60, 200, 77)).toBe(true)
    expect(g.free(-500, -500, -10, -10)).toBe(true)
    g.reset(600, 300)
    expect(g.free(100, 70, 200, 90)).toBe(true)
  })
})

it('ne compense la perspective que partiellement', () => {
  expect(unsquash(0)).toBe(1)
  expect(unsquash(0.9)).toBeGreaterThan(1.5)
  expect(unsquash(1)).toBeLessThan(2.7)
})

describe('retour à la ligne', () => {
  it('laisse les noms courts et équilibre les longs', () => {
    expect(wrapText('Outremont', 14)).toEqual(['Outremont'])
    for (const t of ['Mercier–Hochelaga-Maisonneuve', 'Côte-des-Neiges–Notre-Dame-de-Grâce', 'Rivière-des-Prairies–Pointe-aux-Trembles', 'Cimetière Notre-Dame-des-Neiges']) {
      const l = wrapText(t, 16)
      expect(l.length).toBeGreaterThan(1)
      expect(l.join(' ').replace(/– /g, '–')).toBe(t)
    }
  })
})

describe('limites', () => {
  it('distingue le trou, la boîte et le polygone', () => {
    const f: LimitesFile = { noms: ['L', 'Grand'], agglo: [0, 1], anneaux: [[0, 0, 0, 10, 0, 10, 4, 4, 4, 4, 10, 0, 10], [1, 0, 0, 20, 0, 20, 20, 0, 20]] }
    const l = new Limites(f)
    expect(l.at(2, 8)).toBe('L')
    expect(l.at(8, 8)).toBe('Grand')
    expect(l.at(30, 8)).toBe('')
  })
})

describe.skipIf(!existsSync(`${DATA}/limites.json`))('données produites', () => {
  it('nomme l\'arrondissement ou la ville sous un point connu', () => {
    const l = new Limites(json<LimitesFile>('limites.json'))
    const at = (lat: number, lon: number) => {
      const [x, y] = lonLatToLocal(lon, lat)
      return l.at(x, y)
    }
    expect(at(45.5089, -73.5542)).toBe('Ville-Marie') // hôtel de ville
    expect(at(45.5246, -73.5817)).toBe('Le Plateau-Mont-Royal')
    expect(at(45.4839, -73.5966)).toBe('Westmount')
    expect(at(45.5563, -73.7237)).toBe('Laval')
    expect(at(45.4583, -73.4660)).toBe('Brossard')
  })
  it('chaque tuile se décode et reste cohérente avec son emprise', () => {
    const size = { 1: 1000, 2: 2000, 3: 4000 } as Record<number, number>
    let anchors = 0
    for (const lod of [1, 2, 3]) {
      const files = readdirSync(`${DATA}/${lod}`)
      for (const f of files.filter((_, i) => i % 7 === 0)) {
        const buf = gunzipSync(readFileSync(`${DATA}/${lod}/${f}`))
        const d = decode(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer)
        const meta = d.meta as unknown as { noms: string[]; q: number }
        const n = d.arrays.n as Uint8Array
        const pos = d.arrays.pos as Int16Array
        const nom = d.arrays.nom as Uint16Array
        let o = 0
        for (let i = 0; i < n.length; i++) {
          expect(n[i]).toBeGreaterThan(1)
          expect(meta.noms[nom[i]]).toBeTruthy()
          // Le milieu de l'ancre décide de la tuile : au moins un point tombe dedans, à un îlot près
          let near = Infinity
          for (let k = 0; k < n[i]; k++) near = Math.min(near, Math.max(Math.abs(pos[(o + k) * 3]), Math.abs(pos[(o + k) * 3 + 1])) * meta.q)
          expect(near).toBeLessThan(size[lod] * 1.5)
          o += n[i]
          anchors++
        }
        expect(o * 3).toBe(pos.length)
      }
    }
    expect(anchors).toBeGreaterThan(5000)
  })
  it('l\'index de recherche contient les incontournables, sans doublon', () => {
    const r = json<{ k: string[]; z: string[]; l: [string, number, number, number, number, number, string?][] }>('recherche.json')
    const names = new Set(r.l.map((e) => `${r.k[e[1]]}|${e[0]}`))
    for (const n of ['rue|Rue Sainte-Catherine Ouest', 'rue|Boulevard Saint-Laurent', 'rue|Avenue du Mont-Royal Est', 'arrondissement|Ville-Marie', 'ville|Longueuil', 'station|Berri-UQAM', 'parc|Parc La Fontaine']) expect(names, n).toContain(n)
    const ids = r.l.map((e) => `${e[1]}|${e[0]}|${e[5]}|${e[6] ?? ''}`)
    expect(ids.length - new Set(ids).size).toBe(0)
    for (const e of r.l) expect(e.slice(2, 5).every(Number.isFinite)).toBe(true)
  })
})
