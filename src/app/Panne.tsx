import { Component, type ErrorInfo, type ReactNode } from 'react'
import { NB } from './lib/temps'

const TEXTES = {
  webgl: {
    titre: 'La carte 3D a besoin de WebGL2',
    texte: `Ce navigateur ou cette carte graphique ne l'offre pas. Activez l'accélération matérielle dans les réglages du navigateur, ou ouvrez cette page dans une version récente de Chrome, Edge, Firefox ou Safari.`,
  },
  perdu: {
    titre: 'La carte graphique a interrompu l\'affichage',
    texte: 'Cela arrive après une mise en veille ou quand la mémoire graphique est pleine. Rechargez la page : la vue reprendra au même endroit.'.replace(' :', `${NB}:`),
  },
  erreur: {
    titre: 'La carte n\'a pas pu démarrer',
    texte: 'Un fichier n\'a pas été chargé. Vérifiez la connexion, puis rechargez la page.',
  },
  interface: {
    titre: 'L\'interface a rencontré une erreur',
    texte: 'La carte reste utilisable à la souris et au clavier. Rechargez la page pour retrouver les panneaux.',
  },
}

export function Panne({ cause }: { cause: keyof typeof TEXTES }) {
  const { titre, texte } = TEXTES[cause]
  return (
    <div role="alert" className="flotte absolute top-1/2 left-1/2 z-40 w-[min(380px,calc(100%-32px))] -translate-x-1/2 -translate-y-1/2 p-5">
      <h2 className="text-title font-semibold">{titre}</h2>
      <p className="mt-1.5 text-ink-2">{texte}</p>
      <button type="button" onClick={() => location.reload()} className="mt-4 h-9 rounded-md bg-ink px-3.5 font-semibold text-on-ink active:scale-[0.97]">Recharger la page</button>
    </div>
  )
}

/** Une erreur d'affichage de l'interface ne doit jamais emporter la carte. */
export class Garde extends Component<{ children: ReactNode; repli?: ReactNode }, { erreur: boolean }> {
  state = { erreur: false }
  static getDerivedStateFromError() {
    return { erreur: true }
  }
  componentDidCatch(e: Error, i: ErrorInfo) {
    console.error(e, i.componentStack)
  }
  render() {
    return this.state.erreur ? (this.props.repli ?? <Panne cause="interface" />) : this.props.children
  }
}
