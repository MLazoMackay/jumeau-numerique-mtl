import { Check, Share } from 'lucide-react'
import { type ReactElement, useEffect, useState } from 'react'
import { moteur } from './lib/moteur'
import { engine, lienCourant } from './Map'

/** Copie le lien de la vue courante et le dit à côté du bouton. Si le presse-papiers est refusé, le lien est offert à copier à la main. */
export function Partage({ cote, bouton }: { cote: 'left' | 'right'; bouton: (p: { onClick: () => void; children: ReactElement }) => ReactElement }) {
  const [etat, setEtat] = useState<'copie' | 'echec' | null>(null)
  const [url, setUrl] = useState('')
  useEffect(() => {
    if (etat !== 'copie') return
    const id = setTimeout(() => setEtat(null), 2500)
    return () => clearTimeout(id)
  }, [etat])
  const copier = async () => {
    if (!engine) return
    const u = location.href.split('#')[0] + lienCourant(await moteur(), engine)
    setUrl(u)
    try {
      await navigator.clipboard.writeText(u)
      setEtat('copie')
    } catch {
      setEtat('echec')
    }
  }
  return (
    <div className="relative">
      {bouton({ onClick: () => void copier(), children: etat === 'copie' ? <Check size={20} strokeWidth={1.75} /> : <Share size={20} strokeWidth={1.75} /> })}
      <div role="status" className={`absolute top-0 ${cote === 'left' ? 'right-full mr-3' : 'left-full ml-3'}`}>
        {etat === 'copie' && <p className="flotte flex h-10 items-center px-3 font-medium whitespace-nowrap">Lien copié</p>}
        {etat === 'echec' && (
          <div className="flotte flex w-72 gap-2 p-2">
            <input readOnly value={url} aria-label="Lien de cette vue" autoFocus onFocus={(e) => e.target.select()} className="min-w-0 grow rounded-md bg-control px-2 text-note" />
            <button type="button" onClick={() => setEtat(null)} className="h-8 rounded-md px-2 font-medium hover:bg-control">Fermer</button>
          </div>
        )}
      </div>
    </div>
  )
}
