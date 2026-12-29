export interface PointLabel {
  id: string
  /** mètres locaux ; z = altitude du sol */
  x: number
  y: number
  z: number
  text: string
  kind: 'ville' | 'quartier' | 'parc' | 'eau' | 'lieu' | 'station'
  /** plus grand = placé en premier */
  priority: number
  /** distance caméra-cible minimale et maximale d'affichage, m */
  minDistance?: number
  maxDistance?: number
  /** pastilles de ligne devant ou sous le texte (stations) */
  colors?: string[]
}
/** Accès depuis une autre couche : engine.get<LabelsApi & Layer>('labels')?.setPoints('stations', [...]) */
export interface LabelsApi {
  setPoints(source: string, labels: PointLabel[]): void
}
