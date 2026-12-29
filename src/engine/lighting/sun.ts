/** Position solaire (algorithme NOAA, précision < 0,1° pour nos besoins). Azimut depuis le nord vrai, sens horaire. */
export function sunPosition(ms: number, lon = -73.5686, lat = 45.5017) {
  const rad = Math.PI / 180
  const d = ms / 86_400_000 + 2440587.5 - 2451545
  const T = d / 36525
  const L0 = (280.46646 + T * (36000.76983 + T * 0.0003032)) % 360
  const M = 357.52911 + T * (35999.05029 - 0.0001537 * T)
  const C = Math.sin(M * rad) * (1.914602 - T * 0.004817) + Math.sin(2 * M * rad) * 0.019993 + Math.sin(3 * M * rad) * 0.000289
  const om = 125.04 - 1934.136 * T
  const lam = (L0 + C - 0.00569 - 0.00478 * Math.sin(om * rad)) * rad
  const eps = (23.439291 - 0.0130042 * T + 0.00256 * Math.cos(om * rad)) * rad
  const dec = Math.asin(Math.sin(eps) * Math.sin(lam))
  const ra = Math.atan2(Math.cos(eps) * Math.sin(lam), Math.cos(lam))
  const gmst = (280.46061837 + 360.98564736629 * d) % 360
  const ha = (gmst + lon) * rad - ra
  const phi = lat * rad
  const alt = Math.asin(Math.sin(phi) * Math.sin(dec) + Math.cos(phi) * Math.cos(dec) * Math.cos(ha))
  const az = Math.atan2(-Math.sin(ha), Math.tan(dec) * Math.cos(phi) - Math.sin(phi) * Math.cos(ha))
  const altDeg = alt / rad
  // Réfraction atmosphérique approchée près de l'horizon
  const refr = altDeg > -1 ? 1.02 / Math.tan((altDeg + 10.3 / (altDeg + 5.11)) * rad) / 60 : 0
  return { azimuth: (az / rad + 360) % 360, altitude: altDeg + refr }
}
