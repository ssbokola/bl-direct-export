import { useCallback, useEffect, useMemo, useState } from 'react'
import { fetchReclamations } from './utils/reclamationsApi.js'
import {
  DELAI_DECISION_JOURS,
  activeClaimsForSupplier,
  claimsToConfirm,
  claimsToDeduct,
  claimsToStock,
  daysSince,
  etape3Presente,
  suggestMatches,
  supplierKey,
} from './utils/reclamations.js'

/**
 * Les réclamations du fournisseur du BL en cours, rapprochées des lignes de
 * la facture ouverte (étape 2 du suivi des réclamations).
 *
 * Ce hook vit dans son propre fichier, comme useBlWorkspace.js : le mettre
 * dans ReclamationsAtDelivery.jsx casserait le Fast Refresh de ce composant
 * (règle react-refresh/only-export-components).
 *
 * LECTURE SEULE : il ne fait que fetchReclamations(). Les écritures
 * (événements « regle » et « deduit ») sont dans le panneau, après un clic et
 * une confirmation ; la mise en stock (« mis_en_stock ») est écrite par sa
 * propre fenêtre (ReclamationsStock.jsx).
 *
 * Étape 3 : il range aussi, pour le fournisseur demandé, ce qui est prêt pour
 * une DÉCISION (60 jours et plus, confirmé) : à déduire de cette facture, à
 * mettre en stock, et les anciennes réclamations encore à confirmer.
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

  // Étape 3 : les décisions possibles (60 jours et plus, statut « ouverte »,
  // donc confirmées ; une « à vérifier » n'est jamais proposée). Les jours sont
  // comptés à la date de la lecture, comme partout ailleurs dans le panneau.
  const decisions = useMemo(() => {
    const vide = { aDeduire: [], aMettreEnStock: [], stockSurFacture: [], aConfirmer: [] }
    if (!allClaims) return vide
    const jour = state.today || new Date()
    const parId = new Map(suggestions.map((s) => [s.claim.id, s]))
    // Chaque candidat est rendu avec son rapprochement (suggestMatches) : « ce
    // produit réapparaît-il sur cette facture ? » sert à l'avertissement.
    const aDeduire = claimsToDeduct(claims, supplierName, jour)
      .map((c) => parId.get(c.id))
      .filter(Boolean)
    // Un « livré non facturé » retrouvé sur CETTE facture n'est pas proposé à la
    // mise en stock : le fournisseur vient de le facturer (case « Régularisé »),
    // l'entrer en stock le compterait deux fois.
    const candidatsStock = claimsToStock(claims, supplierName, jour)
    const surFacture = (c) => (parId.get(c.id)?.matches.length ?? 0) > 0
    // Les « à vérifier » de 60 jours et plus : celles qui seraient proposées si
    // elles étaient confirmées. Les plus récentes n'ont rien à trancher encore.
    const aConfirmer = claimsToConfirm(claims, supplierName).filter((c) => daysSince(c.date_constat, jour) >= DELAI_DECISION_JOURS)
    return {
      aDeduire,
      aMettreEnStock: candidatsStock.filter((c) => !surFacture(c)),
      stockSurFacture: candidatsStock.filter(surFacture),
      aConfirmer,
    }
  }, [allClaims, claims, suggestions, supplierName, state.today])

  // La migration SQL de l'étape 3 est-elle passée ? (lu sur les lignes déjà
  // chargées : voir etape3Presente ; null = on ne sait pas encore.)
  const etape3 = useMemo(() => etape3Presente(allClaims), [allClaims])

  const loading = state.key !== reloadKey
  return {
    claims,
    suggestions,
    ...decisions,
    unitesPrises,
    allClaims: allClaims || [],
    etape3,
    loaded: allClaims !== null,
    loading,
    error: loading ? null : state.error,
    reload,
    today: state.today,
    currentRefs,
  }
}
