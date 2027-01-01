/** Adresse du relais du temps réel (relais/LISEZMOI.md), donnée à la construction. Vide : aucun mode en direct, tout reste à l'horaire. */
export const RELAIS = (() => {
  const u = ((import.meta.env?.VITE_RELAIS as string | undefined) ?? '').trim()
  return /^https?:\/\/\S+$/.test(u) ? u : ''
})()
