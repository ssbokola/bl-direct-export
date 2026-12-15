import { useCallback, useEffect, useMemo, useState } from 'react'
import { fetchReclamations } from './utils/reclamationsApi.js'
import { activeClaimsForSupplier, suggestMatches, supplierKey } from './utils/reclamations.js'

/**
 * Les réclamations du fournisseur du BL en cours, rapprochées des lignes de
 * la facture ouverte (étape 2 du suivi des réclamations).
 *
 * Ce hook vit dans son propre fichier, comme useBlWorkspace.js : le mettre
 * dans ReclamationsAtDelivery.jsx casserait le Fast Refresh de ce composant
 * (règle react-refresh/only-export-components).
 *
 * LECTURE SEULE : il ne fait que fetchReclamations(). Les écritures
 * (événement « regle ») sont dans le panneau, après un clic et une
 * confirmation.
 *
 * Chargé une fois au montage (le bandeau et le panneau l'appellent chacun :
 * le panneau relit donc des données fraîches à l'ouverture, ce qui est voulu
 * avant d'écrire quoi que ce soit). `reload()` relit la liste.
 */

/** Référence d'un document de la session : n° de facture, sinon n° de BL. */
export function docReference(doc) {
  return String(doc?.invoiceNumber || doc?.blNumber || '').trim()
}

/** Référence comparable : sans espaces, en majuscules (comme dans reclamations.js). */
export function cleRef(v) {
  return String(v ?? '').replace(/\s+/g, '').toUpperCase()
}

export function useDeliveryClaims({ supplierName, lines, blDocuments }) {
  const [reloadKey, setReloadKey] = useState(0)
  // Le résultat est rangé avec la clé du chargement qui l'a produit : on sait
  // ainsi, sans setState synchrone dans l'effet, si on attend encore une
  // réponse (key !== reloadKey). Les anciennes lignes restent affichées
  // pendant un rechargement (pas de clignotement).
  const [state, setState] = useState({ key: null, rows: null, error: null, today: null })

  useEffect(() => {
    let cancelled = false
    fetchReclamations()
      .then((rows) => {
        if (!cancelled) setState({ key: reloadKey, rows, error: null, today: new Date() })
      })
      .catch((err) => {
        // Supabase absent, en pause ou injoignable : l'erreur est rangée, le
        // bandeau reste muet et le panneau (s'il est ouvert) l'explique.
        if (!cancelled) {
          setState((s) => ({ key: reloadKey, rows: s.rows, error: err?.message || 'Erreur inconnue.', today: s.today }))
        }
      })
    return () => {
      cancelled = true
    }
  }, [reloadKey])

  const reload = useCallback(() => setReloadKey((k) => k + 1), [])

  const refByDocId = useMemo(
    () => Object.fromEntries((blDocuments || []).map((d) => [d.id, docReference(d)])),
    [blDocuments],
  )
  const currentRefs = useMemo(() => (blDocuments || []).map(docReference).filter(Boolean), [blDocuments])

  const allClaims = state.rows
  const claims = useMemo(
    () => (allClaims ? activeClaimsForSupplier(allClaims, supplierName) : []),
    [allClaims, supplierName],
  )
  const suggestions = useMemo(
    () => (claims.length ? suggestMatches(claims, lines, { refByDocId, currentRefs }) : []),
    [claims, lines, refByDocId, currentRefs],
  )

  // Unités de la facture en cours DÉJÀ attribuées à une réclamation « livré non
  // facturé » réglée sur cette même facture (pendant cette ouverture du panneau
  // ou une précédente). Une ligne de facture ne porte ses unités qu'une fois :
  // sans cela, deux réclamations du même produit seraient pré-cochées toutes
  // les deux contre la même ligne. { [lineIdx]: unités prises }
  const unitesPrises = useMemo(() => {
    const prises = {}
    if (!allClaims || !currentRefs.length) return prises
    const cle = supplierKey(supplierName)
    const refs = currentRefs.map(cleRef)
    const reglees = allClaims.filter(
      (c) =>
        c.statut === 'reglee' &&
        c.type === 'livre_non_facture' &&
        supplierKey(c.supplier_name) === cle &&
        String(c.bl_regle ?? '')
          .split('+')
          .some((r) => refs.includes(cleRef(r))),
    )
    if (!reglees.length) return prises
    for (const s of suggestMatches(reglees, lines, { refByDocId, currentRefs })) {
      let reste = Number(s.claim.quantite) || 0
      for (const m of s.matches) {
        const prend = Math.min(reste, Number(m.qty) || 0)
        prises[m.lineIdx] = (prises[m.lineIdx] || 0) + prend
        reste -= prend
      }
    }
    return prises
  }, [allClaims, supplierName, lines, refByDocId, currentRefs])

  const loading = state.key !== reloadKey
  return {
    claims,
    suggestions,
    unitesPrises,
    allClaims: allClaims || [],
    loaded: allClaims !== null,
    loading,
    error: loading ? null : state.error,
    reload,
    today: state.today,
    currentRefs,
  }
}
