import { ChevronLeft, ChevronRight } from 'lucide-react'
import { type KeyboardEvent, useEffect, useRef, useState } from 'react'
import { useApp } from '../state/store'
import { cle, cleDe, dateLongue, grilleDuMois, type Jour, MOIS, plusJours } from './lib/temps'

/** Mois affiché du dimanche au samedi. Flèches : jour et semaine ; page haut et bas : mois ; Entrée : choisir. */
export function Calendrier({ jour, onChange }: { jour: Jour; onChange: (j: Jour) => void }) {
  const [vise, setVise] = useState(jour)
  const grille = useRef<HTMLTableElement>(null)
  const auClavier = useRef(true)
  const aujourdhui = useRef(cleDe(Date.now())).current
  const mois = (n: number) => {
    const t = new Date(Date.UTC(vise.y, vise.m - 1 + n, 1))
    const y = t.getUTCFullYear()
    const m = t.getUTCMonth() + 1
    setVise({ y, m, d: Math.min(vise.d, new Date(Date.UTC(y, m, 0)).getUTCDate()) })
  }
  useEffect(() => {
    if (auClavier.current) grille.current?.querySelector<HTMLElement>('[tabindex="0"]')?.focus()
    auClavier.current = false
  }, [vise])
  const touche = (e: KeyboardEvent) => {
    const pas = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 }[e.key]
    const page = { PageUp: -1, PageDown: 1 }[e.key]
    if (!pas && !page) return
    e.preventDefault()
    auClavier.current = true
    if (pas) setVise(plusJours(vise, pas))
    else mois(page!)
  }
  const fleche = 'flex size-8 items-center justify-center rounded-md text-ink-2 hover:bg-control hover:text-ink'
  return (
    <div className="w-63">
      <div className="mb-1 flex items-center justify-between">
        <span className="pl-2 text-[14px] font-semibold first-letter:uppercase" aria-live="polite">{MOIS[vise.m - 1]} {vise.y}</span>
        <span className="flex">
          <button type="button" aria-label="Mois précédent" className={fleche} onClick={() => mois(-1)}><ChevronLeft size={16} /></button>
          <button type="button" aria-label="Mois suivant" className={fleche} onClick={() => mois(1)}><ChevronRight size={16} /></button>
        </span>
      </div>
      <table ref={grille} role="grid" aria-label={`${MOIS[vise.m - 1]} ${vise.y}`} onKeyDown={touche} className="w-full border-collapse text-center">
        <thead>
          <tr>{['dimanche', 'lundi', 'mardi', 'mercredi', 'jeudi', 'vendredi', 'samedi'].map((d) => <th key={d} scope="col" abbr={d} className="h-7 text-axis font-medium text-ink-3">{d.slice(0, 2)}</th>)}</tr>
        </thead>
        <tbody>
          {grilleDuMois(vise.y, vise.m).map((s) => (
            <tr key={cle(s[0])}>
              {s.map((d) => {
                const k = cle(d)
                return (
                  <td key={k} className="p-0" aria-selected={k === cle(jour)}>
                    <button
                      type="button" tabIndex={k === cle(vise) ? 0 : -1} aria-label={dateLongue(d)} aria-current={k === aujourdhui ? 'date' : undefined} onClick={() => onChange(d)}
                      className={`relative size-9 rounded-md hover:bg-control ${k === cle(jour) ? 'bg-ink! font-semibold text-on-ink' : d.m === vise.m ? '' : 'text-ink-3'} ${k === aujourdhui ? 'font-semibold after:absolute after:bottom-1 after:left-1/2 after:h-0.5 after:w-3 after:-translate-x-1/2 after:rounded-full after:bg-current' : ''}`}
                    >
                      {d.d}
                    </button>
                  </td>
                )
              })}
            </tr>
          ))}
        </tbody>
      </table>
      <button type="button" onClick={() => useApp.getState().setClock({ live: true, playing: true, speed: 1 })} className="mt-1 h-9 w-full rounded-md font-medium text-ink-2 hover:bg-control hover:text-ink">Revenir à aujourd'hui</button>
    </div>
  )
}
