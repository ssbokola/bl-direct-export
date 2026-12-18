/**
 * Les deux verrous du plan de travail, en un seul endroit : jusqu'à quelle
 * étape le BL peut aller, et quelles lignes sortiraient à 0 F dans le fichier
 * Médiciel.
 */

/**
 * La dernière étape ouverte d'après l'état DU MOMENT (pas d'après les étapes
 * déjà visitées) : un taux oublié ou une ligne rétablie après coup refermant la
 * suite. La même règle vaut pour les boutons, le rail, le ruban et la palette.
 *   2 Matching · 3 Conversion · 4 Validation · 5 Export
 */
export function etapeAccessible({ remaining, autoCount, taux, coefficient }) {
  if (remaining > 0 || autoCount > 0) return 2
  if (!(taux > 0)) return 3
  if (!(coefficient > 0)) return 4
  return 5
}

/**
 * Les lignes d'export dont le prix d'achat ou de vente s'écrirait 0 (le
 * fichier Médiciel arrondit au franc, voir csvGenerator.js) ou n'est pas un
 * nombre.
 */
export function lignesSansPrix(rows) {
  return rows.filter((r) => !(Math.round(r.pa) > 0 && Math.round(r.pv) > 0))
}

// Ce que contient un fichier Médiciel, arrondis compris : sert à savoir si un
// fichier déjà téléchargé correspond encore à ce qui est à l’écran.
export function contenuFichier(rows) {
  return JSON.stringify(rows.map((r) => [r.code, r.cmd, r.livre, Math.round(r.pa), Math.round(r.pv), r.tva]))
}

/**
 * Où en est le Matching. Une ligne « À vérifier » (produit proposé mais pas
 * confirmé) reste À TRAITER : sans cela une proposition douteuse — un vaccin
 * proposé sous le nom d'un autre produit — partait à l'export sans que
 * personne l'ait regardée.
 *   resolved  : lignes décidées, exclues, ou appariées d'office (auto, déjà vue)
 *   remaining : lignes sans décision (aucune correspondance, ou à vérifier)
 *   autoCount : appariements auto / déjà vus qui attendent d'être relus en bloc
 */
export function compterLignes(lines) {
  const resolved = lines.filter((l) => (l.med && l.status !== 'warning') || l.status === 'excluded').length
  const autoCount = lines.filter((l) => l.status === 'auto' || l.status === 'seen').length
  return { resolved, remaining: lines.length - resolved, autoCount }
}
