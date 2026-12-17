import { useCallback, useMemo, useState } from 'react'
import { roundUp5 } from './blConstants'
import { loadTaux, saveTaux, loadCoefficient, saveCoefficient, rememberMatch } from './utils/settings.js'
import { etapeAccessible } from './utils/blGuards.js'

/**
 * Toute la logique du plan de travail (étapes 2 à 5), hors rendu.
 *
 * Un seul hook porte l'état du BL en cours : les composants ne font que
 * l'afficher. C'est ce qui permet à la table, au panneau latéral et à la
 * palette ⌘K de rester d'accord sans se parler.
 *
 * L'import (étape 1) se fait en amont, dans Step1Import.jsx : `initialLines`
 * arrive donc déjà lu et déjà apparié une première fois (voir
 * workspaceAdapters.js). Ce hook ne connaît que la suite.
 *
 * Remise à zéro entre deux BL : ce hook n'expose pas de reset() — c'est le
 * composant appelant (App.jsx) qui remonte tout l'arbre via une `key`
 * changeante à chaque nouveau BL. Un remount réinitialise tout l'état ici
 * (lines, overrides, filtre, sélection…) sans logique dédiée à maintenir en
 * double.
 */
export function useBlWorkspace(initialLines) {
  const [lines, setLines] = useState(initialLines)
  const [step, setStep] = useState(2)
  const [maxStep, setMaxStep] = useState(2)
  const [filter, setFilter] = useState('all')
  const [selected, setSelected] = useState(initialLines[0]?.idx ?? null)
  const [expanded, setExpanded] = useState(null)
  // Le taux banque n'est connu qu'après coup (virement réellement reçu) —
  // il démarre donc vide, pas pré-rempli avec la parité fixe. `tauxLast` fige
  // le dernier taux confirmé (BL précédent) au moment du montage, pour le
  // bouton de reprise en un clic ; il ne suit pas la saisie en cours.
  const [taux, setTauxState] = useState(null)
  const [tauxLast] = useState(loadTaux)
  const [fraisPostes, setFraisPostes] = useState(() => [
    { label: 'Transit / commissionnaire', value: 0 },
  ])
  const [coefficient, setCoefficientState] = useState(loadCoefficient)
  const [overrides, setOverrides] = useState({})
  const [error, setError] = useState(null)

  // Persiste comme "dernier taux connu" pour le prochain BL — même
  // localStorage que le coefficient, via settings.js. Accepte une valeur ou
  // un updater (t => t + 5), comme les autres setters de ce hook.
  const setTaux = useCallback((updater) => {
    setTauxState((prev) => {
      const next = typeof updater === 'function' ? updater(prev) : updater
      if (next !== null) saveTaux(next)
      return next
    })
  }, [])

  const fraisTotal = useMemo(
    () => fraisPostes.reduce((a, p) => a + (p.value || 0), 0),
    [fraisPostes],
  )
  const editFraisPoste = useCallback((i, field, value) => {
    setFraisPostes((ps) => ps.map((p, j) => (j === i ? { ...p, [field]: value } : p)))
  }, [])
  const addFraisPoste = useCallback(() => {
    setFraisPostes((ps) => ps.concat({ label: '', value: 0 }))
  }, [])
  const removeFraisPoste = useCallback((i) => {
    setFraisPostes((ps) => ps.filter((_, j) => j !== i))
  }, [])

  const setCoefficient = useCallback((updater) => {
    setCoefficientState((prev) => {
      const next = typeof updater === 'function' ? updater(prev) : updater
      saveCoefficient(next)
      return next
    })
  }, [])

  // Pas de relecture OCR pour l'instant : aucune ligne ne porte de score de
  // confiance exploitable (voir blConstants.js). hasReview reste donc false
  // et l'étape 1,5 du paquet d'origine ne s'affiche jamais — câblage prêt
  // pour le jour où ocrEngine.js exposera un vrai score par ligne.
  const hasReview = false

  const resolved = lines.filter((l) => l.med || l.status === 'excluded').length
  const remaining = lines.length - resolved
  // 'seen' compte ici avec 'auto' : une correspondance "déjà vue" vient de la
  // mémoire d'équipe partagée (Supabase, écriture ouverte sans authentification —
  // voir settings.js), donc une entrée erronée ou empoisonnée ne doit jamais
  // filer vers l'export sans qu'un humain l'ait au moins parcourue une fois.
  const autoCount = lines.filter((l) => l.status === 'auto' || l.status === 'seen').length

  // La dernière étape ouverte maintenant (voir etapeAccessible) : toutes les
  // lignes tranchées et relues pour quitter le Matching (pas de PA calculé sur
  // des lignes qu'aucun humain n'a regardées), un taux banque pour quitter la
  // Conversion (sans lui un PA n'est pas un prix), un coefficient pour exporter.
  const reachable = etapeAccessible({ remaining, autoCount, taux, coefficient })

  // Sauter à une étape (rail, ruban, palette, retour depuis l'export) : elle
  // doit avoir été atteinte ET être encore ouverte.
  const canOpen = useCallback((n) => n <= maxStep && n <= reachable, [maxStep, reachable])

  const go = useCallback((target) => {
    if (!canOpen(target)) return
    setStep(target)
    setExpanded(null)
  }, [canOpen])

  const next = useCallback(() => {
    const target = Math.min(step + 1, 5)
    if (target > reachable) return
    setMaxStep((m) => Math.max(m, target))
    setStep(target)
    setExpanded(null)
  }, [step, reachable])

  // Reculer d'une étape — ou plus, si la précédente s'est refermée entre-temps.
  // En dessous du Matching, c'est quitter le BL : cela n'appartient pas à ce
  // hook (voir WorkHeader et BlSession).
  const prev = useCallback(() => {
    setExpanded(null)
    setStep((s) => Math.max(2, Math.min(s - 1, reachable)))
  }, [reachable])

  /** Bascule en bloc les lignes auto-appariées ET "déjà vues" vers
   * "validated" — un geste unique et volontaire, plutôt que les laisser
   * filer sans qu'un humain les ait regardées. */
  const acceptAuto = useCallback(() => {
    setLines((ls) => ls.map((l) => (l.status === 'auto' || l.status === 'seen' ? { ...l, status: 'validated' } : l)))
  }, [])

  /** Apparier une ligne à un produit Médiciel choisi à la main. */
  const pick = useCallback((idx, product) => {
    setLines((ls) =>
      ls.map((l, i) =>
        i === idx
          ? {
              ...l,
              med: product.label,
              code: product.code,
              score: 100,
              status: 'manual',
              motif: null,
              pvActuel: product.pvActuel || 0,
              tva: product.tva || '',
            }
          : l,
      ),
    )
    const line = lines[idx]
    if (line && !line.cipUnverified) rememberMatch(line.cip, { code: product.code, produit: product.label })
    setExpanded(null)
  }, [lines])

  const exclude = useCallback((idx, motif) => {
    setLines((ls) =>
      ls.map((l, i) =>
        i === idx ? { ...l, status: 'excluded', motif, med: null, code: null, score: 0 } : l,
      ),
    )
    setExpanded(null)
  }, [])

  /** Accepter la proposition telle quelle, sans passer par la recherche. */
  const confirm = useCallback((idx) => {
    const line = lines[idx]
    if (line?.med && !line.cipUnverified) rememberMatch(line.cip, { code: line.code, produit: line.med })
    setLines((ls) => ls.map((l, i) => (i === idx ? { ...l, status: 'manual', score: 100 } : l)))
    setExpanded(null)
  }, [lines])

  const restore = useCallback(
    (idx) => {
      // A manually-added line (appended past the end of initialLines) has no
      // original state to revert to — just lift the exclusion.
      setLines((ls) =>
        ls.map((l, i) =>
          i === idx
            ? initialLines[idx]
              ? { ...initialLines[idx] }
              : { ...l, status: 'error', motif: null }
            : l,
        ),
      )
      setExpanded(null)
    },
    [initialLines],
  )

  const addManual = useCallback((form) => {
    if (!form.label?.trim()) return
    const qty = parseInt(form.qty, 10) || 1
    setLines((ls) =>
      ls.concat({
        idx: ls.length,
        cip: form.cip?.trim() || `MANUAL-${Date.now()}`,
        label: form.label.trim().toUpperCase(),
        qtyOrdered: qty,
        qty,
        eur: parseFloat(String(form.eur).replace(',', '.')) || 0,
        ocr: 100,
        med: null,
        code: null,
        score: 0,
        status: 'error',
        pvActuel: 0,
        motif: null,
        manual: true,
      }),
    )
  }, [])

  /** Lignes retenues pour l'export : appariées et non exclues. */
  const retained = useMemo(
    () => lines.filter((l) => l.med && l.status !== 'excluded'),
    [lines],
  )

  /** Prix d'achat (PA, pur — la conversion seule) et prix de revient (PRT,
   * PA + part des frais répartie au prorata de la valeur de chaque ligne) :
   * deux notions distinctes que l'appli conflait jusqu'ici sous le seul nom
   * "pa" (qui contenait en réalité déjà les frais). Le PV et la marge se
   * basent sur le PRT — c'est le coût complet, pas le seul prix d'achat —
   * mais les deux totaux doivent rester visibles et distincts pour juger
   * l'un sans l'autre. Le taux absent compte pour 0 (voir hasPrices
   * ci-dessous, qui décide seul de ce que la vue affiche — jamais ce calcul).
   */
  const priced = useMemo(() => {
    const totalEur = retained.reduce((a, l) => a + l.eur * l.qty, 0)
    return retained.map((l) => {
      const ligne = l.eur * l.qty
      const fraisUnit = totalEur > 0 && l.qty > 0 ? (fraisTotal * (ligne / totalEur)) / l.qty : 0
      const pa = l.eur * (taux || 0)
      return { ...l, pa, prt: pa + fraisUnit, fraisUnit }
    })
  }, [retained, taux, fraisTotal])

  const pvOf = useCallback(
    (row) =>
      overrides[row.idx] !== undefined ? overrides[row.idx] : roundUp5(row.prt * coefficient),
    [overrides, coefficient],
  )

  const setPv = useCallback((idx, value) => {
    setOverrides((o) => ({ ...o, [idx]: value }))
  }, [])

  const totals = useMemo(() => {
    const totalPA = priced.reduce((a, p) => a + p.pa * p.qty, 0)
    const totalPRT = priced.reduce((a, p) => a + p.prt * p.qty, 0)
    const totalPV = priced.reduce((a, p) => a + pvOf(p) * p.qty, 0)
    const totalEur = lines
      .filter((l) => l.status !== 'excluded')
      .reduce((a, l) => a + l.eur * l.qty, 0)
    return {
      totalEur,
      totalPA,
      totalPRT,
      totalPV,
      marge: totalPV > 0 ? ((totalPV - totalPRT) / totalPV) * 100 : 0,
    }
  }, [priced, pvOf, lines])

  // Sans taux connu, un PA/PV n'est pas un prix — juste la part de frais.
  // La vue s'appuie sur ce seul indicateur pour décider quoi afficher, plutôt
  // que de recalculer `step >= N && taux !== null` à chaque endroit.
  const paLive = step >= 3 && taux !== null
  const pvLive = step >= 4 && taux !== null

  // Un filtre choisi pendant le tri (ex. "Appariées auto") peut se vider tout
  // seul ensuite — acceptAuto() bascule justement tout "auto" vers
  // "validated" en un geste. Sans ce filet, la vue reste bloquée sur une
  // catégorie à 0 ligne : table blanche, sans explication, au retour sur
  // l'étape Matching. Retombe sur "Tout" dès que la catégorie choisie est
  // vide, plutôt que d'exposer un vide muet.
  const effectiveFilter = useMemo(
    () => (filter === 'all' || lines.some((l) => l.status === filter) ? filter : 'all'),
    [filter, lines],
  )

  // Tri alphabétique affiché du Matching à la Validation (étapes 2-4) — sur
  // la dérivée `visible` seulement, jamais sur `lines` : pick/exclude/confirm
  // et restore indexent `lines` par position brute (i === l.idx), un tri de
  // l'état lui-même corromprait silencieusement ces accès.
  const visible = useMemo(() => {
    const base = effectiveFilter === 'all' ? lines : lines.filter((l) => l.status === effectiveFilter)
    return step >= 2 && step <= 4
      ? [...base].sort((a, b) => (a.med || a.label).localeCompare(b.med || b.label, 'fr'))
      : base
  }, [lines, effectiveFilter, step])

  // Si la ligne sélectionnée sort de la vue filtrée, retombe sur la première
  // ligne visible plutôt que de laisser `selected` pointer sur une ligne
  // absente de `visible` — la même classe de bug que l'ancien Step2Matching.
  // Calculé à la volée (pas dans un effet) : `selected` garde la dernière
  // intention de l'utilisateur, `effectiveSelected` est ce qui est réellement
  // affiché/actionné tant que cette intention reste valide.
  const effectiveSelected = useMemo(
    () => (visible.some((l) => l.idx === selected) ? selected : (visible[0]?.idx ?? null)),
    [visible, selected],
  )

  return {
    // état
    lines,
    step,
    reachable,
    canOpen,
    filter: effectiveFilter,
    selected: effectiveSelected,
    expanded,
    taux,
    tauxLast,
    fraisPostes,
    fraisTotal,
    coefficient,
    overrides,
    error,
    // dérivé
    visible,
    priced,
    totals,
    resolved,
    remaining,
    autoCount,
    hasReview,
    paLive,
    pvLive,
    // actions
    go,
    next,
    prev,
    setFilter,
    setSelected,
    setExpanded,
    pick,
    exclude,
    confirm,
    restore,
    acceptAuto,
    addManual,
    setTaux,
    editFraisPoste,
    addFraisPoste,
    removeFraisPoste,
    setCoefficient,
    pvOf,
    setPv,
    setError,
  }
}
