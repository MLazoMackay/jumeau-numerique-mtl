import { existsSync, readFileSync } from 'node:fs'
import { gunzipSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import { GLOW, MATERIALS } from '../src/engine/layers/landmarks/palette'
import { GROUND } from '../src/engine/lighting/palette'
import { decode } from '../src/engine/tiles/codec'

const dir = 'public/data/landmarks'
const has = existsSync(`${dir}/landmarks.json`)

describe('palette des monuments', () => {
  it('ne renvoie qu\'à des classes de sol et des matériaux qui existent', () => {
    for (const v of Object.values(MATERIALS)) if (v.startsWith('sol:')) expect(GROUND).toHaveProperty(v.slice(4))
    for (const k of Object.keys(GLOW)) expect(MATERIALS).toHaveProperty(k)
  })
})
describe.skipIf(!has)('monuments livrés', () => {
  const j = has ? JSON.parse(readFileSync(`${dir}/landmarks.json`, 'utf8')) : { classes: [], landmarks: [], pas: 1 }
  it('donne une couleur à chaque classe, dans la limite de 32 du nuanceur', () => {
    expect(j.classes.length).toBeLessThanOrEqual(32)
    for (const c of j.classes) expect(MATERIALS).toHaveProperty(c)
  })
  it('garde les morceaux dans leurs tableaux, dans leur boîte, et alignés entre les deux niveaux', () => {
    for (const l of j.landmarks) {
      const n = [0, 1].map((lod) => {
        const b = gunzipSync(readFileSync(`${dir}/${l.id}-${lod}.bin`))
        const { meta, arrays } = decode<{ ymin: number; ymax: number; parts: { x: number; y: number; z: number; v0: number; nv: number; i0: number; ni: number }[] }>(
          b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer)
        const { position, aClass, index } = arrays
        let v = 0
        let i = 0
        for (const p of meta.parts) {
          expect([p.v0, p.i0], l.id).toEqual([v, i])
          v += p.nv
          i += p.ni
          let m = 0
          for (let k = p.i0; k < p.i0 + p.ni; k++) m = Math.max(m, index[k])
          expect(m, l.id).toBeLessThan(p.nv)
          if (lod) continue
          for (let k = p.v0; k < p.v0 + p.nv; k += 97) {
            const e = p.x + position[3 * k] * j.pas
            const h = p.z + position[3 * k + 1] * j.pas
            expect(e > l.boite[0] - 1 && e < l.boite[3] + 1 && h > l.boite[2] - 1 && h < l.boite[5] + 1, l.id).toBe(true)
          }
        }
        expect([aClass.length, index.length], l.id).toEqual([v, i])
        return meta.parts.length
      })
      expect(n[0], l.id).toBe(n[1])
    }
  })
})
