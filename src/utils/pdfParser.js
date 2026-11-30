import * as pdfjsLib from 'pdfjs-dist'
import workerUrl from 'pdfjs-dist/build/pdf.worker.mjs?url'

pdfjsLib.GlobalWorkerOptions.workerSrc = workerUrl

/**
 * Parse a Direct Export delivery note PDF.
 *
 * Strategy: read the product table column by column (see parseProductTable).
 * Only when no table header is found (another, older layout) fall back to the
 * CIP anchor search: find all CIP code items, then for each one collect the
 * text items on the SAME Y line (tight tolerance) to its RIGHT.
 */
export async function parseBLPdf(file) {
  const arrayBuffer = await file.arrayBuffer()
  const pdf = await pdfjsLib.getDocument({ data: arrayBuffer }).promise

  // Collect all text items across all pages
  const allItems = []
  for (let i = 1; i <= pdf.numPages; i++) {
    const page = await pdf.getPage(i)
    const content = await page.getTextContent()
    for (const item of content.items) {
      if (!item.str || !item.str.trim()) continue
      allItems.push({
        str: item.str.trim(),
        x: Math.round(item.transform[4]),
        y: Math.round(item.transform[5]),
        w: Math.round(item.width || 0),
        page: i,
      })
    }
  }

  // Build full text for header extraction (group into lines)
  const textLines = buildTextLines(allItems, 2)
  const fullText = textLines.join('\n')

  // DEBUG: store for diagnostic + log lines with key headers
  if (typeof window !== 'undefined') window.__pdfDebugLines = textLines
  const headerLines = textLines.filter(l => /facture|commande|livraison|^N°/i.test(l))
  console.log('🔍 PDF header lines:', headerLines)

  const invoiceNumber = extractInvoiceNumber(fullText, allItems)
  const orderNumber = extractOrderNumber(fullText) || extractFieldByXY(allItems, /commande/i)
  const blNumber = extractBlNumber(fullText) || extractFieldByXY(allItems, /livraison/i)
  const headerCosts = parseHeaderCosts(fullText)
  const supplierNameGuess = guessSupplierName(textLines)

  const tableProducts = parseProductTable(allItems)
  if (tableProducts) {
    console.log(`🔍 PDF Debug: ${tableProducts.length} products read from the table`)
    return {
      invoiceNumber,
      orderNumber,
      blNumber,
      products: tableProducts,
      headerCosts,
      supplierNameGuess,
      // « Valeur marchandises » imprimée : pré-remplit le contrôle du total à
      // l'import, qui signale alors toute ligne manquée ou mal lue.
      printedTotalHt: extractGoodsValue(allItems),
    }
  }

  // Find all CIP/EAN anchor items (CIP13 3400xxx, EAN13, EAN12, or any 7-13 digit barcode)
  // Strategy: first look for single items, then try merging adjacent numeric items
  const headerNumbers = new Set([invoiceNumber, orderNumber, blNumber].filter(Boolean))

  const isCipCandidate = (clean) => /^\d{7,13}$/.test(clean)
  const isHeaderLine = (it) => {
    const nearbyLabels = allItems.filter(other =>
      other.page === it.page && Math.abs(other.y - it.y) <= 3 && other !== it
    )
    return nearbyLabels.some(n =>
      /facture|commande|client|échéance|colis|poids|Total\s+G/i.test(n.str)
    )
  }

  // Phase 1: single-item CIP codes (10-13 digits)
  const cipItems = allItems.filter(it => {
    const clean = it.str.replace(/\s/g, '')
    if (!/^\d{10,13}$/.test(clean)) return false
    if (headerNumbers.has(clean)) return false
    return !isHeaderLine(it)
  })

  // Phase 2: try merging adjacent numeric fragments (e.g. "37002213" + "00633")
  // This handles PDFs where pdf.js splits a barcode into 2 text items
  const cipCodes = new Set(cipItems.map(it => it.str.replace(/\s/g, '')))
  for (let i = 0; i < allItems.length - 1; i++) {
    const a = allItems[i], b = allItems[i + 1]
    if (a.page !== b.page) continue
    if (Math.abs(a.y - b.y) > 2) continue
    const merged = (a.str + b.str).replace(/\s/g, '')
    if (isCipCandidate(merged) && merged.length >= 10 && !cipCodes.has(merged)) {
      if (headerNumbers.has(merged)) continue
      // Create a synthetic CIP item at position of first fragment
      if (!isHeaderLine(a)) {
        cipItems.push({ str: merged, x: a.x, y: a.y, page: a.page, _merged: true })
        cipCodes.add(merged)
        console.log(`🔗 Merged CIP fragments: "${a.str}" + "${b.str}" → ${merged}`)
      }
    }
  }

  console.log(`🔍 CIP items found: ${cipItems.length}`, cipItems.map(it => it.str.replace(/\s/g, '')))

  // For each CIP, collect items on the same Y line
  const products = []
  for (const cipItem of cipItems) {
    const cipCode = cipItem.str.replace(/\s/g, '')

    // Collect all items at the same Y (tight tolerance ±2) on the same page
    const lineItems = allItems.filter(it =>
      it.page === cipItem.page &&
      Math.abs(it.y - cipItem.y) <= 2 &&
      it !== cipItem
    ).sort((a, b) => a.x - b.x)

    // Split items into: those to the RIGHT of CIP (designation + numbers)
    const rightItems = lineItems.filter(it => it.x > cipItem.x)
    const lineText = rightItems.map(it => it.str).join(' ')

    console.log(`CIP ${cipCode}: lineText="${lineText}"`)

    if (!lineText) continue

    // Parse the line text for designation + quantities + prices
    const parsed = parseProductLine(cipCode, lineText)
    if (parsed && parsed.qtyDelivered > 0) {
      products.push(parsed)
    }
  }

  console.log(`🔍 PDF Debug: ${products.length} products extracted`)

  return { invoiceNumber, orderNumber, blNumber, products, headerCosts, supplierNameGuess }
}

/* ------------------------------------------------------------------ *
 * Tableau des produits, lu par colonnes :
 *   CIP | Désignation | Etat | Qté Comm | Qté Livré | Prix U. € | Total € | Total CFA
 * Chaque valeur est rattachée à sa colonne par sa position sur la page — le
 * texte n'a plus à être "nettoyé" avant de retrouver les nombres. L'ancienne
 * lecture ligne de texte par ligne de texte ignorait en silence des lignes
 * livrées (12 sur 68 sur trois vraies factures) : un mot de l'en-tête de la
 * page 1 (« colis », « client »…) à la même hauteur, une mention « (N° » coupée
 * en fin de ligne qui effaçait quantités et prix, ou un code à 7 ou 14 chiffres.
 * ------------------------------------------------------------------ */

const centerX = (it) => it.x + it.w / 2
const AMOUNT_RE = /^\d{1,3}(?: ?\d{3})*[,.]\d{2,4}$/
const QTY_RE = /^\d{1,4}$/
// Écart maximal entre le centre d'une valeur et celui de son en-tête.
const COLUMN_TOLERANCE = 22

/** Positions des colonnes d'une page, ou null si elle n'a pas l'en-tête. */
function findTableColumns(pageItems) {
  const header = (re) => pageItems.find((it) => re.test(it.str))
  const livre = header(/^Livr[ée]$/i)
  const pu = header(/^Prix\s*U\.?/i)
  if (!livre || !pu) return null
  const comm = header(/^Comm$/i)
  const total = header(/^Total$/i)
  const cfa = header(/^Total\s+CFA$/i)
  const etat = header(/^Etat$/i)
  const cip = header(/^CIP$/i)
  const numeric = { livre: centerX(livre), pu: centerX(pu) }
  if (comm) numeric.comm = centerX(comm)
  if (total) numeric.total = centerX(total)
  if (cfa) numeric.cfa = centerX(cfa)
  const codeHeader = cip || { x: 45, w: 15 }
  return {
    headerY: pu.y,
    numeric,
    // La colonne des codes est calée à gauche de son en-tête, la désignation
    // commence juste après. Tout ce qui est plus à gauche n'est pas du tableau
    // (sur les factures de 2018, adresse et mentions légales y occupent la page).
    codeMinX: codeHeader.x - 45,
    codeMaxX: codeHeader.x + codeHeader.w + 12,
    designationMaxX: (etat ? etat.x : livre.x - 60) - 15,
  }
}

function groupRows(items, tolerance = 2) {
  const rows = []
  for (const it of [...items].sort((a, b) => b.y - a.y)) {
    const row = rows[rows.length - 1]
    if (row && Math.abs(row.y - it.y) <= tolerance) row.items.push(it)
    else rows.push({ y: it.y, items: [it] })
  }
  for (const row of rows) row.items.sort((a, b) => a.x - b.x)
  return rows
}

function nearestColumn(it, numeric) {
  let best = null
  for (const [name, x] of Object.entries(numeric)) {
    const distance = Math.abs(centerX(it) - x)
    if (distance <= COLUMN_TOLERANCE && (!best || distance < best.distance)) best = { name, distance }
  }
  return best?.name ?? null
}

function cleanTableDesignation(text) {
  return text
    // Tout ce qui suit est le lot, la péremption ou le code douanier. « N° » ou
    // « No » entier : « (NOURRISSON) » ou « (NOISETTE) » font partie du nom.
    .replace(/\(\s*(?:N\s*°|No\b|SH\b).*$/i, '')
    .replace(/\bN[°o]\s*Lot\b.*$/i, '')
    .replace(/\(F\)/gi, '')
    .replace(/\b(RELIQ|MLABO|NSFPL|Quota|voir\s+gen\.?)\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[\s.,|_]+/, '')
    .replace(/[\s*(—_-]+$/, '')
    .trim()
}

/**
 * Lignes livrées (quantité livrée > 0) du tableau, ou null si aucune page ne
 * porte l'en-tête attendu. Une page sans en-tête qui suit une page avec
 * en-tête garde les mêmes colonnes. Exportée pour les tests.
 */
export function parseProductTable(allItems) {
  const products = []
  let columns = null
  let found = false

  for (const [page, pageItems] of logicalPages(allItems).entries()) {
    const own = findTableColumns(pageItems)
    if (own) { columns = own; found = true }
    if (!columns) continue
    const body = pageItems.filter((it) => it.x >= columns.codeMinX && (!own || it.y < own.headerY - 2))

    for (const row of groupRows(body)) {
      const cells = {}
      for (const it of row.items) {
        if (it.x < columns.designationMaxX) continue
        const column = nearestColumn(it, columns.numeric)
        if (column) cells[column] = cells[column] ? `${cells[column]} ${it.str}` : it.str
      }
      if (!QTY_RE.test(cells.livre || '') || !AMOUNT_RE.test(cells.pu || '')) continue
      const qtyDelivered = parseInt(cells.livre, 10)
      if (qtyDelivered <= 0) continue

      const code = row.items.filter((it) => it.x < columns.codeMaxX).map((it) => it.str).join('').replace(/\s/g, '')
      const designationText = row.items
        .filter((it) => it.x >= columns.codeMaxX && it.x < columns.designationMaxX)
        .map((it) => it.str)
        .join(' ')
      const designation = cleanTableDesignation(designationText)
      if (!code && !designation) continue

      const priceEur = Math.round(parseEurNum(cells.pu) * 10000) / 10000
      const printedTotal = AMOUNT_RE.test(cells.total || '') ? parseEurNum(cells.total.replace(/ /g, '')) : null
      const computed = Math.round(qtyDelivered * priceEur * 100) / 100
      // Quantité × prix doit redonner le total imprimé : sinon la ligne est signalée.
      const consistent = printedTotal !== null && Math.abs(printedTotal - computed) <= 0.02

      const rowText = row.items.map((it) => it.str).join(' ')
      const status = (rowText.match(/(RELIQ|MLABO|NSFPL|Quota|voir\s+gen)/i) || [])[1]

      products.push({
        // Sans code lisible : préfixe "OCR-", jamais mémorisé (voir rememberMatch).
        cip: code || `OCR-${page + 1}-${row.y}`,
        designation: designation || code,
        rawDesignation: designation || code,
        etat: !consistent ? 'A VERIFIER' : status ? status.toUpperCase().replace(/VOIR\s+GEN/, 'VOIR GEN.') : 'OK',
        qtyOrdered: QTY_RE.test(cells.comm || '') ? parseInt(cells.comm, 10) || qtyDelivered : qtyDelivered,
        qtyDelivered,
        priceEur,
        totalEur: printedTotal ?? computed,
        totalCfa: parseInt((cells.cfa || '').replace(/\D/g, ''), 10) || 0,
        hasPrintedTotal: printedTotal !== null,
        page,
      })
    }
  }

  if (!found) return null

  // À un saut de page, Direct Export imprime parfois la dernière ligne deux
  // fois : en bas de page sans son total, puis complète en haut de la suivante.
  // Seule cette copie-là est écartée (la ligne lue juste après, page suivante) ;
  // toute autre ligne sans total est gardée, signalée « à vérifier » — la même
  // référence figure souvent deux fois sur une facture.
  const sameLine = (a, b) => a.cip === b.cip && a.qtyDelivered === b.qtyDelivered && a.priceEur === b.priceEur
  return products
    .filter((p, i) => {
      if (p.hasPrintedTotal) return true
      const next = products[i + 1]
      return !(next && next.hasPrintedTotal && next.page === p.page + 1 && sameLine(p, next))
    })
    .map((p) => {
      const line = { ...p }
      delete line.hasPrintedTotal
      delete line.page
      return line
    })
}

/**
 * Pages logiques : les factures de 2018 impriment parfois deux pages côte à côte
 * sur une feuille, chacune avec son en-tête « CIP ». Sans ce découpage, un seul
 * des deux tableaux de la feuille serait lu.
 */
function logicalPages(allItems) {
  const pageNumbers = [...new Set(allItems.map((it) => it.page))].sort((a, b) => a - b)
  return pageNumbers.flatMap((page) => {
    const items = allItems.filter((it) => it.page === page)
    const cuts = items.filter((it) => /^CIP$/i.test(it.str)).map((it) => it.x - 45).sort((a, b) => a - b).slice(1)
    const bounds = [-Infinity, ...cuts, Infinity]
    return bounds.slice(1).map((max, i) => items.filter((it) => it.x >= bounds[i] && it.x < max))
  })
}

/** « Valeur marchandises » imprimée (à défaut « Total Général »), ou null. */
function extractGoodsValue(allItems) {
  for (const label of [/Valeur\s+marchandises/i, /Total\s+G[ée]n[ée]ral/i]) {
    const amounts = []
    for (const anchor of allItems.filter((it) => label.test(it.str))) {
      const right = allItems
        .filter((it) => it.page === anchor.page && Math.abs(it.y - anchor.y) <= 3 && it.x > anchor.x)
        .sort((a, b) => a.x - b.x)
      // Le montant va jusqu'au premier « € » (milliers parfois séparés en 2
      // morceaux), sans déborder sur le libellé de frais imprimé à côté.
      let text = anchor.str.replace(label, '')
      for (const it of right) {
        if (text.includes('€') || /Frais|Emballage/i.test(it.str)) break
        text += it.str
      }
      const m = text.split('€')[0].replace(/\s/g, '').match(/(\d+[,.]\d{2})$/)
      if (m) amounts.push(parseEurNum(m[1]))
    }
    // Un PDF peut regrouper plusieurs factures : toutes leurs lignes sont lues,
    // leurs valeurs s'additionnent.
    if (amounts.length) return Math.round(amounts.reduce((a, b) => a + b, 0) * 100) / 100
  }
  return null
}

/**
 * Devine le nom du fournisseur "Direct Export" — best-effort, jamais
 * bloquant : ce chemin n'a aujourd'hui aucun vrai nom (contrairement à
 * "Officine France", où le scan porte déjà l'en-tête du tiers). Repli sur
 * la saisie manuelle si rien de fiable n'est trouvé — voir Step1Import.jsx.
 * Heuristique : la première ligne de texte en haut de page qui n'est ni un
 * mot-clé de document (FACTURE/COMMANDE/CLIENT…) ni purement numérique.
 */
function guessSupplierName(textLines) {
  const skip = /facture|commande|client|livraison|bon\s+de|adresse|siret|tva|r[ée]f[ée]rence|page\s+\d/i
  for (const line of textLines.slice(0, 8)) {
    const trimmed = line.trim()
    if (trimmed.length < 3 || trimmed.length > 60) continue
    if (skip.test(trimmed)) continue
    if (/^\d+$/.test(trimmed)) continue
    const letterCount = (trimmed.match(/[A-Za-zÀ-ÿ]/g) || []).length
    if (letterCount < 3) continue
    return trimmed
  }
  return ''
}

/**
 * Group text items into lines by Y proximity (for header extraction only).
 */
function buildTextLines(items, yTolerance) {
  if (!items.length) return []
  const sorted = [...items].sort((a, b) => b.y - a.y || a.x - b.x)
  const lines = []
  let currentLineItems = [sorted[0]]
  let currentY = sorted[0].y

  for (let i = 1; i < sorted.length; i++) {
    if (Math.abs(sorted[i].y - currentY) <= yTolerance) {
      currentLineItems.push(sorted[i])
    } else {
      currentLineItems.sort((a, b) => a.x - b.x)
      lines.push(currentLineItems.map(it => it.str).join(' '))
      currentLineItems = [sorted[i]]
      currentY = sorted[i].y
    }
  }
  if (currentLineItems.length) {
    currentLineItems.sort((a, b) => a.x - b.x)
    lines.push(currentLineItems.map(it => it.str).join(' '))
  }
  return lines
}

function extractInvoiceNumber(text, allItems) {
  // Try regex on full text first
  const m = text.match(/N[°o]\s*(?:DE\s+)?FACTURE\s*[:\s]*(\d{3,})/i)
    || text.match(/Facture\s+N[°o]\s*[:\s]*(\d{3,})/i)
    || text.match(/FACTURE\s*[:\s]+([A-Z]*\d{3,})/i)
    || text.match(/facture\s+(\d{3,})/i)
  if (m) return m[1].trim()

  // Fallback: find "FACTURE" item and look for nearest number to the right on same Y
  if (allItems) {
    for (const item of allItems) {
      if (/facture/i.test(item.str)) {
        const candidates = allItems.filter(it =>
          Math.abs(it.y - item.y) <= 3 &&
          it.x > item.x &&
          /^\d{3,}$/.test(it.str.trim())
        ).sort((a, b) => a.x - b.x)
        if (candidates.length > 0) {
          console.log(`🔍 Found invoice number via XY: "${candidates[0].str}" near "${item.str}"`)
          return candidates[0].str.trim()
        }
      }
    }
  }
  return ''
}

function extractOrderNumber(text) {
  const m = text.match(/N[°o]\s*(?:DE\s+)?COMMANDE\s*[:\s]*(\d{3,})/i)
    || text.match(/Commande\s+N[°o]\s*(\d{3,})/i)
  return m ? m[1].trim() : ''
}

function extractBlNumber(text) {
  const m = text.match(/N[°o]\s*(?:DE\s+)?(?:BL|B\.L\.?|BON\s+(?:DE\s+)?LIVRAISON)\s*[:\s]*(\d{3,})/i)
    || text.match(/(?:BL|B\.L\.?|Bon\s+(?:de\s+)?livraison)\s+N[°o]\s*[:\s]*(\d{3,})/i)
    || text.match(/(?:BL|B\.L\.?)\s*[:\s]+(\d{3,})/i)
  return m ? m[1].trim() : ''
}

/**
 * Generic helper: find a label item and return the nearest number to its right.
 */
function extractFieldByXY(allItems, labelPattern) {
  for (const item of allItems) {
    if (labelPattern.test(item.str)) {
      const candidates = allItems.filter(it =>
        Math.abs(it.y - item.y) <= 3 &&
        it.x > item.x &&
        /^\d{3,}$/.test(it.str.trim())
      ).sort((a, b) => a.x - b.x)
      if (candidates.length > 0) return candidates[0].str.trim()
    }
  }
  return ''
}

function parseEurNum(str) {
  const c = str.trim().replace(/\s/g, '').replace(/[|[\]{}'"!$€]/g, '')
  if (/^\d+(,\d+)$/.test(c)) return parseFloat(c.replace(',', '.'))
  if (/^\d+(\.\d+)?$/.test(c)) return parseFloat(c)
  const f = parseFloat(c.replace(',', '.'))
  return isNaN(f) ? 0 : f
}

function parseHeaderCostValue(text, label) {
  const m = text.match(label)
  if (!m) return 0
  const after = text.substring(m.index + m[0].length).trim()
  const numM = after.match(/^(\d[\d\s]*[,.]\d{2})\s*€?/)
    || after.match(/^(\d+)\s*€/)
  if (!numM) return 0
  let raw = numM[1].replace(/\s/g, '')
  if (/^\d{4,}$/.test(raw) && !raw.includes(',') && !raw.includes('.')) {
    raw = raw.slice(0, -2) + '.' + raw.slice(-2)
  }
  return parseEurNum(raw)
}

function parseHeaderCosts(fullText) {
  const cleaned = fullText.replace(/\|/g, ' ')
  const fraisPort = parseHeaderCostValue(cleaned, /Frais\s+de\s+Port\s+/i)
  let fraisEmballage = parseHeaderCostValue(cleaned, /Frais\s+d['']?\s*emballage\s+/i)
  fraisEmballage += parseHeaderCostValue(cleaned, /Emballage\s+Isotherme\s+/i)
  const fraisAnnexes = parseHeaderCostValue(cleaned, /Frais\s+Annexes\s+/i)
  const valeurMarchandises = parseHeaderCostValue(cleaned, /Valeur\s+marchandises\s+/i)
  return { fraisPort, fraisEmballage, fraisAnnexes, valeurMarchandises }
}

/**
 * Parse a product line: extract designation + qty + price + total.
 * Uses qty × price ≈ total validation.
 */
function parseProductLine(cipCode, text) {
  let cleaned = text

  // Remove SH codes, lot info, dates, N° annotations
  cleaned = cleaned.replace(/\(SH\s*:?\s*\d{6,}\)/gi, '')
  cleaned = cleaned.replace(/SH\s*:\s*\d{6,}/gi, '')
  cleaned = cleaned.replace(/\(F\)/gi, '')
  cleaned = cleaned.replace(/N[°o]?\s*Lot\b/gi, '')
  cleaned = cleaned.replace(/\d{2}\/\d{2}\/\d{4}/g, '')
  cleaned = cleaned.replace(/\(N°[^)]*\)/g, '')
  cleaned = cleaned.replace(/\(N°.*$/g, '')

  // Remove alphanumeric lot-like codes
  cleaned = cleaned.replace(/\b[A-Z0-9]{5,}\b/g, (m) => {
    if (/\d/.test(m) && /[A-Z]/.test(m)) {
      if (/^\d+MG$|^\d+ML$|^\d+G$|^\d+CPR$|^\d+MCG$|^\d+SACH$/i.test(m)) return m
      if (/^[A-Z]+\d{1,3}$/.test(m)) return m
      if (/^[A-Z]{2,}$/.test(m)) return m
      if (/^B\d+$|^BT\d+$|^T\d+$/i.test(m)) return m
      const digitRatio = (m.match(/\d/g) || []).length / m.length
      if (digitRatio > 0.5) return ''
      return m
    }
    return m
  })

  cleaned = cleaned.replace(/[|]/g, ' ')
  cleaned = cleaned.replace(/(^|\s)O(\s|$)/g, '$10$2')

  // Detect status keywords
  let status = ''
  const statusKeywords = ['RELIQ', 'MLABO', 'NSFPL', 'Quota', 'voir gen']
  for (const kw of statusKeywords) {
    const re = new RegExp(`\\b${kw.replace('.', '\\.')}\\b`, 'i')
    if (re.test(cleaned)) {
      status = kw.toUpperCase().replace('VOIR GEN', 'VOIR GEN.')
      break
    }
  }

  cleaned = cleaned.replace(/\b(RELIQ|MLABO|NSFPL|Quota|voir\s+gen\.?)\b/gi, ' ')
  cleaned = cleaned.replace(/\b\d{2}R?\d{0,2}J\b/gi, ' ')
  cleaned = cleaned.replace(/\s+/g, ' ').trim()

  // Tokenize and find numeric tokens
  const tokens = cleaned.split(/\s+/)
  const numericTokens = []

  for (let j = 0; j < tokens.length; j++) {
    const tok = tokens[j].replace(/[€*_—()]/g, '').trim()
    if (!tok) continue
    if (/^\d{1,6}([,.]\d{1,4})?$/.test(tok)) {
      numericTokens.push({
        val: parseEurNum(tok),
        idx: j,
        raw: tok,
        isDecimal: tok.includes(',') || tok.includes('.'),
      })
    }
  }

  // Filter merged thousands (e.g. "1" "234" → skip 1234)
  const workNums = []
  for (let k = 0; k < numericTokens.length; k++) {
    const nt = numericTokens[k]
    if (k < numericTokens.length - 1) {
      const next = numericTokens[k + 1]
      if (!nt.isDecimal && !next.isDecimal &&
          nt.val >= 1 && nt.val <= 999 &&
          next.raw.length === 3 &&
          next.idx === nt.idx + 1) {
        const merged = nt.val * 1000 + next.val
        if (merged > 500) { k++; continue }
      }
    }
    workNums.push(nt)
  }

  // Also consider comma-fixed interpretations
  const expanded = []
  for (const fn of workNums) {
    if (!fn.isDecimal && fn.raw.length >= 3 && fn.raw.length <= 5) {
      const commaFixed = parseInt(fn.raw.slice(0, -2)) + parseInt(fn.raw.slice(-2)) / 100
      if (commaFixed >= 1.0 && commaFixed <= 999.99) {
        expanded.push({ val: commaFixed, idx: fn.idx, raw: fn.raw, isDecimal: true, isCommaFixed: true })
      }
    }
    expanded.push(fn)
  }

  if (workNums.length < 2) return null

  // Find best qty × price ≈ total triplet
  let qtyComm = 0, qtyLivre = 0, prixUnit = 0, totalEur = 0
  let bestError = Infinity, bestQtyIdx = -1, bestRightScore = -1

  for (let qi = 0; qi < expanded.length; qi++) {
    const candQty = expanded[qi]
    if (candQty.val !== Math.round(candQty.val) || candQty.val < 1 || candQty.val > 999) continue
    if (candQty.isCommaFixed) continue

    for (let pi = qi + 1; pi < expanded.length; pi++) {
      const candPrix = expanded[pi]
      if (candPrix.idx <= candQty.idx && !candPrix.isCommaFixed) continue
      if (candPrix.idx === candQty.idx) continue

      for (let ti = pi + 1; ti < expanded.length; ti++) {
        const candTotal = expanded[ti]
        if (candTotal.idx <= candPrix.idx && !candTotal.isCommaFixed) continue
        if (candTotal.idx === candPrix.idx || candTotal.idx === candQty.idx) continue

        const comp = candQty.val * candPrix.val
        const tol = Math.max(candTotal.val * 0.10, 0.5)
        const error = Math.abs(comp - candTotal.val)
        if (error <= tol) {
          const rightScore = candQty.idx + candPrix.idx + candTotal.idx
          if (error < bestError - 0.01 || (error <= bestError + 0.01 && rightScore > bestRightScore)) {
            bestError = error
            qtyLivre = candQty.val
            prixUnit = candPrix.val
            totalEur = candTotal.val
            bestQtyIdx = qi
            bestRightScore = rightScore
          }
        }
      }
    }
  }

  // Try to find qtyComm right before qtyLivre
  if (bestError < Infinity && bestQtyIdx > 0) {
    const prev = expanded[bestQtyIdx - 1]
    if (prev && prev.val === Math.round(prev.val) && prev.val >= 1 && prev.val <= 999 && !prev.isCommaFixed) {
      qtyComm = prev.val
    } else {
      qtyComm = qtyLivre
    }
  } else if (bestError < Infinity) {
    qtyComm = qtyLivre
  }

  // Fallback: infer qty from total/price ratio
  if (bestError === Infinity) {
    for (let pi = expanded.length - 1; pi >= 1; pi--) {
      const candPrix = expanded[pi]
      if (!candPrix.isDecimal || candPrix.val <= 0) continue
      for (let ti = pi + 1; ti < expanded.length; ti++) {
        const candTotal = expanded[ti]
        if (candTotal.idx < candPrix.idx && !candTotal.isCommaFixed) continue
        if (candTotal.idx === candPrix.idx) continue
        const ratio = candTotal.val / candPrix.val
        const roundedQty = Math.round(ratio)
        if (roundedQty >= 1 && roundedQty <= 999 && Math.abs(ratio - roundedQty) < 0.05) {
          qtyLivre = roundedQty
          prixUnit = candPrix.val
          totalEur = candTotal.val
          qtyComm = qtyLivre
          bestError = 0
          break
        }
      }
      if (bestError < Infinity) break
    }
  }

  if (bestError === Infinity) return null
  if (qtyLivre === 0) return null

  // Extract designation: everything before the first qty token
  let designationEndIdx = tokens.length
  if (bestQtyIdx >= 0) {
    const qtyTokenIdx = expanded[bestQtyIdx].idx
    if (bestQtyIdx > 0) {
      const prev = expanded[bestQtyIdx - 1]
      if (prev && prev.val === Math.round(prev.val) && prev.val >= 1 && prev.val <= 999 && !prev.isCommaFixed) {
        designationEndIdx = prev.idx
      } else {
        designationEndIdx = qtyTokenIdx
      }
    } else {
      designationEndIdx = qtyTokenIdx
    }
  }

  let designation = tokens.slice(0, designationEndIdx).join(' ').trim()
  // Clean up
  designation = designation.replace(/[*]+\s*$/g, '').trim()
  designation = designation.replace(/^\s*[.,|_]\s*/, '').trim()
  designation = designation.replace(/\s*[—_]\s*$/g, '').trim()
  designation = designation.replace(/\s+\d{2}\/\d{2}\s*$/g, '').trim()
  designation = designation.replace(/\s+0\s*$/g, '').trim()
  designation = designation.replace(/\s*\(\s*$/g, '').trim()
  designation = designation.replace(/\s*\)\s*$/g, '').trim()
  designation = designation.replace(/\s+[-–]\s*$/g, '').trim()
  designation = designation.replace(/\s+SH\s*$/gi, '').trim()

  if (!designation || designation.length < 3) return null

  // Must contain at least 2 letters
  const letterCount = (designation.match(/[A-Za-zÀ-ÿ]/g) || []).length
  if (letterCount < 2) return null

  // Find Total CFA (big number after totalEur)
  let totalCfa = 0
  const totalEurIdx = expanded.find(e => e.val === totalEur)?.idx || 0
  for (const nt of workNums) {
    if (nt.idx > totalEurIdx && nt.val > totalEur * 500) {
      totalCfa = nt.val
      break
    }
  }

  return {
    cip: cipCode,
    designation,
    rawDesignation: designation,
    etat: status || 'OK',
    qtyOrdered: qtyComm || qtyLivre,
    qtyDelivered: qtyLivre,
    priceEur: Math.round(prixUnit * 10000) / 10000,
    totalEur: Math.round(totalEur * 100) / 100,
    totalCfa,
  }
}
