import { useState } from 'react'

/**
 * Un champ nombre qui ne réécrit pas ce que la personne est en train de taper.
 *
 * Piloté directement par le nombre, une saisie incomplète comme « 1. » (le
 * navigateur rend alors une valeur vide) redevenait aussitôt 0, et « 1.6 »
 * finissait en 6 — un coefficient quatre fois trop grand, sans alerte. Le
 * texte tapé est donc gardé tel quel jusqu'à la sortie du champ.
 */
export function NumberField({ value, onChange, ...props }) {
  const [draft, setDraft] = useState(null)
  return (
    <input
      {...props}
      type="number"
      value={draft ?? value}
      onChange={(e) => {
        setDraft(e.target.value)
        onChange(parseFloat(e.target.value) || 0)
      }}
      onBlur={() => setDraft(null)}
    />
  )
}
