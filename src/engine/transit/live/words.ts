/** Mots du temps réel, partagés par les fiches (moteur) et le panneau (interface). Espaces insécables devant les unités. */
const NB = '\u00A0'

/** 'il y a 8 s', 'il y a 2 min' */
export function ago(seconds: number): string {
  const s = Math.max(0, Math.round(seconds))
  return s < 90 ? `il y a ${s}${NB}s` : `il y a ${Math.round(s / 60)}${NB}min`
}

/** Retard ou avance, à la minute ; moins d'une minute, c'est l'heure. '' si inconnu. */
export function punctuality(late: number): string {
  if (late !== late) return ''
  if (Math.abs(late) < 60) return 'À l\'heure'
  const n = Math.round(Math.abs(late) / 60)
  return late > 0 ? `${n}${NB}min de retard` : `${n}${NB}min d'avance`
}

/** OccupancyStatus du GTFS temps réel. Les valeurs « sans donnée » et inconnues ne s'affichent pas. */
const CROWD = ['Presque vide', 'Beaucoup de places assises', 'Peu de places assises', 'Places debout seulement', 'Très plein, debout', 'Plein', 'Ne prend plus personne']
export const crowding = (o: number): string => CROWD[o] ?? ''
