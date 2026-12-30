import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { KINDS } from '../src/engine/layers/buildings/kinds'
import { hitsBox, ownerOf, raycast } from '../src/engine/layers/buildings/raycast'

// Deux carrés horizontaux tournés vers le haut (antihoraires vus de dessus), à y = 10 et y = 20
const quad = (x: number, y: number) => [x, y, 10, x + 10, y, 10, x + 10, y, 0, x, y, 0]
const position = new Int16Array([...quad(0, 10), ...quad(0, 20), ...quad(50, 10)])
const index = new Uint32Array([0, 1, 2, 0, 2, 3, 4, 5, 6, 4, 6, 7, 8, 9, 10, 8, 10, 11])
const bEnd = new Uint32Array([6, 6, 12, 18])
const down = { ox: 5, oy: 100, oz: 4, dx: 0, dy: -1, dz: 0 }

describe('sélection des bâtiments', () => {
  it('garde le triangle le plus proche et retrouve son bâtiment, même après un bâtiment vide', () => {
    const h = raycast(down, position, index)!
    expect(h.t).toBeCloseTo(80)
    expect(ownerOf(bEnd, h.at)).toBe(2)
    expect(ownerOf(bEnd, 0)).toBe(0)
    expect(ownerOf(bEnd, 17)).toBe(3)
  })
  it('ignore les faces vues de dos, les objets plus loin que max et le vide', () => {
    expect(raycast({ ...down, oy: 0, dy: 1 }, position, index)).toBeNull()
    expect(raycast(down, position, index, 50)).toBeNull()
    expect(raycast({ ...down, ox: 30 }, position, index)).toBeNull()
  })
  it('écarte les tuiles hors du rayon', () => {
    expect(hitsBox(down, [0, 0, 0, 10, 20, 10])).toBe(true)
    expect(hitsBox(down, [0, 0, 0, 10, 20, 10], 50)).toBe(false)
    expect(hitsBox(down, [20, 0, 0, 30, 20, 10])).toBe(false)
  })
  it('utilise la même liste de types que le pipeline', () => {
    const py = readFileSync('pipeline/buildings/attrs.py', 'utf8')
    const list = py.slice(py.indexOf('KINDS = ['), py.indexOf(']', py.indexOf('KINDS = [')))
    expect([...list.matchAll(/"([^"]+)"/g)].map((m) => m[1])).toEqual(KINDS)
  })
})
