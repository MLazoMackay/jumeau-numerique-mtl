// Lit un DWG de la maquette de la Ville (maillages polyfaces par surface CityGML) et écrit un binaire simple pour maquette.py.
//   node pipeline/maquette_dwg.mjs <dossier contenant node_modules/@mlightcad/libredwg-web> <entrée.dwg> <sortie.bin>
// Sortie, en petit-boutiste : i32 nombre de maillages, puis par maillage i32 rang du calque (1 sol, 2 mur, 3 toit), i32 nv, i32 nf,
// et enfin tous les sommets (f64 x 3) puis toutes les faces (i32 x 4, base 1, 0 = triangle), dans l'ordre des maillages.
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
const [npm, input, output] = process.argv.slice(2)
const { LibreDwg, Dwg_File_Type } = await import(pathToFileURL(path.resolve(npm, 'node_modules/@mlightcad/libredwg-web/dist/libredwg-web.js')).href)
const lib = await LibreDwg.create()
const buf = fs.readFileSync(input)
const dwg = lib.dwg_read_data(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength), Dwg_File_Type.DWG)
if (!dwg) throw new Error(`DWG illisible : ${input}`)
const PFACE = 29
const n = lib.dwg_get_num_objects(dwg)
const heads = [], verts = [], faces = []
let echecs = 0
// La bibliothèque ne résout pas le nom du calque, mais son rang suit l'ordre de la table : 1 GroundSurface, 2 WallSurface, 3 RoofSurface.
const kind = (e) => lib.dwg_object_entity_get_layer_object_ref(e)?.r11_idx ?? 0
for (let i = 0; i < n; i++) {
  const o = lib.dwg_get_object(dwg, i)
  const t = lib.dwg_object_get_fixedtype(o)
  if (t !== PFACE) continue
  const m = lib.dwg_entity_polyline_pface_get_mesh(o)
  if (!m.success) { echecs++; continue }
  heads.push(kind(lib.dwg_object_to_entity(o)), m.points.length / 3, m.faces.length / 4)
  verts.push(Buffer.from(m.points.slice().buffer))
  faces.push(Buffer.from(m.faces.map(Math.abs).buffer)) // un indice négatif ne marque qu'une arête invisible
}
fs.writeFileSync(output, Buffer.concat([Buffer.from(Int32Array.from([heads.length / 3, ...heads]).buffer), ...verts, ...faces]))
const sum = (a) => a.reduce((x, b) => x + b.length, 0)
console.log(JSON.stringify({ fichier: path.basename(input), maillages: heads.length / 3, echecs, sommets: sum(verts) / 24, faces: sum(faces) / 16}))
process.exit(0)
