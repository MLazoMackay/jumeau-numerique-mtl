import { readFileSync } from 'node:fs'
import { gunzipSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import { localToLonLat, lonLatToLocal } from '../src/engine/geo'
import { montrealTime } from '../src/engine/hash'
import { sunPosition } from '../src/engine/lighting/sun'
import { decode } from '../src/engine/tiles/codec'

const fx = JSON.parse(readFileSync('tests/fixture.json', 'utf8'))

describe('format MTT1', () => {
  it('relit exactement les tableaux écrits par Python', () => {
    const b = gunzipSync(readFileSync('tests/fixture.bin'))
    const t = decode(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer)
    for (const [k, s] of Object.entries(fx.sums as Record<string, number>)) {
      expect([...t.arrays[k]].reduce((x, y) => x + y, 0)).toBeCloseTo(s, 3)
      expect(t.arrays[k].at(-1)).toBeCloseTo(fx.last[k], 5)
    }
  })
})
describe('coordonnées', () => {
  it('suit pyproj au millimètre près', () => {
    fx.lonlat.forEach(([lon, lat]: [number, number], i: number) => {
      const [x, y] = lonLatToLocal(lon, lat)
      expect(Math.hypot(x - fx.local[i][0], y - fx.local[i][1])).toBeLessThan(0.005)
      const [lo, la] = localToLonLat(x, y)
      expect(Math.abs(lo - lon) + Math.abs(la - lat)).toBeLessThan(1e-7)
    })
  })
})
describe('soleil et heure', () => {
  it('donne midi solaire bas en décembre et haut en juin à Montréal', () => {
    const dec = sunPosition(montrealTime('2026-12-29T11:56'))
    expect(dec.altitude).toBeGreaterThan(20.8)
    expect(dec.altitude).toBeLessThan(21.8)
    expect(Math.abs(dec.azimuth - 180)).toBeLessThan(2)
    expect(sunPosition(montrealTime('2026-06-21T12:56')).altitude).toBeGreaterThan(67.4)
  })
  it('se couche vers 16 h 19 le 29 décembre', () => {
    expect(Math.abs(sunPosition(montrealTime('2026-12-29T16:19')).altitude)).toBeLessThan(0.6)
  })
  it('convertit l\'heure de Montréal, été comme hiver', () => {
    expect(new Date(montrealTime('2027-01-04T08:00')).toISOString()).toBe('2027-01-04T13:00:00.000Z')
    expect(new Date(montrealTime('2027-07-04T08:00')).toISOString()).toBe('2027-07-04T12:00:00.000Z')
  })
})
