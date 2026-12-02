import { supabase } from './supabaseClient.js'

/**
 * Dernier prix d'achat / prix de revient connu pour un produit, tous postes
 * confondus — cherché par nom, pas besoin de rouvrir le BL d'origine.
 * Alimenté par `bl_lines` (voir supabase-add-latest-prices.sql pour la vue
 * `latest_product_prices` : une ligne par code Médiciel, la plus récente).
 */
export async function searchLatestPrices(query) {
  if (!supabase) return []
  const { data, error } = await supabase
    .from('latest_product_prices')
    .select('*')
    .ilike('designation', `%${query}%`)
    .order('designation', { ascending: true })
    .limit(20)
  if (error) throw error
  return data || []
}

/**
 * Tous les achats enregistrés (une ligne par produit et par BL), pour estimer
 * un bon de commande — voir orderEstimate.js. Lus par pages de 1 000 : c'est
 * la limite d'une requête Supabase, et la table grossit à chaque BL. Le tri
 * sur `id` en second est indispensable : toutes les lignes d'un BL partagent
 * le même `created_at`, sans lui la pagination pourrait sauter ou doubler des
 * lignes.
 */
export async function fetchPurchaseHistory() {
  if (!supabase) return []
  const PAGE = 1000
  const rows = []
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await supabase
      .from('bl_lines')
      .select('bl_reference, code_mediciel, designation, prix_achat_eur, created_at')
      .order('created_at', { ascending: false })
      .order('id', { ascending: false })
      .range(from, from + PAGE - 1)
    if (error) throw error
    rows.push(...(data || []))
    if (!data || data.length < PAGE) break
  }
  return rows
}
