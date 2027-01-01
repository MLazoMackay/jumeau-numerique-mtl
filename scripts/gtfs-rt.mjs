// Écriture minimale de messages GTFS temps réel (protobuf), pour le simulateur et les tests. Jamais utilisée par le site.
const varint = (n) => {
  let v = BigInt.asUintN(64, BigInt(Math.trunc(n)))
  const out = []
  do {
    const c = Number(v & 127n)
    v >>= 7n
    out.push(v ? c | 128 : c)
  } while (v)
  return out
}
/** Champ entier. */
export const int = (f, n) => (n === undefined ? [] : [...varint(f * 8), ...varint(n)])
/** Champ à virgule flottante sur 4 octets. */
export const float = (f, x) => (x === undefined ? [] : [...varint(f * 8 + 5), ...new Uint8Array(new Float32Array([x]).buffer)])
/** Texte ou message imbriqué (tableau d'octets). */
export const bytes = (f, x) => {
  if (x === undefined) return []
  const b = typeof x === 'string' ? [...new TextEncoder().encode(x)] : x
  return [...varint(f * 8 + 2), ...varint(b.length), ...b]
}

export const trip = (t) => [...bytes(1, t.id), ...bytes(2, t.start), ...bytes(3, t.date), ...int(4, t.relation), ...bytes(5, t.line), ...int(6, t.dir)]
/** Entité portant une position. */
export const vehicle = (v) => bytes(2, [
  ...bytes(1, v.id),
  ...bytes(4, [
    ...bytes(1, v.trip && trip(v.trip)),
    ...bytes(2, [...float(1, v.lat), ...float(2, v.lon), ...float(3, v.bearing), ...float(5, v.speed)]),
    ...int(3, v.stop), ...int(4, v.status), ...int(5, v.time), ...bytes(8, bytes(1, v.id)), ...int(9, v.occupancy),
  ]),
])
/** Entité portant les heures prévues d'un trajet ; `stops` : { stop, time, delay }. */
export const tripUpdate = (u) => bytes(2, [
  ...bytes(1, u.trip.id),
  ...bytes(3, [...bytes(1, trip(u.trip)), ...(u.stops ?? []).flatMap((s) => bytes(2, [...int(1, s.stop), ...bytes(2, [...int(1, s.delay), ...int(2, s.time)])]))]),
])
export const message = (time, entities) => {
  const head = bytes(1, [...bytes(1, '2.0'), ...int(2, 0), ...int(3, time)])
  const out = new Uint8Array(head.length + entities.reduce((n, e) => n + e.length, 0))
  out.set(head)
  let o = head.length
  for (const e of entities) {
    out.set(e, o)
    o += e.length
  }
  return out
}
