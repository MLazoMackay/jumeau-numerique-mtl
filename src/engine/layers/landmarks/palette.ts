import type { GroundClass } from '../../lighting/palette'

/**
 * Matériaux des monuments (sRGB, plein jour), reliés par leur nom à `classes` de landmarks.json (pipeline/landmarks.py).
 * Une valeur `sol:` reprend la couleur courante du sol : les chaussées des ponts prolongent exactement les rues.
 */
export const MATERIALS: Record<string, string | `sol:${GroundClass}`> = {
  pierre: '#EAE4D8', pierre_grise: '#D9D5CC', beton: '#E6E4DE', brique: '#D3A08C', brique_pale: '#EAD9B8', toit: '#DADBD9', ardoise: '#BDC6C9',
  cuivre: '#9CC7B4', verre: '#A9C6D8', metal: '#F5F5F3', acier: '#9BA3A8', acier_vert: '#9DB8A6', orange: '#F79A3E', or: '#E3C27A', rouge: '#DC5B4E',
  chaussee: 'sol:motorway', marquage: 'sol:marking', sentier: 'sol:path', rail: 'sol:rail', sieges: '#EBCF86', lampe: '#FFF3D6', hauban: '#FBFBFA',
  bois: '#C99B7C', pelouse: 'sol:pitch', tour: '#EFECE5',
}

/** Lumière propre à la nuit, multipliée par `lamps` : mise en valeur douce des façades, pleine puissance pour les ampoules. */
export const GLOW: Record<string, number> = {
  pierre: 0.55, pierre_grise: 0.4, beton: 0.2, brique: 0.2, brique_pale: 0.4, cuivre: 0.6, metal: 0.35, tour: 0.6, acier_vert: 0.7, hauban: 0.8,
  orange: 0.45, or: 0.4, lampe: 1.3, sieges: 0.1,
}
