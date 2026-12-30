/** Le jumeau : des immeubles en trait dans une tuile d'encre. */
export function Marque({ size = 32 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" aria-hidden="true">
      <rect width="32" height="32" rx="8" fill="var(--ink)" />
      <path d="M7 23V13l5-3v13M12 23V7l7 3v13M19 23v-8l6 2v6" fill="none" stroke="var(--on-ink)" strokeWidth="1.8" strokeLinejoin="round" />
    </svg>
  )
}
