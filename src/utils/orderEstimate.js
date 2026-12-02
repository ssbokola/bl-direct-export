/**
 * Estimation du coût d'un bon de commande avant de le passer.
 *
 * Pour chaque produit commandé : la MOYENNE de son prix d'achat en euros sur
 * ses derniers achats enregistrés (les lignes de `bl_lines`, alimentées à
 * chaque BL exporté), × la quantité. Le passage en FCFA (taux saisi à
 * l'écran) et les frais éventuels sont appliqués sur le total — voir
 * summarizeEstimate. Un produit jamais acheté via l'appli n'a pas de prix :
 * il reste dans la liste, signalé, et n'entre pas dans le total.
 */

// « Combien ça a coûté en moyenne » : les 3 derniers achats de chaque produit.
export const ESTIMATE_LAST_PURCHASES = 3

export function normalizeName(value) {
  return String(value || '')
    .toUpperCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

const mean = (values) => values.reduce((a, b) => a + b, 0) / values.length

/**
 * Regroupe les lignes d'historique par produit (code Médiciel quand il y en a
 * un, sinon le libellé) puis par BL. Un même BL enregistré deux fois — ça
 * arrive, voir HANDOFF — ne compte que pour UN achat : les lignes d'un même
 * BL et d'un même produit sont moyennées entre elles avant de l'être avec les
 * autres BL.
 *
 * rows : { bl_reference, code_mediciel, designation, prix_achat_eur, created_at }
 */
export function buildPurchaseHistory(rows, lastN = ESTIMATE_LAST_PURCHASES) {
  const products = new Map()
  for (const row of rows) {
    const price = Number(row.prix_achat_eur)
    if (!Number.isFinite(price) || price <= 0) continue
    const name = normalizeName(row.designation)
    if (!name) continue
    const code = row.code_mediciel ? String(row.code_mediciel).trim() : ''
    const key = code ? `C:${code}` : `N:${name}`

    let product = products.get(key)
    if (!product) {
      product = { key, code, label: String(row.designation).trim(), names: new Set(), purchases: new Map() }
      products.set(key, product)
    }
    product.names.add(name)

    const blKey = row.bl_reference || `?${row.created_at}`
    const purchase = product.purchases.get(blKey) || { date: row.created_at || '', prices: [] }
    purchase.prices.push(price)
    if ((row.created_at || '') > purchase.date) purchase.date = row.created_at
    product.purchases.set(blKey, purchase)
  }

  const list = []
  const byName = new Map()
  const byCode = new Map()
  for (const product of products.values()) {
    const purchases = [...product.purchases.values()]
      .map((p) => ({ date: p.date, price: mean(p.prices) }))
      .sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0))
      .slice(0, lastN)
    const entry = {
      key: product.key,
      code: product.code,
      name: product.label,
      purchases,
      avgPrice: mean(purchases.map((p) => p.price)),
      n: purchases.length,
      lastDate: purchases[0].date,
    }
    list.push(entry)
    for (const name of product.names) if (!byName.has(name)) byName.set(name, entry)
    if (product.code && !byCode.has(product.code)) byCode.set(product.code, entry)
  }
  return { list, byName, byCode }
}

/**
 * Chiffre chaque ligne du bon de commande. Le produit est retrouvé dans
 * l'historique par son code Médiciel (BC au format PDF Médiciel) ou par son
 * libellé IDENTIQUE (les BC Excel portent les noms Médiciel, les mêmes que
 * ceux enregistrés à chaque BL). Pas de libellé « proche » : sur un prix, un
 * rapprochement approximatif trompe (ALDACTAZINE boîte de 20 prise pour la
 * boîte de 30) — mieux vaut une ligne « sans historique » qu'un faux prix.
 *
 * orderLines : { code, designation, qtyCommandee } (voir orderParser.js)
 */
export function estimateOrder(orderLines, history) {
  return orderLines.map((line) => {
    const qty = Number(line.qtyCommandee) || 0
    const code = line.code ? String(line.code).trim() : ''
    const entry = (code && history.byCode.get(code)) || history.byName.get(normalizeName(line.designation)) || null
    return {
      designation: line.designation,
      qty,
      priceEur: entry ? entry.avgPrice : null,
      nPurchases: entry ? entry.n : 0,
      lastDate: entry ? entry.lastDate : null,
      totalEur: entry ? qty * entry.avgPrice : 0,
    }
  })
}

/** Totaux : euros → FCFA au taux saisi, et frais estimés en % du prix d'achat. */
export function summarizeEstimate(lines, { taux, fraisPct }) {
  const priced = lines.filter((l) => l.priceEur !== null)
  const totalEur = priced.reduce((sum, l) => sum + l.totalEur, 0)
  const totalFcfa = totalEur * taux
  const fraisFcfa = totalFcfa * (fraisPct / 100)
  return {
    totalLines: lines.length,
    pricedLines: priced.length,
    unknownLines: lines.length - priced.length,
    pricedUnits: priced.reduce((sum, l) => sum + l.qty, 0),
    totalUnits: lines.reduce((sum, l) => sum + l.qty, 0),
    totalEur,
    totalFcfa,
    fraisFcfa,
    totalWithFraisFcfa: totalFcfa + fraisFcfa,
  }
}
