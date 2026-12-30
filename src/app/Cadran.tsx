import { type KeyboardEvent, type MouseEvent, type PointerEvent, useId, useMemo, useRef } from 'react'
import { useApp } from '../state/store'
import { sunPosition } from '../engine/lighting/sun'
import { degres } from './lib/format'
import { carre, depuisCadran, direction, journee, minuteProche, HORIZON, NORD_MTL, ombre, type Position, versCadran } from './lib/soleil'
import { cleDe, depuisCle, heure, local, versMs } from './lib/temps'

const C = 144
const R = 106
const BLOC = 17
const HAUT = 15

const chemin = (pts: (readonly [number, number])[], ferme = false) => pts.map(([x, y], i) => `${i ? 'L' : 'M'}${x.toFixed(1)} ${y.toFixed(1)}`).join('') + (ferme ? 'Z' : '')
const course = (t: Position[]) => t.filter((p) => p.alt >= 0).map((p) => versCadran(p.az, p.alt, R))
/** Arc du bord où écrire le nom de l'axe montréalais, centré sur 303°. */
const arc = (() => {
  const p = (az: number, r: number) => versCadran(az, 0, r).map((v) => v.toFixed(1)).join(' ')
  return `M${p(NORD_MTL - 34, R + 15)}A${R + 15} ${R + 15} 0 0 1 ${p(NORD_MTL + 34, R + 15)}`
})()

/**
 * Le cadran : la ville vue du dessus, l'horizon au bord, le zénith au centre.
 * En mode ambiance, on place le soleil librement. En mode « Soleil réel », on le glisse le long de sa course du jour : l'heure suit.
 */
export function Cadran() {
  const id = useId()
  const svg = useRef<SVGSVGElement>(null)
  const jour = useApp((s) => cleDe(s.clock.now))
  const minute = useApp((s) => Math.floor(s.clock.now / 60_000))
  const reel = useApp((s) => s.view.lightMode === 'reel')
  const lune = useApp((s) => s.view.lightMode === 'ambiance' && (s.view.lightPreset === 'soir' || s.view.lightPreset === 'nuit'))
  const choisi = useApp((s) => s.view.sunAzimuth)
  const hauteur = useApp((s) => s.view.sunAltitude)
  const force = useApp((s) => (s.view.shadows ? s.view.shadowStrength : 0))

  const { trace, saison } = useMemo(() => {
    const j = depuisCle(jour)
    const ete = journee({ y: j.y, m: 6, d: 21 }).trace
    const hiver = journee({ y: j.y, m: 12, d: 21 }).trace
    // Entre les deux solstices, la bande suit le bord du cadran : un arc de chaque côté
    const e = course(ete)
    const h = course(hiver).reverse()
    const bord = (p: readonly [number, number]) => p.map((v) => v.toFixed(1)).join(' ')
    const suite = (t: (readonly [number, number])[]) => chemin(t).slice(1)
    return { trace: journee(j).trace, saison: `M${suite(e)}A${R} ${R} 0 0 0 ${bord(h[0])}L${suite(h)}A${R} ${R} 0 0 0 ${bord(e[0])}Z` }
  }, [jour])

  const vrai = sunPosition(minute * 60_000)
  const az = reel ? vrai.azimuth : choisi
  const alt = reel ? vrai.altitude : hauteur
  const couche = alt < HORIZON
  const [sx, sy] = versCadran(az, Math.max(alt, -4), R)
  const [vx, vy] = versCadran(vrai.azimuth, vrai.altitude, R)

  const placer = (x: number, y: number) => {
    const s = useApp.getState()
    if (reel) s.setTime(versMs(depuisCle(jour), minuteProche(trace, x, y, R)))
    else {
      const p = depuisCadran(x, y, R)
      s.setView({ sunAzimuth: Math.round(p.az) % 360, sunAltitude: Math.min(88, Math.max(2, Math.round(p.alt))) })
    }
  }
  const point = (e: { clientX: number; clientY: number }) => {
    const b = svg.current!.getBoundingClientRect()
    return [((e.clientX - b.left) / b.width) * 2 * C - C, ((e.clientY - b.top) / b.height) * 2 * C - C] as const
  }
  const toucher = (e: MouseEvent<SVGSVGElement>) => {
    const [x, y] = point(e)
    if ((e.nativeEvent as globalThis.PointerEvent).pointerType === 'touch' && Math.hypot(x, y) <= R + 16) placer(x, y)
  }
  const pointer = (e: PointerEvent<SVGSVGElement>) => {
    const [x, y] = point(e)
    if (e.type === 'pointerdown') {
      if (e.button || Math.hypot(x, y) > R + 16) return
      // Au doigt, seul le soleil se glisse : ailleurs, le geste fait défiler le panneau, et une simple touche place le soleil
      if (e.pointerType === 'touch' && !(e.target as Element).closest('[role=slider]')) return
      svg.current!.setPointerCapture(e.pointerId)
    } else if (!svg.current!.hasPointerCapture(e.pointerId)) return
    placer(x, y)
  }
  const clavier = (e: KeyboardEvent) => {
    const pas = e.shiftKey ? 10 : 1
    const d = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, 1], ArrowDown: [0, -1] }[e.key]
    if (!d) return
    e.preventDefault()
    const s = useApp.getState()
    if (reel) s.setTime(s.clock.now + (d[0] + d[1]) * pas * 5 * 60_000)
    else s.setView({ sunAzimuth: (choisi + d[0] * pas + 360) % 360, sunAltitude: Math.min(88, Math.max(2, hauteur + d[1] * pas)) })
  }
  const dit = `Azimut ${Math.round(az)} degrés, ${direction(az)}. ${couche ? 'Sous l\'horizon' : `Hauteur ${Math.round(alt)} degrés`}.${reel ? ` ${heure(local(minute * 60_000).min)}.` : ''}`

  return (
    <svg ref={svg} viewBox={`${-C} ${-C} ${2 * C} ${2 * C}`} className="block w-full touch-pan-y select-none" onPointerDown={pointer} onPointerMove={pointer} onClick={toucher}>
      <defs>
        <clipPath id={`${id}d`}><circle r={R} /></clipPath>
        <path id={`${id}a`} d={arc} />
      </defs>
      <circle r={R} fill="var(--surface-2)" />
      <g clipPath={`url(#${id}d)`}>
        <path d={saison} fill="var(--control)" />
        <circle r={R / 3} fill="none" stroke="var(--line)" />
        <circle r={(R * 2) / 3} fill="none" stroke="var(--line)" />
        <path d={chemin([versCadran(NORD_MTL, 0, R), versCadran(NORD_MTL - 180, 0, R)])} stroke="var(--edge)" strokeDasharray="2 4" />
        <path d={chemin(course(trace))} fill="none" stroke="var(--ink-2)" strokeWidth={1.5} />
        {trace.filter((p) => p.min % 60 === 0 && p.alt > 1).map((p) => {
          const [x, y] = versCadran(p.az, p.alt, R)
          return <circle key={p.min} cx={x} cy={y} r={p.min % 180 ? 1.5 : 2.6} fill="var(--ink-2)" />
        })}
        {!couche && <path d={chemin(ombre(BLOC, HAUT, NORD_MTL, az, alt, R * 2), true)} fill="var(--ink)" fillOpacity={0.05 + force * 0.32} />}
        <path d={chemin(carre(BLOC, NORD_MTL), true)} fill="var(--surface)" stroke="var(--ink)" strokeWidth={1.25} strokeLinejoin="round" />
      </g>
      <circle r={R} fill="none" stroke="var(--edge)" />
      {Array.from({ length: 36 }, (_, i) => {
        const a = i * 10
        return <path key={a} d={chemin([versCadran(a, 0, R), versCadran(a, 0, R + (a % 90 ? 3 : 6))])} stroke="var(--edge)" />
      })}
      <g fill="var(--ink-2)" fontSize={12} fontWeight={600} textAnchor="middle">
        <text y={-R - 12} fill="var(--ink)">N</text>
        <text x={R + 17} y={4}>E</text>
        <text y={R + 21}>S</text>
        <text x={-R - 17} y={4}>O</text>
      </g>
      <path d="M0 -5 4 3H-4Z" transform={`rotate(${NORD_MTL}) translate(0 ${-R - 6})`} fill="var(--ink-2)" />
      <text fontSize={11} fontWeight={500} fill="var(--ink-2)"><textPath href={`#${id}a`} startOffset="50%" textAnchor="middle">nord de Montréal</textPath></text>
      {!reel && vrai.altitude > 0 && <circle cx={vx} cy={vy} r={5} fill="none" stroke="var(--ink)" strokeWidth={1.25}><title>Position réelle du soleil</title></circle>}
      <g
        role="slider" tabIndex={0} aria-label={lune ? 'Position de la lune' : 'Position du soleil'} aria-valuemin={0} aria-valuemax={360} aria-valuenow={Math.round(az)} aria-valuetext={dit}
        onKeyDown={clavier} transform={`translate(${sx.toFixed(1)} ${sy.toFixed(1)})`} className="group cursor-grab touch-none outline-none active:cursor-grabbing"
      >
        <circle r={20} fill="transparent" />
        <circle r={14} fill="none" stroke="var(--ink)" strokeWidth={2} className="opacity-0 group-focus-visible:opacity-100" />
        <circle r={9} fill={couche || lune ? 'var(--surface)' : 'var(--sun)'} stroke="var(--ink)" strokeWidth={1.5} strokeDasharray={couche ? '2 2.5' : undefined} />
        {lune && <path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z" transform="scale(.5) translate(-12 -12)" fill="var(--ink)" />}
      </g>
      <title>{`Cadran solaire. ${degres(az)}, ${direction(az)}`}</title>
    </svg>
  )
}
