import { supabase } from './supabaseClient.js'
import {
  buildClaimRow,
  buildConfusionRows,
  buildEventRows,
  dedupeBlLines,
  dedupeProducts,
  dedupeRecentBls,
  newUuid,
} from './reclamations.js'

/**
 * Accès Supabase des réclamations fournisseur. Toutes les fonctions lèvent
 * une Error au message lisible (français simple) si Supabase n'est pas
 * configuré ou si la requête échoue : l'écran n'a qu'à afficher `err.message`.
 *
 * Tables en ÉCRITURE SEULE PAR AJOUT (voir supabase-setup-reclamations.sql) :
 * on n'envoie jamais update/delete — l'état d'une réclamation change en
 * ajoutant un événement (`addEvent`), jamais en modifiant la ligne.
 */

const PAGE = 1000

function client() {
  if (!supabase) {
    throw new Error('La mémoire d’équipe n’est pas configurée (voir .env) : les réclamations sont indisponibles.')
  }
  return supabase
}

const ERREURS_RESEAU = /failed to fetch|fetch failed|networkerror|load failed|network request failed|timeout/i

/** Traduit une erreur Supabase/réseau en message compréhensible. */
function erreurLisible(action, err) {
  const brut = String(err?.message || err || '')
  let message
  if (ERREURS_RESEAU.test(brut)) {
    message = 'Le serveur ne répond pas (connexion coupée ou base en pause). Réessayez dans un instant.'
  } else if (err?.code === '23514') {
    message = `${action} : une valeur a été refusée par la base (quantité, prix ou texte trop long).`
  } else if (err?.code === '23503') {
    message = `${action} : la réclamation concernée n’existe pas.`
  } else if (err?.code === '42501') {
    message = `${action} : la base refuse cette opération.`
  } else if (err?.code === '42P01' || err?.code === 'PGRST205') {
    message = `${action} : la table des réclamations n’existe pas encore dans la base.`
  } else {
    message = `${action} : ${brut || 'erreur inconnue'}`
  }
  return new Error(message, { cause: err })
}

/** Exécute `fn(db)` en convertissant toute erreur en message lisible. */
async function executer(action, fn) {
  const db = client()
  try {
    return await fn(db)
  } catch (err) {
    throw erreurLisible(action, err)
  }
}

/**
 * Lit toutes les lignes d'une requête par pages de 1 000 (limite d'une
 * requête Supabase). `fabrique()` recrée la requête à chaque page : un
 * constructeur de requête ne se rejoue pas. `arreter(lignes)` permet de
 * s'arrêter plus tôt quand on en a assez.
 */
async function lireTout(fabrique, { arreter, maxPages = 100 } = {}) {
  const lignes = []
  for (let page = 0; page < maxPages; page += 1) {
    const from = page * PAGE
    const { data, error } = await fabrique().range(from, from + PAGE - 1)
    if (error) throw error
    lignes.push(...(data || []))
    if (!data || data.length < PAGE) break
    if (arreter && arreter(lignes)) break
  }
  return lignes
}

/**
 * Toutes les réclamations avec leur état courant (vue `reclamations_suivi`).
 * Le tri sur `id` en second est indispensable : plusieurs réclamations
 * partagent la même date, sans lui la pagination pourrait sauter ou doubler
 * des lignes. On dédoublonne quand même sur l'id : une réclamation saisie
 * pendant la lecture décale les pages d'une ligne.
 */
export async function fetchReclamations() {
  return executer('Impossible de lire les réclamations', async (db) => {
    const lignes = await lireTout(() =>
      db
        .from('reclamations_suivi')
        .select('*')
        .order('date_constat', { ascending: false })
        .order('id', { ascending: false }),
    )
    const parId = new Map()
    for (const l of lignes) if (!parId.has(l.id)) parId.set(l.id, l)
    return [...parId.values()]
  })
}

/** Insère UNE réclamation et renvoie la ligne insérée. */
export async function createReclamation(input) {
  const { row, errors } = buildClaimRow(input, { requireType: true })
  if (errors.length) throw new Error(errors.join(' '))
  return executer('Impossible d’enregistrer la réclamation', async (db) => {
    const { data, error } = await db.from('reclamations').insert(row).select().single()
    if (error) throw error
    return data
  })
}

/**
 * Confusion de produit : les DEUX lignes dans UN SEUL appel insert (une seule
 * requête = une seule transaction : jamais une moitié sans l'autre), liées
 * par le même `groupe_confusion`. Renvoie [ligne facturée, ligne reçue].
 */
export async function createConfusion({ facture, livre, common } = {}) {
  const { rows, errors } = buildConfusionRows({ facture, livre, common }, newUuid())
  if (errors.length) throw new Error(errors.join(' '))
  return executer('Impossible d’enregistrer la confusion de produit', async (db) => {
    const { data, error } = await db.from('reclamations').insert(rows).select()
    if (error) throw error
    // L'ordre de retour n'est pas garanti : on le rétablit par le type.
    const facturee = (data || []).find((r) => r.type === 'facture_non_livre')
    const recue = (data || []).find((r) => r.type === 'livre_non_facture')
    return [facturee, recue]
  })
}

/**
 * Ajoute un événement (relance, confirme, regle, annule) à une ou plusieurs
 * réclamations, en un seul appel insert. `reclamationIds` : un id ou un
 * tableau d'ids.
 */
export async function addEvent(reclamationIds, { event, bl_reference, quantite, note, saisi_par } = {}) {
  const { rows, errors } = buildEventRows(reclamationIds, { event, bl_reference, quantite, note, saisi_par })
  if (errors.length) throw new Error(errors.join(' '))
  return executer('Impossible d’enregistrer cette action', async (db) => {
    const { data, error } = await db.from('reclamation_events').insert(rows).select()
    if (error) throw error
    return data || []
  })
}

/**
 * Les BL les plus récents, un par couple (n° de BL, fournisseur), lus dans
 * `bl_lines` (une ligne par produit : il faut lire assez de lignes pour
 * couvrir `limit` BL, puis dédoublonner ici).
 */
export async function fetchRecentBls(limit = 60) {
  return executer('Impossible de lire les derniers bons de livraison', async (db) => {
    const lignes = await lireTout(
      () =>
        db
          .from('bl_lines')
          .select('bl_reference, supplier_name, created_at')
          .order('created_at', { ascending: false })
          .order('id', { ascending: false }),
      { arreter: (lues) => dedupeRecentBls(lues, limit).length >= limit, maxPages: 30 },
    )
    return dedupeRecentBls(lignes, limit)
  })
}

/** Les lignes d'un BL (pour cliquer le produit concerné au lieu de le retaper). */
export async function fetchBlLines(blReference, supplierName) {
  const ref = String(blReference ?? '').trim()
  if (!ref) return []
  const fournisseur = String(supplierName ?? '').trim()
  return executer('Impossible de lire les lignes de ce bon de livraison', async (db) => {
    const lignes = await lireTout(
      () => {
        let q = db
          .from('bl_lines')
          .select('designation, code_mediciel, cip, qty_livree, prix_achat_eur')
          .eq('bl_reference', ref)
        if (fournisseur) q = q.eq('supplier_name', fournisseur)
        return q.order('id', { ascending: true })
      },
      { maxPages: 5 },
    )
    return dedupeBlLines(lignes)
  })
}

// ILIKE : % _ et \ ont un sens spécial, on les neutralise pour que
// « 50% » ou « B_8 » cherchent ce que la personne a tapé.
const echapperLike = (s) => s.replace(/[\\%_]/g, (c) => `\\${c}`)

/**
 * Cherche un produit déjà acheté (désignation). Plusieurs mots = tous doivent
 * s'y trouver (« doliprane 1000 » trouve « DOLIPRANE CPR 1000 MG »). Le plus
 * récent d'abord, donc le prix proposé est le dernier prix connu. Moins de 2
 * caractères : pas de requête.
 */
export async function searchProducts(query) {
  const texte = String(query ?? '').trim()
  if (texte.length < 2) return []
  const mots = texte.split(/\s+/)
  return executer('Impossible de chercher ce produit', async (db) => {
    let q = db
      .from('bl_lines')
      .select('designation, code_mediciel, cip, prix_achat_eur, created_at')
    for (const mot of mots) q = q.ilike('designation', `%${echapperLike(mot)}%`)
    // 300 lignes brutes : un même produit revient à chaque BL, il en faut
    // beaucoup pour obtenir 15 produits différents après dédoublonnage.
    const { data, error } = await q
      .order('created_at', { ascending: false })
      .order('id', { ascending: false })
      .limit(300)
    if (error) throw error
    return dedupeProducts(data, 15)
  })
}

/** Les fournisseurs connus : ceux des BL (fiabilité) + ceux déjà réclamés, triés. */
export async function fetchSupplierNames() {
  return executer('Impossible de lire la liste des fournisseurs', async (db) => {
    const [fiabilite, reclames] = await Promise.all([
      lireTout(() => db.from('supplier_reliability').select('supplier_name').order('supplier_name', { ascending: true })),
      lireTout(() =>
        db
          .from('reclamations')
          .select('supplier_name')
          .order('supplier_name', { ascending: true })
          .order('id', { ascending: true }),
      ),
    ])
    const noms = new Set()
    for (const l of [...fiabilite, ...reclames]) {
      const nom = String(l.supplier_name ?? '').trim()
      if (nom) noms.add(nom)
    }
    return [...noms].sort((a, b) => a.localeCompare(b, 'fr', { sensitivity: 'base' }))
  })
}
