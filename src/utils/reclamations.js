/**
 * Logique PURE des réclamations fournisseur (étape 1) : libellés, délais,
 * urgence, synthèse, message WhatsApp, nettoyage et validation des saisies.
 *
 * Aucun import de React ni de supabaseClient : ce fichier doit rester
 * importable par Node tel quel (tests `node --test`) et par csvGenerator.js.
 * L'accès à la base est dans reclamationsApi.js.
 *
 * Rappel du modèle : deux types seulement. Une « confusion » de produit =
 * DEUX lignes liées par le même `groupe_confusion` (le produit facturé non
 * livré + le produit reçu à la place, livré non facturé).
 */

export const TYPE_LABELS = {
  facture_non_livre: 'Facturé non livré',
  livre_non_facture: 'Livré non facturé',
}

export const TYPE_HINTS = {
  facture_non_livre: 'Sur la facture, mais pas reçu',
  livre_non_facture: 'Reçu, mais pas sur la facture',
}

export const STATUT_LABELS = {
  ouverte: 'Ouverte',
  a_verifier: 'À vérifier',
  reglee: 'Réglée',
  annulee: 'Annulée',
}

// Après 30 jours on relance ; après 60 jours il faut trancher (déduire le
// montant de la facture suivante, ou mettre en stock) — l'automatisation de
// ces décisions est l'étape 3, ici ce ne sont que des seuils d'affichage.
export const DELAI_RELANCE_JOURS = 30
export const DELAI_DECISION_JOURS = 60

// Les seuls événements que la base accepte (contrainte reclamation_events_
// event_valide). L'étape 3 en ajoutera ('deduit', 'mis_en_stock').
export const EVENT_TYPES = ['relance', 'confirme', 'regle', 'annule']

// Mêmes bornes que les contraintes CHECK de supabase-setup-reclamations.sql :
// on refuse ici avec un message clair plutôt que de laisser Postgres répondre
// par une erreur technique.
export const LIMITES = {
  supplier_name: 200,
  bl_reference: 200,
  designation: 300,
  saisi_par: 100,
  note: 1000,
  quantite: 100000,
}

const MS_PAR_JOUR = 86400000

/* ------------------------------------------------------------------ */
/* Dates                                                               */
/* ------------------------------------------------------------------ */

function ymdValide(y, m, d) {
  const t = new Date(Date.UTC(y, m - 1, d))
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d
}

/**
 * Jour calendaire { y, m, d } d'une date, ou null si illisible.
 * - 'YYYY-MM-DD' (colonne `date`) : lue telle quelle, SANS passer par
 *   `new Date()` (qui l'interprète en UTC et décale le jour selon le fuseau).
 * - ISO avec heure (colonne `timestamptz`) : jour local de l'instant.
 * - objet Date : jour local.
 */
function jourCalendaire(valeur) {
  if (valeur instanceof Date) {
    if (Number.isNaN(valeur.getTime())) return null
    return { y: valeur.getFullYear(), m: valeur.getMonth() + 1, d: valeur.getDate() }
  }
  if (typeof valeur !== 'string') return null
  const s = valeur.trim()
  const seule = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s)
  if (seule) {
    const y = Number(seule[1])
    const m = Number(seule[2])
    const d = Number(seule[3])
    return ymdValide(y, m, d) ? { y, m, d } : null
  }
  if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(s)) {
    // Postgres peut écrire le fuseau « +00 » (sans minutes) : on le complète.
    const iso = s.replace(' ', 'T').replace(/([+-]\d{2})$/, '$1:00')
    const t = new Date(iso)
    if (Number.isNaN(t.getTime())) return null
    return { y: t.getFullYear(), m: t.getMonth() + 1, d: t.getDate() }
  }
  return null
}

// Numéro du jour (entier) : Date.UTC ne connaît pas l'heure d'été, donc la
// différence de deux numéros est toujours un nombre entier de jours.
function numeroJour(j) {
  return Math.round(Date.UTC(j.y, j.m - 1, j.d) / MS_PAR_JOUR)
}

/**
 * Nombre de jours calendaires écoulés depuis `dateStr` (≥ 0). 0 si la date
 * est dans le futur ou illisible : une saisie bancale ne doit jamais créer
 * une alerte « il y a -3 jours » ni faire planter l'écran.
 */
export function daysSince(dateStr, today = new Date()) {
  const depuis = jourCalendaire(dateStr)
  if (!depuis) return 0
  const jusqua = jourCalendaire(today) || jourCalendaire(new Date())
  const diff = numeroJour(jusqua) - numeroJour(depuis)
  return diff > 0 ? diff : 0
}

/** 'jj/mm/aaaa' (chaîne vide si la date est illisible). */
export function formatDateFr(dateStr) {
  const j = jourCalendaire(dateStr)
  if (!j) return ''
  return `${String(j.d).padStart(2, '0')}/${String(j.m).padStart(2, '0')}/${j.y}`
}

/* ------------------------------------------------------------------ */
/* État, urgence, montants, synthèse                                   */
/* ------------------------------------------------------------------ */

export function isActive(claim) {
  return claim?.statut === 'ouverte' || claim?.statut === 'a_verifier'
}

/**
 * Où en est une réclamation active ? Selon son âge seulement (la date du
 * constat), pas selon les relances : une réclamation relancée hier mais
 * vieille de 70 jours reste « à trancher ».
 */
export function urgency(claim, today = new Date()) {
  if (!isActive(claim)) return null
  const jours = daysSince(claim.date_constat, today)
  if (jours >= DELAI_DECISION_JOURS) return 'a_trancher'
  if (jours >= DELAI_RELANCE_JOURS) return 'a_relancer'
  return 'recente'
}

function nombreOuNull(v) {
  if (v === null || v === undefined || v === '') return null
  const n = Number(v)
  return Number.isFinite(n) ? n : null
}

/** Quantité × prix unitaire HT en euros ; null si le prix est inconnu. */
export function montantEur(claim) {
  const prix = nombreOuNull(claim?.prix_eur)
  const qte = nombreOuNull(claim?.quantite)
  if (prix === null || qte === null) return null
  // Arrondi à 6 décimales : enlève le bruit des flottants (3 × 0,1) sans
  // toucher aux vraies décimales des prix (4 décimales en base).
  return Math.round(qte * prix * 1e6) / 1e6
}

export function summarize(claims, today = new Date()) {
  const s = {
    actives: 0,
    aVerifier: 0,
    aRelancer: 0,
    aTrancher: 0,
    montantFactureNonLivreEur: 0,
    montantLivreNonFactureEur: 0,
    nbSansPrix: 0,
  }
  for (const c of claims || []) {
    if (!isActive(c)) continue
    s.actives += 1
    if (c.statut === 'a_verifier') s.aVerifier += 1
    const u = urgency(c, today)
    if (u === 'a_relancer' || u === 'a_trancher') s.aRelancer += 1
    if (u === 'a_trancher') s.aTrancher += 1
    const m = montantEur(c)
    if (m === null) {
      s.nbSansPrix += 1
    } else if (c.type === 'facture_non_livre') {
      s.montantFactureNonLivreEur += m
    } else if (c.type === 'livre_non_facture') {
      s.montantLivreNonFactureEur += m
    }
  }
  s.montantFactureNonLivreEur = Math.round(s.montantFactureNonLivreEur * 1e6) / 1e6
  s.montantLivreNonFactureEur = Math.round(s.montantLivreNonFactureEur * 1e6) / 1e6
  return s
}

/* ------------------------------------------------------------------ */
/* Regroupement par fournisseur, relance                               */
/* ------------------------------------------------------------------ */

const comparerNoms = (a, b) => a.localeCompare(b, 'fr', { sensitivity: 'base' })

// Clé de comparaison d'un texte saisi à la main : sans accents, sans casse,
// espaces multiples réduits. « PHARMACIE DE CHAMPEAUX », « Pharmacie de
// Champeaux » et « Pharmacie de  Champeaux » (deux espaces) sont le MÊME
// fournisseur ; sans cela une saisie libre le coupe en plusieurs et la
// relance en oublie une partie.
function cleTexte(v) {
  return String(v ?? '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
}

/** Clé de comparaison d'un nom de fournisseur (voir cleTexte). '' si vide. */
export function supplierKey(name) {
  return cleTexte(name)
}

/** Nom propre pour l'affichage et l'enregistrement : rogné, espaces multiples réduits. */
export function cleanSupplierName(name) {
  return String(name ?? '').replace(/\s+/g, ' ').trim()
}

/**
 * Le nom à enregistrer pour un fournisseur saisi : l'écriture d'un fournisseur
 * déjà connu si elle a la même clé (« champeaux » → « PHARMACIE DE CHAMPEAUX »
 * quand c'est le nom des bons de livraison), sinon le texte tapé, nettoyé.
 */
export function canonicalSupplierName(name, knownNames = []) {
  const propre = cleanSupplierName(name)
  const cle = supplierKey(propre)
  if (!cle) return propre
  const connu = (knownNames || []).find((k) => supplierKey(k) === cle)
  return connu ? String(connu).trim() : propre
}

export function groupBySupplier(claims) {
  // Regroupe sur la clé normalisée ; le premier libellé rencontré sert
  // d'affichage (les listes arrivent triées, donc le choix est stable).
  const groupes = new Map()
  for (const c of claims || []) {
    const cle = supplierKey(c?.supplier_name)
    if (!groupes.has(cle)) groupes.set(cle, { supplier: cleanSupplierName(c?.supplier_name), claims: [] })
    groupes.get(cle).claims.push(c)
  }
  return [...groupes.values()].sort((a, b) => comparerNoms(a.supplier, b.supplier))
}

// Les plus anciennes d'abord ; à date égale, l'ordre de saisie (id).
function parDateConstat(a, b) {
  const da = String(a.date_constat ?? '').slice(0, 10)
  const db = String(b.date_constat ?? '').slice(0, 10)
  if (da !== db) return da < db ? -1 : 1
  return (Number(a.id) || 0) - (Number(b.id) || 0)
}

/**
 * Les réclamations à relancer pour un fournisseur : seulement les actives
 * (jamais une réglée ou annulée dans un message au fournisseur). Sans nom de
 * fournisseur, liste vide : on n'envoie pas à X les réclamations de Y.
 *
 * Les « À vérifier » (anciennes réclamations reprises de fichiers Excel, pas
 * encore confirmées) sont EXCLUES par défaut : les relancer leur ajoute un
 * événement, donc les fait passer « Ouverte » sans que personne ait vérifié
 * qu'elles sont encore d'actualité (et le fournisseur recevrait une
 * réclamation peut-être déjà réglée). Il faut d'abord les confirmer
 * (« Toujours ouverte ») ou les régler. `includeAVerifier` les réintègre.
 */
export function claimsForRelance(claims, supplier, { includeAVerifier = false } = {}) {
  const cle = supplierKey(supplier)
  if (!cle) return []
  return (claims || [])
    .filter(
      (c) =>
        isActive(c) &&
        (includeAVerifier || c.statut !== 'a_verifier') &&
        supplierKey(c.supplier_name) === cle,
    )
    .sort(parDateConstat)
}

/* ------------------------------------------------------------------ */
/* Message WhatsApp                                                    */
/* ------------------------------------------------------------------ */

/**
 * La mention « confusion » d'une ligne : le produit avec lequel il a été
 * confondu si l'autre ligne du groupe est dans `claims`, sinon une mention
 * générique (l'autre ligne est peut-être déjà réglée). null si pas de
 * confusion.
 */
export function confusionNote(claim, claims = []) {
  if (!claim?.groupe_confusion) return null
  const autre = claims.find(
    (c) => c !== claim && c.groupe_confusion === claim.groupe_confusion && c.type !== claim.type,
  )
  return autre ? `confusion avec ${autre.designation}` : 'confusion de produit'
}

function formatQuantite(q) {
  const n = Number(q)
  if (!Number.isFinite(n)) return String(q ?? '')
  return String(Math.round(n * 1000) / 1000).replace('.', ',')
}

function phraseJours(jours) {
  if (jours === 0) return "aujourd'hui"
  return `il y a ${jours} jour${jours > 1 ? 's' : ''}`
}

function ligneMessage(claim, claims, today) {
  const ref = String(claim.bl_reference ?? '').trim()
  // Une réclamation reprise d'un ancien fichier peut n'avoir qu'un libellé
  // (« livraison de mars ») : sans chiffre, « facture N° livraison de mars »
  // serait absurde, on l'écrit tel quel.
  let facture = ''
  if (ref) facture = /\d/.test(ref) ? ` — facture N° ${ref}` : ` — ${ref}`
  const date = formatDateFr(claim.date_constat)
  const jours = daysSince(claim.date_constat, today)
  const quand = date ? ` (constaté le ${date}, ${phraseJours(jours)})` : ''
  const confusion = confusionNote(claim, claims)
  return `- ${formatQuantite(claim.quantite)} × ${claim.designation}${facture}${quand}${confusion ? ` (${confusion})` : ''}`
}

/**
 * Le message à coller dans WhatsApp pour relancer un fournisseur. Texte
 * court, sans aucun prix (le fournisseur n'a pas à voir nos montants). Liste
 * vide → chaîne vide : rien à envoyer, l'écran grise les boutons.
 */
export function buildWhatsappMessage(claims, { pharmacie = 'Pharmacie Saint Clément', today = new Date() } = {}) {
  const liste = [...(claims || [])].sort(parDateConstat)
  if (!liste.length) return ''

  const nonLivres = liste.filter((c) => c.type === 'facture_non_livre')
  const nonFactures = liste.filter((c) => c.type === 'livre_non_facture')
  const autres = liste.filter((c) => c.type !== 'facture_non_livre' && c.type !== 'livre_non_facture')

  const lignes = ['Bonjour,', '']
  lignes.push(liste.length === 1 ? 'Voici notre réclamation encore ouverte :' : 'Voici nos réclamations encore ouvertes :')

  const bloc = (titre, items) => {
    if (!items.length) return
    lignes.push('', `*${titre}*`)
    for (const c of items) lignes.push(ligneMessage(c, liste, today))
  }
  bloc(TYPE_LABELS.facture_non_livre, nonLivres)
  bloc(TYPE_LABELS.livre_non_facture, nonFactures)
  // Type inconnu (ne devrait pas arriver, la base le refuse) : on ne le perd pas.
  bloc('Autres', autres)

  lignes.push('')
  if (nonLivres.length && nonFactures.length) {
    lignes.push(
      'Pouvez-vous nous confirmer que les manquants arriveront avec la prochaine livraison, et que les produits livrés non facturés figureront sur la prochaine facture ?',
    )
  } else if (nonLivres.length) {
    lignes.push(
      nonLivres.length === 1
        ? 'Pouvez-vous nous confirmer que ce produit manquant arrivera avec la prochaine livraison ?'
        : 'Pouvez-vous nous confirmer que ces produits manquants arriveront avec la prochaine livraison ?',
    )
  } else if (nonFactures.length) {
    lignes.push(
      nonFactures.length === 1
        ? 'Pouvez-vous nous confirmer que ce produit sera facturé sur la prochaine facture ?'
        : 'Pouvez-vous nous confirmer que ces produits seront facturés sur la prochaine facture ?',
    )
  } else {
    lignes.push('Pouvez-vous nous confirmer la régularisation ?')
  }
  lignes.push('', "Merci d'avance.", 'Cordialement,', pharmacie)
  return lignes.join('\n')
}

/** Lien qui ouvre WhatsApp avec le texte prêt à envoyer (le contact se choisit dans WhatsApp). */
export function whatsappUrl(text) {
  return 'https://wa.me/?text=' + encodeURIComponent(text)
}

/* ------------------------------------------------------------------ */
/* Nettoyage et validation d'une saisie                                */
/* ------------------------------------------------------------------ */

// Champ obligatoire : chaîne rognée, '' si absent (c'est validateClaimInput
// qui le signale, normalize ne lève jamais d'erreur).
const requis = (v) => (v === null || v === undefined ? '' : String(v).trim())
// Champ facultatif : chaîne rognée, ou null si vide.
const facultatif = (v) => requis(v) || null

/**
 * Nombre saisi à la main : accepte « 1,5 » et les espaces (« 1 200 »).
 * null si vide, NaN si ce n'est pas un nombre (pour que la validation puisse
 * distinguer « pas rempli » de « pas un nombre »).
 */
function versNombre(v) {
  if (v === null || v === undefined) return null
  if (typeof v === 'number') return v
  const s = String(v).replace(/\s/g, '').replace(',', '.')
  if (s === '') return null
  return /^[+-]?(\d+\.?\d*|\.\d+)$/.test(s) ? Number(s) : NaN
}

/**
 * Ne garde QUE les colonnes que l'on peut écrire dans `reclamations` (pas de
 * `id`, `statut`… qui feraient refuser l'insertion par la base).
 */
export function normalizeClaimInput(input) {
  const i = input || {}
  return {
    // Espaces multiples réduits : « Pharmacie de  Champeaux » ne doit pas
    // devenir un fournisseur à part.
    supplier_name: cleanSupplierName(i.supplier_name),
    bl_reference: requis(i.bl_reference),
    type: facultatif(i.type),
    groupe_confusion: facultatif(i.groupe_confusion),
    code_mediciel: facultatif(i.code_mediciel),
    cip: facultatif(i.cip),
    designation: requis(i.designation),
    quantite: versNombre(i.quantite),
    prix_eur: versNombre(i.prix_eur),
    date_constat: facultatif(i.date_constat),
    saisi_par: facultatif(i.saisi_par),
    note: facultatif(i.note),
    origine: facultatif(i.origine),
  }
}

/**
 * Vérifie une saisie et dit ce qui ne va pas, en français simple.
 * `requireType` : exige le type (createReclamation) ; l'écran peut valider
 * sans type les deux moitiés d'une confusion, le type étant posé à l'envoi.
 */
export function validateClaimInput(input, options = {}) {
  const problemes = controler(input, options)
  return { ok: problemes.length === 0, errors: problemes.map((p) => p.message) }
}

// Les problèmes avec le champ en cause (pour distinguer, dans une confusion,
// ce qui est propre à un produit de ce qui est commun aux deux lignes).
function controler(input, { requireType = false, today = new Date() } = {}) {
  const c = normalizeClaimInput(input)
  const problemes = []
  const erreur = (field, message) => problemes.push({ field, message })

  if (!c.supplier_name) erreur('supplier_name', 'Indiquez le fournisseur.')
  else if (c.supplier_name.length > LIMITES.supplier_name) erreur('supplier_name', 'Le nom du fournisseur est trop long.')

  if (!c.bl_reference) erreur('bl_reference', 'Indiquez le numéro de la facture (ou de la livraison).')
  else if (c.bl_reference.length > LIMITES.bl_reference) erreur('bl_reference', 'Le numéro de facture est trop long.')

  if (!c.designation) erreur('designation', 'Indiquez le produit concerné.')
  else if (c.designation.length > LIMITES.designation) erreur('designation', 'Le nom du produit est trop long.')

  if (c.quantite === null) erreur('quantite', 'Indiquez la quantité.')
  else if (!Number.isFinite(c.quantite)) erreur('quantite', 'La quantité doit être un nombre.')
  else if (c.quantite <= 0) erreur('quantite', 'La quantité doit être supérieure à zéro.')
  else if (c.quantite > LIMITES.quantite) erreur('quantite', 'La quantité est trop grande (100 000 au maximum).')

  if (c.prix_eur !== null) {
    if (!Number.isFinite(c.prix_eur)) erreur('prix_eur', 'Le prix doit être un nombre (ou laissez vide s’il est inconnu).')
    else if (c.prix_eur < 0) erreur('prix_eur', 'Le prix ne peut pas être négatif.')
  }

  if (c.type === null) {
    if (requireType) erreur('type', 'Choisissez le type de réclamation.')
  } else if (!Object.hasOwn(TYPE_LABELS, c.type)) {
    erreur('type', 'Le type de réclamation n’est pas reconnu.')
  }

  if (c.date_constat !== null) {
    const jour = /^\d{4}-\d{2}-\d{2}$/.test(c.date_constat) ? jourCalendaire(c.date_constat) : null
    if (!jour) erreur('date_constat', 'La date du constat n’est pas valide.')
    else {
      const aujourdhui = jourCalendaire(today) || jourCalendaire(new Date())
      if (numeroJour(jour) > numeroJour(aujourdhui)) erreur('date_constat', 'La date du constat ne peut pas être dans le futur.')
    }
  }

  if (c.saisi_par && c.saisi_par.length > LIMITES.saisi_par) erreur('saisi_par', 'Le nom de la personne qui saisit est trop long.')
  if (c.note && c.note.length > LIMITES.note) erreur('note', 'La note est trop longue (1 000 caractères au maximum).')

  return problemes
}

/* ------------------------------------------------------------------ */
/* Construction des lignes à écrire (utilisées par reclamationsApi.js) */
/* ------------------------------------------------------------------ */

/** Identifiant de groupe pour une confusion (UUID v4). */
export function newUuid() {
  const c = globalThis.crypto
  if (c && typeof c.randomUUID === 'function') return c.randomUUID()
  // crypto.randomUUID n'existe qu'en contexte sécurisé (https / localhost) :
  // une appli ouverte en http sur le réseau local retomberait ici.
  const b = new Uint8Array(16)
  if (c && typeof c.getRandomValues === 'function') c.getRandomValues(b)
  else for (let i = 0; i < 16; i += 1) b[i] = Math.floor(Math.random() * 256)
  b[6] = (b[6] & 0x0f) | 0x40
  b[8] = (b[8] & 0x3f) | 0x80
  const h = Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`
}

// date_constat et origine ont une valeur par défaut en base : on ne les
// envoie pas quand elles sont vides (un null explicite violerait NOT NULL).
function ligneAEcrire(normalisee) {
  const row = { ...normalisee }
  if (row.date_constat === null) delete row.date_constat
  if (row.origine === null) delete row.origine
  return row
}

/**
 * Est-ce le même produit ? Les codes Médiciel décident quand les deux en ont
 * un, sinon les CIP, sinon la désignation (sans casse ni accents). Deux
 * produits de même nom mais de code ou de CIP différents (autre conditionnement)
 * ne sont donc PAS le même produit.
 */
export function sameProduct(a, b) {
  const code = (p) => String(p?.code_mediciel ?? '').trim()
  const cip = (p) => String(p?.cip ?? '').trim()
  if (code(a) && code(b)) return code(a) === code(b)
  if (cip(a) && cip(b)) return cip(a) === cip(b)
  const da = cleTexte(a?.designation)
  return da !== '' && da === cleTexte(b?.designation)
}

export const MSG_CONFUSION_IDENTIQUE = 'Le produit reçu doit être différent du produit facturé.'

/**
 * Les réclamations ACTIVES déjà saisies qui ressemblent à `candidate` (même
 * fournisseur, même facture, même type, même produit) : pour demander
 * confirmation avant d'enregistrer un doublon, qui gonflerait les montants « en
 * jeu » et enverrait le produit deux fois au fournisseur.
 */
export function findDuplicateClaims(claims, candidate) {
  const fournisseur = supplierKey(candidate?.supplier_name)
  const facture = cleTexte(candidate?.bl_reference)
  if (!fournisseur || !facture || !candidate?.type) return []
  return (claims || []).filter(
    (c) =>
      isActive(c) &&
      c.type === candidate.type &&
      supplierKey(c.supplier_name) === fournisseur &&
      cleTexte(c.bl_reference) === facture &&
      sameProduct(c, candidate),
  )
}

/** → { row, errors } pour UNE réclamation. */
export function buildClaimRow(input, { requireType = true, today } = {}) {
  const { ok, errors } = validateClaimInput(input, { requireType, today })
  return { row: ok ? ligneAEcrire(normalizeClaimInput(input)) : null, errors }
}

/** → { rows: [facture, livre], errors } pour une confusion de produit (deux lignes, même groupe). */
export function buildConfusionRows({ facture, livre, common } = {}, groupeId = newUuid(), { today } = {}) {
  const commun = common || {}
  const moitie = (partie, type) => {
    const p = partie || {}
    return {
      supplier_name: commun.supplier_name,
      bl_reference: commun.bl_reference,
      date_constat: commun.date_constat,
      saisi_par: commun.saisi_par,
      note: commun.note,
      designation: p.designation,
      code_mediciel: p.code_mediciel,
      cip: p.cip,
      quantite: p.quantite,
      prix_eur: p.prix_eur,
      type,
      groupe_confusion: groupeId,
    }
  }
  const entrees = [
    ['Produit facturé', moitie(facture, 'facture_non_livre')],
    ['Produit reçu à la place', moitie(livre, 'livre_non_facture')],
  ]
  // Fournisseur, facture, date, note : communs aux deux lignes, donc signalés
  // une seule fois ; désignation, quantité, prix : propres à chaque produit,
  // donc préfixés par le produit concerné.
  const champsProduit = ['designation', 'quantite', 'prix_eur']
  const errors = []
  const communes = new Set()
  for (const [titre, entree] of entrees) {
    for (const p of controler(entree, { requireType: true, today })) {
      if (champsProduit.includes(p.field)) errors.push(`${titre} : ${p.message}`)
      else if (!communes.has(p.message)) {
        communes.add(p.message)
        errors.push(p.message)
      }
    }
  }
  // Une « confusion » entre un produit et lui-même n'en est pas une (facile à
  // faire : on re-clique le même produit dans la même base).
  if (sameProduct(entrees[0][1], entrees[1][1]) && !errors.includes(MSG_CONFUSION_IDENTIQUE)) {
    errors.push(MSG_CONFUSION_IDENTIQUE)
  }
  if (errors.length) return { rows: [], errors }
  return { rows: entrees.map(([, entree]) => ligneAEcrire(normalizeClaimInput(entree))), errors }
}

/** → { rows, errors } : un événement par réclamation. `ids` : un id ou un tableau. */
export function buildEventRows(ids, { event, bl_reference, quantite, note, saisi_par } = {}) {
  const errors = []
  if (!EVENT_TYPES.includes(event)) errors.push('Ce type d’événement n’est pas reconnu.')

  const liste = Array.isArray(ids) ? ids : [ids]
  const idsValides = []
  for (const brut of liste) {
    const n = typeof brut === 'string' && brut.trim() !== '' ? Number(brut) : brut
    if (!Number.isInteger(n) || n <= 0) {
      errors.push('Une des réclamations choisies n’est pas valide.')
      break
    }
    if (!idsValides.includes(n)) idsValides.push(n)
  }
  if (!idsValides.length && !errors.length) errors.push('Aucune réclamation choisie.')

  const ref = facultatif(bl_reference)
  const texte = facultatif(note)
  const qui = facultatif(saisi_par)
  const qte = versNombre(quantite)
  if (qte !== null && (!Number.isFinite(qte) || qte <= 0 || qte > LIMITES.quantite)) {
    errors.push('La quantité n’est pas valide.')
  }
  if (ref && ref.length > LIMITES.bl_reference) errors.push('Le numéro de facture est trop long.')
  if (qui && qui.length > LIMITES.saisi_par) errors.push('Le nom de la personne qui saisit est trop long.')
  if (texte && texte.length > LIMITES.note) errors.push('La note est trop longue (1 000 caractères au maximum).')

  const rows = errors.length
    ? []
    : idsValides.map((id) => ({
        reclamation_id: id,
        event,
        bl_reference: ref,
        quantite: qte,
        note: texte,
        saisi_par: qui,
      }))
  return { rows, errors }
}

/* ------------------------------------------------------------------ */
/* Dédoublonnage des lectures de bl_lines (utilisé par reclamationsApi) */
/* ------------------------------------------------------------------ */

/**
 * Les BL distincts (couple n° de BL + fournisseur), du plus récent au plus
 * ancien. `rows` doit déjà être trié du plus récent au plus ancien : la
 * première ligne vue d'un BL donne sa date.
 */
export function dedupeRecentBls(rows, limit = 60) {
  const vus = new Set()
  const bls = []
  for (const r of rows || []) {
    const ref = String(r.bl_reference ?? '').trim()
    const fournisseur = String(r.supplier_name ?? '').trim()
    if (!ref) continue
    const cle = `${fournisseur}\u0000${ref}`
    if (vus.has(cle)) continue
    vus.add(cle)
    bls.push({ bl_reference: ref, supplier_name: fournisseur, created_at: r.created_at })
    if (bls.length >= limit) break
  }
  return bls
}

const cleProduit = (r) => {
  const code = String(r.code_mediciel ?? '').trim()
  return code ? `code:${code}` : `des:${String(r.designation ?? '').trim().toLowerCase()}`
}

/**
 * Produits distincts (par code Médiciel, sinon par désignation) en gardant la
 * première occurrence : `rows` trié du plus récent au plus ancien → on garde
 * le prix le plus récent.
 */
export function dedupeProducts(rows, max = 15) {
  const vus = new Set()
  const produits = []
  for (const r of rows || []) {
    if (!String(r.designation ?? '').trim()) continue
    const cle = cleProduit(r)
    if (vus.has(cle)) continue
    vus.add(cle)
    produits.push({
      designation: r.designation,
      code_mediciel: r.code_mediciel ?? null,
      cip: r.cip ?? null,
      prix_achat_eur: r.prix_achat_eur ?? null,
    })
    if (produits.length >= max) break
  }
  return produits
}

/**
 * Les lignes d'un BL, une par produit. Deux cas à ne pas confondre :
 * - un BL exporté deux fois a ses lignes deux fois dans bl_lines, À
 *   L'IDENTIQUE (même produit, même quantité, même prix) : le doublon est
 *   écarté ;
 * - un même produit écrit deux fois sur la facture avec des quantités ou des
 *   prix différents (ex. 3 puis 15) est une vraie ligne en plus : on la garde
 *   en additionnant les quantités, pour que « sur la facture : N » dise ce qui
 *   a été facturé en tout (prix de la première ligne).
 * Limite assumée : deux lignes strictement identiques sur une même facture
 * (3 puis 3) sont prises pour un doublon d'export.
 */
export function dedupeBlLines(rows) {
  const cleNombre = (v) => {
    const n = nombreOuNull(v)
    return n === null ? '' : String(n)
  }
  const identiques = new Set()
  const parProduit = new Map()
  const lignes = []
  for (const r of rows || []) {
    const cleP = `${cleProduit(r)}\u0000${String(r.cip ?? '').trim()}`
    const cleExacte = `${cleP}\u0000${cleNombre(r.qty_livree)}\u0000${cleNombre(r.prix_achat_eur)}`
    if (identiques.has(cleExacte)) continue
    identiques.add(cleExacte)

    const existante = parProduit.get(cleP)
    if (existante) {
      const a = nombreOuNull(existante.qty_livree)
      const b = nombreOuNull(r.qty_livree)
      if (a !== null && b !== null) existante.qty_livree = Math.round((a + b) * 1000) / 1000
      continue
    }
    const ligne = {
      designation: r.designation,
      code_mediciel: r.code_mediciel ?? null,
      cip: r.cip ?? null,
      qty_livree: r.qty_livree ?? null,
      prix_achat_eur: r.prix_achat_eur ?? null,
    }
    parProduit.set(cleP, ligne)
    lignes.push(ligne)
  }
  return lignes
}

/* ------------------------------------------------------------------ */
/* Étape 2 : à l'ouverture de la facture suivante du même fournisseur   */
/* ------------------------------------------------------------------ */

// Livrés non facturés d'abord (c'est ce qu'on cherche SUR la facture), puis
// facturés non livrés (ce qu'on coche au déballage).
const RANG_TYPE = { livre_non_facture: 0, facture_non_livre: 1 }
const rangType = (c) => (Object.hasOwn(RANG_TYPE, c?.type) ? RANG_TYPE[c.type] : 2)

/**
 * Les réclamations ACTIVES (ouvertes + à vérifier) d'un fournisseur, dans
 * l'ordre où la chargée les traite : livrés non facturés d'abord, puis
 * facturés non livrés ; dans chaque groupe, les plus anciennes d'abord.
 * Le nom est comparé comme partout ailleurs (sans casse, sans accents,
 * espaces réduits). Sans nom : liste vide, on ne montre pas celles de X
 * quand on travaille sur Y.
 */
export function activeClaimsForSupplier(claims, supplierName) {
  const cle = supplierKey(supplierName)
  if (!cle) return []
  return (claims || [])
    .filter((c) => isActive(c) && supplierKey(c.supplier_name) === cle)
    .sort((a, b) => rangType(a) - rangType(b) || parDateConstat(a, b))
}

/**
 * Les AUTRES fournisseurs qui ont des réclamations actives, par ordre
 * alphabétique : sert quand le nom lu sur le BL n'est pas celui saisi dans la
 * réclamation (« PHARMACIE DE CHAMPEAUX » sur le BL, « Champeaux » saisi) :
 * la chargée peut alors choisir le bon fournisseur dans une liste.
 */
export function otherSuppliersWithActiveClaims(claims, supplierName) {
  const cle = supplierKey(supplierName)
  const autres = (claims || []).filter((c) => {
    if (!isActive(c)) return false
    const k = supplierKey(c.supplier_name)
    return k !== '' && k !== cle
  })
  return groupBySupplier(autres).map((g) => ({ supplier: g.supplier, count: g.claims.length }))
}

// Désignation comparable : majuscules, sans accents, ponctuation et espaces
// multiples réduits à un seul espace. RIEN d'autre : « 50MG » et « 15MG », ou
// « B/30 » et « B/28 » restent deux produits (un faux rapprochement sur un
// dosage ou un conditionnement est pire que pas de rapprochement).
function cleLibelle(v) {
  return String(v ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
}

// CIP : les chiffres seulement (un CIP saisi « 3400 9300 12345 » ou
// « 3400930012345 » est le même).
const cleCip = (v) => String(v ?? '').replace(/\D/g, '')

// Référence de facture comparable : sans espaces, en majuscules.
const cleReference = (v) => String(v ?? '').replace(/\s+/g, '').toUpperCase()

// Quantité d'une ligne du BL : absente, illisible (NaN), nulle ou négative
// (avoir) → 0. Ces lignes restent rapprochées (le produit EST sur la facture)
// mais n'apportent aucune unité à la somme : une quantité inconnue ne doit
// jamais faire passer une réclamation pour réglée.
function quantiteLigne(v) {
  const n = versNombre(v)
  return n !== null && Number.isFinite(n) && n > 0 ? n : 0
}

// Quantité réclamée : nombre > 0, sinon null (jamais de comparaison avec NaN).
function quantiteReclamee(claim) {
  const n = versNombre(claim?.quantite)
  return n !== null && Number.isFinite(n) && n > 0 ? n : null
}

const arrondi3 = (n) => Math.round(n * 1000) / 1000

// Statuts du plan de travail où le produit Médiciel d'une ligne (`code`, `med`)
// a été CONFIRMÉ par la chargée : « validated » (« Accepter les auto » ou
// reprise) et « manual » (choisi ou confirmé à la main). Tant que la ligne est
// « auto », « seen » ou « warning », `code` et `med` ne sont qu'une
// PROPOSITION du matcher, qui propose volontiers le même médicament à un autre
// dosage (ALEPSAL 15 → ALEPSAL 50) ou conditionnement (B/30 → B/28) : s'y fier
// ferait un faux rapprochement « même code » et une fausse pré-coche, sur un
// enregistrement définitif. Le CIP et le libellé imprimés sur le BL, eux, ne
// dépendent pas de ce statut.
const STATUTS_CONFIRMES = new Set(['validated', 'manual'])

// Quantité commandée d'une ligne, seulement si un bon de commande la couvrait
// (sinon null : on ne sait pas). 0 est une vraie valeur (rien commandé).
function quantiteCommandee(line) {
  if (line?.hasOrderDoc !== true) return null
  const n = versNombre(line.qtyCommandee)
  return n !== null && Number.isFinite(n) && n >= 0 ? n : null
}

// Référence de la facture à laquelle appartient une ligne : celle de son BL
// (refByDocId[blDocId]), sinon la première de la livraison en cours.
function referenceDeLigne(line, refByDocId, currentRefs) {
  const id = line?.blDocId
  if (id !== null && id !== undefined && refByDocId && Object.hasOwn(refByDocId, id)) {
    const ref = String(refByDocId[id] ?? '').trim()
    if (ref) return ref
  }
  return Array.isArray(currentRefs) ? String(currentRefs[0] ?? '').trim() : ''
}

/**
 * Rapproche chaque réclamation des lignes de la facture en cours. Un élément
 * par réclamation fournie, dans le même ordre :
 *   { claim, matches: [{ lineIdx, label, qty, by, blReference }],
 *     qtyFound, partial, refacture }
 *
 * Rapprochement EXACT, jamais flou ; par ordre de priorité, une ligne ne
 * comptant qu'une fois :
 *   'code'    : code Médiciel identique (à l'espace près) ;
 *   'cip'     : mêmes chiffres de CIP ;
 *   'libelle' : désignation identique après normalisation (cleLibelle), sur
 *               le libellé du BL ou sur la désignation Médiciel de la ligne.
 * Sont ignorées : les lignes exclues, et celles de la facture d'ORIGINE de la
 * réclamation (même référence) — le produit s'y trouve forcément, ce n'est
 * pas la facture suivante.
 *
 * Le code et la désignation MÉDICIEL d'une ligne ne comptent que si la ligne
 * est confirmée (statut « validated » ou « manual ») : avant, c'est une simple
 * proposition du matcher, parfois à un autre dosage. Le CIP et le libellé
 * imprimés sur le BL servent dans tous les cas.
 *
 * `qty` d'un rapprochement vaut 0 si la quantité de la ligne est absente,
 * illisible ou négative. `commande` (présent seulement si un bon de commande
 * couvrait la ligne) : la quantité commandée. `refacture` (facturé non livré seulement) : le
 * produit figure de nouveau sur cette facture, donc risque de double
 * facturation — c'est un avertissement, pas une conclusion.
 *
 * Chaque réclamation est rapprochée INDÉPENDAMMENT : deux réclamations du même
 * produit se partagent les mêmes lignes (c'est à l'écran de le faire voir).
 */
export function suggestMatches(claims, lines, options) {
  const { refByDocId, currentRefs } = options || {}

  // Calculé une fois par ligne (réclamations × lignes comparaisons ensuite).
  const preparees = (lines || [])
    .map((line, position) => ({ line, position }))
    .filter(({ line }) => line && line.status !== 'excluded')
    .map(({ line, position }) => {
      const ref = referenceDeLigne(line, refByDocId, currentRefs)
      // Produit Médiciel non confirmé : ni son code ni sa désignation ne servent.
      const confirme = STATUTS_CONFIRMES.has(line.status)
      return {
        idx: Number.isFinite(line.idx) ? line.idx : position,
        label: String(line.label || line.med || ''),
        code: confirme ? String(line.code ?? '').trim() : '',
        cip: cleCip(line.cip),
        libelles: [cleLibelle(line.label), confirme ? cleLibelle(line.med) : ''],
        qty: quantiteLigne(line.qty),
        commande: quantiteCommandee(line),
        ref,
        refCle: cleReference(ref),
      }
    })

  return (claims || []).filter(Boolean).map((claim) => {
    const code = String(claim.code_mediciel ?? '').trim()
    const cip = cleCip(claim.cip)
    const libelle = cleLibelle(claim.designation)
    const origine = cleReference(claim.bl_reference)

    const matches = []
    for (const l of preparees) {
      if (origine && l.refCle === origine) continue
      let by = null
      if (code && l.code === code) by = 'code'
      else if (cip && l.cip === cip) by = 'cip'
      else if (libelle && l.libelles.includes(libelle)) by = 'libelle'
      if (by) {
        const m = { lineIdx: l.idx, label: l.label, qty: l.qty, by, blReference: l.ref }
        // Seulement si un bon de commande couvrait la ligne : voir preselectSuggestion.
        if (l.commande !== null) m.commande = l.commande
        matches.push(m)
      }
    }

    const qtyFound = arrondi3(matches.reduce((somme, m) => somme + m.qty, 0))
    const quantite = quantiteReclamee(claim)
    return {
      claim,
      matches,
      qtyFound,
      partial: qtyFound > 0 && quantite !== null && qtyFound < quantite,
      refacture: claim.type === 'facture_non_livre' && matches.length > 0,
    }
  })
}

/**
 * La case « Régularisé » est-elle pré-cochée ? Seulement pour un livré non
 * facturé retrouvé par son code ou son CIP (identifiants, pas un nom), en
 * quantité complète. Un rapprochement par libellé seul n'est JAMAIS pré-coché :
 * la chargée le coche elle-même si elle est d'accord. (Un rapprochement par
 * code n'existe que sur une ligne confirmée : voir suggestMatches.)
 *
 * Quand un bon de commande couvrait la ligne, les unités COMMANDÉES ne comptent
 * pas : la pharmacie a pu recommander le produit sur cette livraison, et il est
 * alors facturé normalement sans que l'ancien manque soit régularisé.
 */
export function preselectSuggestion(match) {
  const claim = match?.claim
  if (claim?.type !== 'livre_non_facture') return false
  const quantite = quantiteReclamee(claim)
  if (quantite === null) return false
  const rapproches = match.matches || []
  const parIdentifiant = rapproches.some((m) => m?.by === 'code' || m?.by === 'cip')
  if (!parIdentifiant || match.partial) return false
  const horsCommande = rapproches.reduce((somme, m) => {
    const qty = Number(m?.qty) || 0
    const commande = Number(m?.commande)
    return somme + (m?.commande !== undefined && m?.commande !== null && Number.isFinite(commande) ? Math.max(0, qty - commande) : qty)
  }, 0)
  return arrondi3(horsCommande) >= quantite
}

// Quantité d'un événement : positive et dans les bornes de la base, sinon
// null (inconnue) plutôt qu'une valeur que la base refuserait.
const quantiteEvenement = (n) => (Number.isFinite(n) && n > 0 && n <= LIMITES.quantite ? n : null)

/**
 * L'événement « réglée » à ajouter pour une réclamation (à passer à
 * addEvent([reclamationId], payload)).
 *   mode 'facture' : retrouvé sur la facture, suggestion confirmée ; quantité
 *                    = ce qui a été retrouvé, JAMAIS plus que la réclamation
 *                    (une ligne de facture de 20 unités ne régularise pas 20
 *                    unités pour une réclamation de 1 ; null si on ne connaît
 *                    pas la quantité) ;
 *   mode 'recu'    : coché au déballage ; quantité = celle de la réclamation.
 *                    Si le produit figure aussi sur la facture (risque de
 *                    double facturation), la note le garde en mémoire : une
 *                    fois réglée, la réclamation ne l'affiche plus nulle part.
 * Référence, note et nom sont tronqués aux limites de la base plutôt que
 * refusés : un nom de facture trop long ne doit pas empêcher de régulariser.
 */
export function buildRegleEvent(match, options) {
  const { blReference, saisiPar, mode } = options || {}
  if (mode !== 'facture' && mode !== 'recu') {
    throw new Error(`buildRegleEvent : mode inconnu (« ${mode} »), attendu « facture » ou « recu ».`)
  }
  const claim = match?.claim
  const ref = String(blReference ?? '').trim().slice(0, LIMITES.bl_reference)
  const facture = ref ? ` N° ${ref}` : ''
  const avertissement =
    mode === 'recu' && match?.refacture === true
      ? ' — attention : ce produit figure aussi sur cette facture, double facturation possible à vérifier'
      : ''
  const note =
    mode === 'facture'
      ? `Retrouvé sur la facture${facture} (suggestion confirmée)`
      : `Reçu à la livraison de la facture${facture} (coché au déballage)${avertissement}`
  const demandee = quantiteReclamee(claim)
  const retrouvee = Number(match?.qtyFound)
  const quantite =
    mode === 'facture'
      ? quantiteEvenement(demandee !== null && Number.isFinite(retrouvee) ? Math.min(retrouvee, demandee) : retrouvee)
      : quantiteEvenement(demandee)
  return {
    reclamationId: claim?.id ?? null,
    payload: {
      event: 'regle',
      bl_reference: ref || null,
      quantite,
      note: note.slice(0, LIMITES.note),
      saisi_par: String(saisiPar ?? '').trim().slice(0, LIMITES.saisi_par) || null,
    },
  }
}
