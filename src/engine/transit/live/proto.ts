/**
 * Lecture du flux GTFS temps réel (protobuf), sans dépendance : seulement les champs utiles ici.
 * Référence : gtfs-realtime.proto 2.0. Un champ inconnu est sauté ; un fichier coupé rend les entités lues en entier avant la coupure.
 */

/** Trajet tel que la STM le désigne. */
export interface Trip {
  id: string
  /** numéro de ligne, '' si absent */
  line: string
  /** départ du premier arrêt, s depuis le début du jour de service (au-delà de 24 h permis) ; -1 si absent */
  start: number
  /** jour de service, numéro depuis 1970 ; -1 si absent */
  day: number
  /** 0 ou 1, -1 si absent */
  dir: number
  relation: number
}
/** TripDescriptor.ScheduleRelationship */
export const CANCELED = 3
export const DELETED = 7

export interface Vehicle {
  /** identifiant du véhicule, à défaut celui de l'entité */
  id: string
  trip: Trip
  lat: number
  lon: number
  /** degrés depuis le nord, sens horaire ; NaN si absent */
  bearing: number
  /** m/s selon la norme ; NaN si absent */
  speed: number
  /** heure de la mesure, s epoch ; 0 si absente */
  time: number
  /** rang publié de l'arrêt visé, -1 si absent */
  stop: number
  /** 0 arrive, 1 à l'arrêt, 2 en route */
  status: number
  /** OccupancyStatus, -1 si absent */
  occupancy: number
}
export interface Vehicles {
  /** heure du flux, s epoch ; 0 si absente */
  time: number
  list: Vehicle[]
  /** vrai si le fichier s'arrête au milieu d'une entité */
  cut: boolean
}

/** Heures prévues, en colonnes : les arrêts du trajet `i` vont de from[i] à from[i + 1]. */
export interface TripUpdates {
  time: number
  trips: Trip[]
  from: Uint32Array
  /** rang publié de l'arrêt, 65535 si absent */
  stop: Uint16Array
  /** heure prévue de passage, s epoch ; 0 si absente */
  at: Float64Array
  /** retard, s ; NO_DELAY si absent */
  delay: Int32Array
  cut: boolean
}
export const NO_DELAY = -0x80000000

class Cut extends Error {}
const text = new TextDecoder()

/** Curseur sur un message. `end` borne tout : rien ne se lit au-delà. */
class Reader {
  private view: DataView
  /** numéro du champ courant */
  field = 0
  private wire = 0
  private lo = 0
  private hi = 0
  constructor(private b: Uint8Array, private p = 0, private end = b.length) {
    this.view = new DataView(b.buffer, b.byteOffset, b.byteLength)
  }

  /** Passe au champ suivant ; faux à la fin du message. */
  next(): boolean {
    if (this.p >= this.end) return false
    this.varint()
    this.field = this.lo >>> 3
    this.wire = this.lo & 7
    return true
  }
  private varint() {
    let lo = 0
    let hi = 0
    for (let n = 0; n < 70; n += 7) {
      if (this.p >= this.end) throw new Cut()
      const c = this.b[this.p++]
      const v = c & 127
      if (n < 28) lo |= v << n
      else if (n === 28) {
        lo |= v << 28
        hi = v >> 4
      } else if (n < 63) hi |= v << (n - 32)
      if (c < 128) {
        this.lo = lo >>> 0
        this.hi = hi
        return
      }
    }
    throw new Cut()
  }
  /** Longueur d'un champ délimité, vérifiée. */
  private span(): number {
    this.varint()
    if (this.hi || this.lo > this.end - this.p) throw new Cut()
    return this.lo
  }

  /** Entier non signé ou signé, jusqu'à 2^53. Un champ d'un autre type est sauté et rend `or`. */
  int(or = 0): number {
    if (this.wire !== 0) return this.skip(), or
    this.varint()
    return this.hi * 4294967296 + this.lo
  }
  int32(or = 0): number {
    if (this.wire !== 0) return this.skip(), or
    this.varint()
    return this.lo | 0
  }
  float(or = NaN): number {
    if (this.wire !== 5) return this.skip(), or
    if (this.p + 4 > this.end) throw new Cut()
    this.p += 4
    return this.view.getFloat32(this.p - 4, true)
  }
  string(): string {
    if (this.wire !== 2) return this.skip(), ''
    const n = this.span()
    this.p += n
    // Identifiants courts en ASCII : bien plus rapide que TextDecoder
    let s = ''
    if (n <= 24) {
      for (let i = this.p - n; i < this.p; i++) {
        if (this.b[i] > 127) return text.decode(this.b.subarray(this.p - n, this.p))
        s += String.fromCharCode(this.b[i])
      }
      return s
    }
    return text.decode(this.b.subarray(this.p - n, this.p))
  }
  /** Message imbriqué, ou null si le champ n'en est pas un. */
  message(): Reader | null {
    if (this.wire !== 2) return this.skip(), null
    const n = this.span()
    this.p += n
    return new Reader(this.b, this.p - n, this.p)
  }
  skip(): void {
    if (this.wire === 0) this.varint()
    else if (this.wire === 1) this.p += 8
    else if (this.wire === 2) {
      const n = this.span()
      this.p += n
    } else if (this.wire === 5) this.p += 4
    else throw new Cut() // groupes abandonnés ou octets illisibles : la suite n'a plus de sens
    if (this.p > this.end) throw new Cut()
  }
}

/** '14:05:00' ou '25:10:00' -> secondes ; -1 si illisible. */
export function seconds(s: string): number {
  const m = /^(\d{1,3}):(\d\d)(?::(\d\d))?$/.exec(s.trim())
  return m ? +m[1] * 3600 + +m[2] * 60 + +(m[3] ?? 0) : -1
}
/** '20270113' -> numéro du jour depuis 1970 ; -1 si illisible. */
export function dayOf(s: string): number {
  const m = /^(\d{4})-?(\d\d)-?(\d\d)$/.exec(s.trim())
  return m ? Math.round(Date.UTC(+m[1], +m[2] - 1, +m[3]) / 86_400_000) : -1
}

const noTrip = (): Trip => ({ id: '', line: '', start: -1, day: -1, dir: -1, relation: 0 })
function readTrip(r: Reader): Trip {
  const t = noTrip()
  while (r.next()) {
    if (r.field === 1) t.id = r.string()
    else if (r.field === 2) t.start = seconds(r.string())
    else if (r.field === 3) t.day = dayOf(r.string())
    else if (r.field === 4) t.relation = r.int()
    else if (r.field === 5) t.line = r.string()
    else if (r.field === 6) t.dir = r.int()
    else r.skip()
  }
  return t
}

function readVehicle(r: Reader, entity: string): Vehicle {
  const v: Vehicle = { id: entity, trip: noTrip(), lat: NaN, lon: NaN, bearing: NaN, speed: NaN, time: 0, stop: -1, status: 2, occupancy: -1 }
  let m: Reader | null
  while (r.next()) {
    if (r.field === 1) {
      if ((m = r.message())) v.trip = readTrip(m)
    } else if (r.field === 2) {
      if ((m = r.message()))
        while (m.next()) {
          if (m.field === 1) v.lat = m.float()
          else if (m.field === 2) v.lon = m.float()
          else if (m.field === 3) v.bearing = m.float()
          else if (m.field === 5) v.speed = m.float()
          else m.skip()
        }
    } else if (r.field === 3) v.stop = r.int()
    else if (r.field === 4) v.status = r.int()
    else if (r.field === 5) v.time = r.int()
    else if (r.field === 8) {
      if ((m = r.message())) while (m.next()) if (m.field === 1) v.id = m.string() || entity; else m.skip()
    } else if (r.field === 9) v.occupancy = r.int()
    else r.skip()
  }
  return v
}

/** Parcourt les entités : `read` reçoit chaque champ d'entité que `want` retient. Renvoie l'heure du flux et si le fichier est coupé. */
function feed(bytes: Uint8Array, want: number, read: (m: Reader, id: string) => void): { time: number; cut: boolean } {
  let time = 0
  const r = new Reader(bytes)
  try {
    while (r.next()) {
      const m = r.field === 1 || r.field === 2 ? r.message() : r.skip()
      if (!m) continue
      if (r.field === 1) {
        while (m.next()) if (m.field === 3) time = m.int(); else m.skip()
        continue
      }
      let id = ''
      let gone = false
      let body: Reader | null = null
      // Une entité abîmée n'empêche pas de lire les suivantes : sa longueur est connue
      try {
        while (m.next()) {
          if (m.field === 1) id = m.string()
          else if (m.field === 2) gone = m.int() === 1
          else if (m.field === want) body = m.message()
          else m.skip()
        }
        if (body && !gone) read(body, id)
      } catch (e) {
        if (!(e instanceof Cut)) throw e
      }
    }
  } catch (e) {
    if (!(e instanceof Cut)) throw e
    return { time, cut: true }
  }
  return { time, cut: false }
}

/** Positions des véhicules. Ceux dont la position est absente ou illisible sont écartés. */
export function readVehicles(bytes: Uint8Array): Vehicles {
  const list: Vehicle[] = []
  const h = feed(bytes, 4, (m, id) => {
    const v = readVehicle(m, id)
    if (Math.abs(v.lat) <= 90 && Math.abs(v.lon) <= 180 && (v.lat || v.lon)) list.push(v)
  })
  return { ...h, list }
}

/** Heures prévues aux arrêts et annulations. L'arrivée prime sur le départ. */
export function readTripUpdates(bytes: Uint8Array): TripUpdates {
  const trips: Trip[] = []
  const from = [0]
  const stop: number[] = []
  const at: number[] = []
  const delay: number[] = []
  const h = feed(bytes, 3, (r) => {
    let trip = noTrip()
    const n = stop.length
    try {
      let m: Reader | null
      while (r.next()) {
        if (r.field === 1) {
          if ((m = r.message())) trip = readTrip(m)
        } else if (r.field === 2) {
          if (!(m = r.message())) continue
          let q = 65535
          let t = 0
          let d = NO_DELAY
          let e: Reader | null
          while (m.next()) {
            if (m.field === 1) q = Math.min(65535, m.int())
            else if (m.field === 2 || m.field === 3) {
              const first = m.field === 2
              if (!(e = m.message())) continue
              while (e.next()) {
                if (e.field === 1) {
                  const v = e.int32()
                  if (first || d === NO_DELAY) d = v
                } else if (e.field === 2) {
                  const v = e.int()
                  if (first || !t) t = v
                } else e.skip()
              }
            } else m.skip()
          }
          stop.push(q)
          at.push(t)
          delay.push(d)
        } else r.skip()
      }
    } catch (e) {
      stop.length = at.length = delay.length = n
      throw e
    }
    trips.push(trip)
    from.push(stop.length)
  })
  return { ...h, trips, from: Uint32Array.from(from), stop: Uint16Array.from(stop), at: Float64Array.from(at), delay: Int32Array.from(delay) }
}
