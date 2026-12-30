import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { gunzipSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import { decode } from '../src/engine/tiles/codec'
import classes from '../shared/classes.json'

const DIR = 'public/data/structures'
const load = (lod: number, f: string) => {
  const b = gunzipSync(readFileSync(`${DIR}/${lod}/${f}`))
  return decode(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer)
}

describe.skipIf(!existsSync(`${DIR}/manifest.json`))('tuiles structures', () => {
  const levels = JSON.parse(readFileSync(`${DIR}/manifest.json`, 'utf8')).levels as { lod: number; tiles: Record<string, number[]> }[]

  it('le manifeste correspond aux fichiers et tient dans le budget', () => {
    let bytes = 0
    for (const { lod, tiles } of levels) {
      expect(readdirSync(`${DIR}/${lod}`).length).toBe(Object.keys(tiles).length)
      for (const v of Object.values(tiles)) bytes += v[0]
    }
    expect(levels.map((l) => l.lod)).toEqual([0, 1, 2])
    expect(bytes).toBeLessThan(25e6)
  })

  it('chaque tuile est bien formée : indices valides, classes connues, altitudes plausibles', () => {
    const known = new Set(Object.values(classes.ground as Record<string, number>))
    for (const { lod } of levels)
      for (const f of readdirSync(`${DIR}/${lod}`).slice(0, 25)) {
        const { position, aClass, index } = load(lod, f).arrays as Record<string, Uint8Array>
        const n = aClass.length
        expect(position.length).toBe(3 * n)
        expect(index.length % 3).toBe(0)
        let top = 0, lo = Infinity, hi = -Infinity
        for (const i of index) top = Math.max(top, i)
        for (let i = 0; i < n; i++) (lo = Math.min(lo, position[3 * i + 1] / 64)), (hi = Math.max(hi, position[3 * i + 1] / 64))
        expect(top).toBe(n - 1)
        expect(new Set(aClass).isSubsetOf(known)).toBe(true)
        expect(lo).toBeGreaterThan(-15)
        expect(hi).toBeLessThan(260)
      }
  })
})
