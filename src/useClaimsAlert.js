import { useEffect, useState } from 'react'
import { supabase } from './utils/supabaseClient.js'
import { alertsSummary } from './utils/reclamations.js'
import { fetchReclamations } from './utils/reclamationsApi.js'

/**
 * Les alertes des réclamations fournisseur pour l'accueil : combien à relancer
 * (30 jours), à trancher (60 jours), à vérifier. Lues UNE fois au montage, pas
 * à chaque rendu.
 *
 * Silencieux par construction : l'accueil ne doit jamais être gêné par ce
 * calcul. Supabase absent, projet en pause, requête en erreur → `summary` reste
 * null (rien n'est affiché) et `error` garde le message pour qui voudrait le
 * voir ; aucune exception ne sort du hook.
 *
 * `enabled` : l'accueil passe false quand le service est déjà connu comme
 * absent ou en pause (useSupabaseHealth), pour ne pas lancer une requête vouée
 * à l'échec. Revenir à true relance la lecture.
 *
 * → { summary: alertsSummary(...) | null, loading, error }
 */
export function useClaimsAlert({ enabled = true } = {}) {
  const active = Boolean(supabase) && enabled
  const [state, setState] = useState({ summary: null, error: null, done: false })

  useEffect(() => {
    if (!active) return undefined
    let cancelled = false
    fetchReclamations()
      .then((rows) => {
        // « Aujourd'hui » pris au moment de la lecture : les âges partent de la même date.
        if (!cancelled) setState({ summary: alertsSummary(rows, new Date()), error: null, done: true })
      })
      .catch((err) => {
        if (!cancelled) setState({ summary: null, error: err?.message || 'Erreur inconnue.', done: true })
      })
    return () => {
      cancelled = true
    }
  }, [active])

  return {
    summary: active ? state.summary : null,
    loading: active && !state.done,
    error: active ? state.error : null,
  }
}
