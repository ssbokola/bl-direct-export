import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { fmtF } from '../blConstants.js'
import { buildSearchIndex, searchMediciel } from '../utils/matching.js'
import {
  STATUT_LABELS,
  buildMisEnStockEvent,
  buildStockEntryProducts,
  daysSince,
  formatDateFr,
  matchCatalogue,
  parseNombreSaisi,
  proposePrices,
  stockEntryFileSuffix,
  stockEntryReference,
  stockEntryTotals,
  supplierKey,
} from '../utils/reclamations.js'
import { addEvent, fetchLatestPrices, fetchReclamations } from '../utils/reclamationsApi.js'

/**
 * Mise en stock des « livré non facturé » de 60 jours et plus.
 *
 * L'appli PROPOSE (produit Médiciel, prix d'achat et de vente), le titulaire
 * VALIDE, télécharge le fichier d'entrée en stock, l'importe dans Médiciel,
 * PUIS le dit ici. Rien n'est écrit en base avant cette dernière confirmation :
 * le téléchargement ne touche pas à la base.
 *
 * Une fenêtre (dialog modal) et non un panneau : le plan de travail la rend
 * comme FRÈRE de son propre panneau. Elle ne navigue jamais hors de l'écran où
 * elle est ouverte (changer d'écran démonterait la session de BL en cours).
 *
 * Choix de conception : dès qu'un fichier est téléchargé, les lignes qu'il
 * contient sont VERROUILLÉES. Le fichier est la vérité (c'est lui qui entre dans
 * Médiciel) : si on pouvait décocher ou changer un prix après coup, les
 * événements écrits ne diraient plus la même chose que le fichier importé, et
 * une ligne importée mais jamais enregistrée serait remise en stock une seconde
 * fois plus tard. On enregistre donc exactement ce qui est dans le fichier, ou
 * on retire le fichier (« je ne l'ai pas importé ») pour recommencer.
 */

const kicker = {
  fontSize: 10,
  letterSpacing: '.1em',
  textTransform: 'uppercase',
  color: 'var(--color-neutral-500)',
}

const boxBase = {
  border: '1px solid var(--color-divider)',
  background: 'var(--color-surface)',
  padding: 12,
  fontSize: 13,
  color: 'var(--color-neutral-300)',
  lineHeight: 1.5,
}
const warnBox = {
  ...boxBase,
  border: '1px solid color-mix(in srgb, var(--color-warn) 40%, transparent)',
  background: 'var(--sticky-banner)',
  color: 'var(--color-warn)',
}
const errorBox = {
  ...boxBase,
  border: '1px solid color-mix(in srgb, var(--color-error) 40%, transparent)',
  background: 'var(--color-error-bg)',
  color: 'var(--color-error)',
}
const okBox = {
  ...boxBase,
  border: '1px solid color-mix(in srgb, var(--color-accent) 40%, transparent)',
  background: 'color-mix(in srgb, var(--color-accent) 10%, var(--color-bg))',
  color: 'var(--color-accent-200)',
}

const inputStyle = {
  width: '100%',
  minHeight: 44,
  padding: '9px 11px',
  border: '1px solid var(--color-divider)',
  background: 'var(--color-bg)',
  color: 'var(--color-text)',
  fontFamily: 'inherit',
  fontSize: 16, // 16 px : en dessous, iOS zoome sur le champ
}

// Même clé que l'écran Réclamations (Reclamations.jsx) : le nom saisi là-bas
// est repris ici.
const SAISI_PAR_KEY = 'reclamations.saisiPar'
// Combien de fichiers d'entrée en stock ont déjà été préparés aujourd'hui sur
// cet appareil : sert au suffixe B, C… pour que deux fichiers du même jour sur
// le même appareil n'aient jamais la même référence (le n° de facture du fichier
// Médiciel). Ce compteur est propre au navigateur : d'un poste à l'autre, c'est
// l'heure (hhmm), ajoutée à la référence, qui les distingue (stockEntryFileSuffix).
const FICHIERS_KEY = 'reclamations.stockFiles'

const FOCUSABLE =
  'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [href], [tabindex]:not([tabindex="-1"])'

const AUCUN_MATCH = { product: null, by: null, codeDiffere: false }

const MSG_BASE_PAS_A_JOUR =
  "La base n'est pas encore à jour pour cette fonction. Le fichier a bien été préparé : rien n'est enregistré."

const plural = (n, one, many) => (n > 1 ? many : one)

function loadSaisiPar() {
  try {
    return (localStorage.getItem(SAISI_PAR_KEY) || '').trim()
  } catch {
    return '' // stockage bloqué (navigation privée) : l'événement part sans nom
  }
}

function fileSlug(text) {
  return (
    String(text || '')
      .normalize('NFD')
      .replace(/[̀-ͯ]/g, '')
      .replace(/[^A-Za-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .toUpperCase()
      .slice(0, 40) || 'FOURNISSEURS'
  )
}

/** La référence du prochain fichier (voir FICHIERS_KEY) ; `memoire` = repli si le stockage est bloqué. */
function nouvelleReference(memoire) {
  const base = stockEntryReference(new Date())
  let n = 0
  try {
    const s = JSON.parse(localStorage.getItem(FICHIERS_KEY) || 'null')
    if (s && s.base === base && Number.isInteger(s.n) && s.n > 0) n = s.n
  } catch {
    // Illisible ou bloqué : on repart du compteur de cette fenêtre.
  }
  n = Math.max(n, memoire.current)
  memoire.current = n + 1
  try {
    localStorage.setItem(FICHIERS_KEY, JSON.stringify({ base, n: n + 1 }))
  } catch {
    // Pas grave : le compteur de la fenêtre suffit pour cette session.
  }
  const maintenant = new Date()
  return stockEntryReference(maintenant, stockEntryFileSuffix(maintenant, n))
}

/**
 * La base refuse l'événement parce que la migration SQL de l'étape 3 n'est pas
 * encore appliquée : colonne inconnue (PGRST204, 42703) ou liste d'événements
 * trop courte (23514). Les valeurs ont déjà été contrôlées avant l'envoi : une
 * contrainte violée ici ne peut venir que de là.
 */
function baseNonAJour(err) {
  const source = err?.cause || err
  const code = String(source?.code || '')
  const brut = String(source?.message || err?.message || '')
  return (
    code === 'PGRST204' ||
    code === '42703' ||
    code === '23514' ||
    /prix_achat_fcfa|prix_vente_fcfa|montant_eur|event_valide|champs_coherents|schema cache/i.test(brut)
  )
}

/** Un prix en FCFA saisi : entier strictement positif, sinon une raison lisible. */
function lireFcfa(texte) {
  const brut = String(texte ?? '').trim()
  if (brut === '') return { value: null, error: '' }
  const n = parseNombreSaisi(brut)
  if (n === null) return { value: null, error: 'Écrivez un nombre (par exemple 1500).' }
  if (n <= 0) return { value: null, error: 'Le prix doit être supérieur à zéro.' }
  if (!Number.isInteger(n)) return { value: null, error: 'Un prix en FCFA est un nombre entier (sans virgule).' }
  return { value: n, error: '' }
}

function ageText(claim, today) {
  const date = formatDateFr(claim.date_constat)
  const jours = daysSince(claim.date_constat, today)
  const quand = jours === 0 ? 'aujourd’hui' : `il y a ${jours} j`
  return date ? `constaté le ${date} · ${quand}` : quand
}

/* ------------------------------------------------------------------ *
 * Briques d'interface (mêmes styles que Reclamations.jsx ; copiées ici
 * parce que Reclamations.jsx importe ce fichier : un import dans l'autre
 * sens ferait une boucle)
 * ------------------------------------------------------------------ */

function Btn({ children, onClick, disabled, variant = 'secondary', block, focusMe }) {
  const palette = {
    primary: { border: 'var(--color-accent)', color: 'var(--color-accent)', bg: 'color-mix(in srgb, var(--color-accent) 14%, transparent)' },
    secondary: { border: 'var(--color-divider)', color: 'var(--color-neutral-200)', bg: 'transparent' },
    warn: { border: 'color-mix(in srgb, var(--color-warn) 55%, transparent)', color: 'var(--color-warn)', bg: 'transparent' },
  }[variant]
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      data-focus-me={focusMe ? 'true' : undefined}
      style={{
        minHeight: 44,
        padding: '8px 14px',
        borderRadius: 'var(--radius-md)',
        border: `1px solid ${palette.border}`,
        background: palette.bg,
        color: palette.color,
        fontFamily: 'inherit',
        fontSize: 13.5,
        textAlign: 'left',
        cursor: disabled ? 'not-allowed' : 'pointer',
        opacity: disabled ? 0.45 : 1,
        width: block ? '100%' : 'auto',
      }}
    >
      {children}
    </button>
  )
}

function Field({ label, hint, error, children, style }) {
  return (
    <label style={{ display: 'block', minWidth: 0, ...style }}>
      <div style={{ ...kicker, marginBottom: 5 }}>{label}</div>
      {children}
      {error ? (
        <div role="alert" style={{ fontSize: 12, color: 'var(--color-error)', marginTop: 4, lineHeight: 1.4 }}>{error}</div>
      ) : (
        hint && <div style={{ fontSize: 11.5, color: 'var(--color-neutral-500)', marginTop: 4, lineHeight: 1.4 }}>{hint}</div>
      )}
    </label>
  )
}

function Pill({ children, color }) {
  return (
    <span
      style={{
        display: 'inline-block',
        padding: '1px 7px',
        border: `1px solid color-mix(in srgb, ${color} 55%, transparent)`,
        background: `color-mix(in srgb, ${color} 12%, transparent)`,
        color,
        fontSize: 11.5,
        whiteSpace: 'nowrap',
      }}
    >
      {children}
    </span>
  )
}

function CheckRow({ checked, onChange, disabled, label, ariaLabel }) {
  return (
    <label
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: 12,
        minHeight: 44,
        marginTop: 10,
        padding: '6px 12px',
        border: `1px solid ${checked ? 'var(--color-accent)' : 'var(--color-divider)'}`,
        background: checked ? 'color-mix(in srgb, var(--color-accent) 12%, transparent)' : 'var(--color-bg)',
        cursor: disabled ? 'not-allowed' : 'pointer',
        opacity: disabled && !checked ? 0.6 : 1,
      }}
    >
      <input
        type="checkbox"
        checked={checked}
        disabled={disabled}
        aria-label={ariaLabel}
        onChange={(e) => onChange(e.target.checked)}
        style={{ width: 22, height: 22, flex: 'none', accentColor: 'var(--color-accent)', cursor: 'inherit' }}
      />
      <span style={{ fontSize: 14, fontWeight: 600, color: 'var(--color-text)' }}>{label}</span>
    </label>
  )
}

/* ------------------------------------------------------------------ *
 * Une ligne à mettre en stock
 * ------------------------------------------------------------------ */

const sourceText = { mediciel: 'prix Médiciel', historique: 'dernier achat connu' }

function StockRow({ row, index, locked, inFile, today, onPick, onChangeProduct, onQuery, onPa, onPv, onCheck }) {
  const { claim, product, usingAuto, auto, paTexte, pvTexte, pa, pv, prop, retained, raison, selected } = row
  const query = row.query
  const results = useMemo(
    () => (!product && index && query.trim().length >= 2 ? searchMediciel(index, query, 6) : []),
    [product, index, query],
  )
  const quantite = Number(claim.quantite).toLocaleString('fr-FR')
  // « Produit non choisi » a son propre message (la recherche) et « prix qui
  // manque » est déjà dit par les champs (« À saisir ») ; toutes les autres
  // raisons (statut, quantité, prix trop grand…) se disent ici.
  const problem = raison && raison !== 'Le produit Médiciel n’est pas choisi.' && !/manque/.test(raison) ? raison : ''

  return (
    <li
      style={{
        listStyle: 'none',
        padding: '14px clamp(14px, 4vw, 22px) 16px',
        boxShadow: 'inset 0 -1px 0 var(--color-divider)',
        background: inFile ? 'color-mix(in srgb, var(--color-accent) 6%, transparent)' : 'transparent',
      }}
    >
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'baseline', gap: '4px 10px' }}>
        <span className="num" style={{ fontSize: 15, fontWeight: 600 }}>{quantite} ×</span>
        <span style={{ fontSize: 15, fontWeight: 500, minWidth: 0, overflowWrap: 'anywhere' }}>{claim.designation}</span>
        {inFile && <Pill color="var(--color-accent)">dans le fichier</Pill>}
      </div>
      <div className="num" style={{ fontSize: 12, color: 'var(--color-neutral-500)', marginTop: 3, overflowWrap: 'anywhere' }}>
        {ageText(claim, today)}
        {claim.bl_reference ? ` · facture ${claim.bl_reference}` : ''}
      </div>

      {product ? (
        <div style={{ marginTop: 10 }}>
          <div style={kicker}>Produit Médiciel</div>
          <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '4px 12px', marginTop: 4 }}>
            <div style={{ flex: '1 1 220px', minWidth: 0 }}>
              <div style={{ fontSize: 14, fontWeight: 500, overflowWrap: 'anywhere' }}>{product.produit}</div>
              <div className="num" style={{ fontSize: 12, color: 'var(--color-neutral-400)', marginTop: 2 }}>
                {String(product.code ?? '').trim() ? `code ${product.code}` : 'pas de code Médiciel'}
                {` · stock actuel : ${Number(product.stockTotal ?? 0).toLocaleString('fr-FR')}`}
                {usingAuto && auto.by === 'code' ? ' · retrouvé par son code' : ''}
                {usingAuto && auto.by === 'libelle' ? ' · retrouvé par son nom' : ''}
              </div>
            </div>
            {!locked && <Btn onClick={() => onChangeProduct(claim.id)}>Changer de produit</Btn>}
          </div>
          {usingAuto && auto.codeDiffere && (
            <div style={{ ...warnBox, marginTop: 8, fontSize: 12.5 }}>
              Attention : même nom, mais pas le même code. La réclamation dit {claim.code_mediciel}, Médiciel dit {product.code}.
              Vérifiez que c’est le bon produit avant de le mettre en stock.
            </div>
          )}
        </div>
      ) : (
        <div style={{ marginTop: 10 }}>
          <Field label="Produit Médiciel : cherchez son nom">
            <input
              value={query}
              onChange={(e) => onQuery(claim.id, e.target.value)}
              disabled={locked}
              autoComplete="off"
              style={inputStyle}
            />
          </Field>
          {results.length > 0 && (
            <div style={{ border: '1px solid var(--color-divider)', background: 'var(--color-bg)', marginTop: 6 }}>
              {results.map((r, i) => (
                <button
                  key={`${i}|${r.item.code}|${r.item.produit}`}
                  type="button"
                  disabled={locked}
                  onClick={() => onPick(claim.id, r.item)}
                  style={{
                    display: 'block',
                    width: '100%',
                    minHeight: 44,
                    padding: '8px 10px',
                    textAlign: 'left',
                    border: 0,
                    boxShadow: 'inset 0 -1px 0 var(--color-divider)',
                    background: 'transparent',
                    color: 'var(--color-text)',
                    fontFamily: 'inherit',
                    fontSize: 13.5,
                    cursor: 'pointer',
                  }}
                >
                  <span style={{ display: 'block', overflowWrap: 'anywhere' }}>{r.item.produit}</span>
                  <span className="num" style={{ display: 'block', fontSize: 12, color: 'var(--color-neutral-500)' }}>
                    {String(r.item.code ?? '').trim() ? `code ${r.item.code}` : 'pas de code Médiciel'} · stock actuel :{' '}
                    {Number(r.item.stockTotal ?? 0).toLocaleString('fr-FR')}
                  </span>
                </button>
              ))}
            </div>
          )}
          {!index ? null : query.trim().length < 2 ? (
            <div style={{ fontSize: 12, color: 'var(--color-neutral-500)', marginTop: 6 }}>
              Tapez au moins 2 lettres du nom du produit.
            </div>
          ) : (
            results.length === 0 && (
              <div role="status" style={{ ...warnBox, marginTop: 8, fontSize: 12.5 }}>
                Produit introuvable dans Médiciel : créez-le d’abord dans Médiciel, puis rechargez l’export du stock.
              </div>
            )
          )}
        </div>
      )}

      {product && (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 12, marginTop: 12 }}>
          <Field
            label="Prix d’achat HT (F)"
            error={pa.error}
            hint={pa.value !== null && prop.paSource && paTexte === String(prop.paFcfa) ? sourceText[prop.paSource] : pa.value === null ? 'À saisir' : undefined}
          >
            <input
              value={paTexte}
              onChange={(e) => onPa(claim.id, e.target.value)}
              disabled={locked}
              inputMode="numeric"
              autoComplete="off"
              style={inputStyle}
            />
          </Field>
          <Field
            label="Prix de vente TTC (F)"
            error={pv.error}
            hint={pv.value !== null && prop.pvSource && pvTexte === String(prop.pvFcfa) ? sourceText[prop.pvSource] : pv.value === null ? 'À saisir' : undefined}
          >
            <input
              value={pvTexte}
              onChange={(e) => onPv(claim.id, e.target.value)}
              disabled={locked}
              inputMode="numeric"
              autoComplete="off"
              style={inputStyle}
            />
          </Field>
        </div>
      )}

      {problem && (
        <div role="status" style={{ fontSize: 12.5, color: 'var(--color-warn)', marginTop: 8, lineHeight: 1.4 }}>{problem}</div>
      )}

      <CheckRow
        checked={selected}
        disabled={locked || !retained}
        onChange={(v) => onCheck(claim.id, v)}
        label="Mettre en stock"
        ariaLabel={`Mettre en stock : ${quantite} × ${claim.designation}`}
      />
    </li>
  )
}

/* ------------------------------------------------------------------ *
 * La fenêtre
 * ------------------------------------------------------------------ */

/**
 * `baseAJour` : false quand la migration SQL de l'étape 3 n'est pas passée (voir
 * etape3Presente). Rien ne pourrait alors être enregistré : on ne laisse pas
 * télécharger le fichier (il serait importé dans Médiciel, donc une vraie entrée
 * en stock, sans que l'appli puisse la suivre). `onClose(saved, ids)` : `ids` =
 * les réclamations enregistrées (le parent ne doit plus les reproposer, même si
 * la relecture de sa liste échoue).
 */
export function StockEntryPanel({ claims, catalogue, supplierName, baseAJour = true, onClose }) {
  const titleId = useId()
  const panelRef = useRef(null)
  const busyRef = useRef(false) // anti double-clic : bloque avant même que l'état ait réagi
  const savedRef = useRef(false)
  const savedIdsRef = useRef(new Set())
  const compteurRef = useRef(0)
  const requestedRef = useRef(new Set())
  // Figé à l'ouverture : tous les « il y a N j » de la fenêtre partent de la même date.
  const [today] = useState(() => new Date())

  const [uploaded, setUploaded] = useState(null)
  const [uploadBusy, setUploadBusy] = useState(false)
  const [changing, setChanging] = useState(false) // « Choisir un autre fichier » : l'ancien reste affiché jusqu'à ce que le nouveau soit lu
  const [uploadError, setUploadError] = useState('')
  const [rowState, setRowState] = useState({})
  const [latest, setLatest] = useState({})
  const [file, setFile] = useState(null) // { reference, name, items, products } : le fichier téléchargé, pas encore enregistré
  const [doneIds, setDoneIds] = useState({}) // enregistrées pendant cette ouverture
  const [downloading, setDownloading] = useState(false)
  const [downloadError, setDownloadError] = useState('')
  const [confirming, setConfirming] = useState(false)
  const [confirmClose, setConfirmClose] = useState(false)
  const [busy, setBusy] = useState(false)
  const [report, setReport] = useState(null)

  // Le focus entre dans la fenêtre à l'ouverture (clavier, lecteur d'écran) et
  // revient où il était à la fermeture.
  useEffect(() => {
    const before = document.activeElement
    panelRef.current?.focus()
    return () => {
      if (before instanceof HTMLElement && before.isConnected) before.focus()
    }
  }, [])

  // La fenêtre est modale : le focus ne doit jamais en sortir. Quand un bouton
  // disparaît, le navigateur renvoie le focus au <body>, hors de onKeyDown :
  // Échap et le piège à focus ne marcheraient plus. On le ramène après chaque rendu.
  useEffect(() => {
    const panel = panelRef.current
    if (panel && !panel.contains(document.activeElement)) panel.focus()
  })

  // Une confirmation s'affiche en bas : le focus va sur son bouton « Retour »
  // (le choix par défaut n'est pas le geste définitif).
  useEffect(() => {
    if (!confirming && !confirmClose) return
    const retour = panelRef.current?.querySelector('[data-focus-me="true"]')
    if (retour instanceof HTMLElement) retour.focus()
  }, [confirming, confirmClose])

  /* ---- Catalogue Médiciel ---- */

  const cat = useMemo(() => {
    const base = Array.isArray(catalogue) && catalogue.length > 0 ? catalogue : uploaded || []
    return base.filter((p) => p && typeof p.produit === 'string' && p.produit !== '')
  }, [catalogue, uploaded])
  const fromProp = Array.isArray(catalogue) && catalogue.length > 0
  const index = useMemo(() => (cat.length > 0 ? buildSearchIndex(cat) : null), [cat])

  const onFileChosen = async (e) => {
    const chosen = e.target.files?.[0]
    if (!chosen) return
    setUploadBusy(true)
    setUploadError('')
    try {
      // xlsx est lourd : chargé seulement quand on en a besoin.
      const { parseMedicielExcel } = await import('../utils/excelParser.js')
      const list = await parseMedicielExcel(chosen)
      if (!list.length) throw new Error('aucun produit trouvé dans ce fichier')
      // Un nouvel export remplace l'ancien : les choix faits sur l'ancien (produit,
      // prix) ne valent plus, on repart de ce que dit le nouveau.
      if (cat.length > 0) setRowState({})
      setUploaded(list)
      setChanging(false)
    } catch (err) {
      setUploadError(`Ce fichier n’a pas pu être lu comme un export Médiciel du stock (${err?.message || 'erreur inconnue'}).`)
    } finally {
      setUploadBusy(false)
    }
  }

  /* ---- Les lignes ---- */

  const autoById = useMemo(() => new Map((claims || []).filter(Boolean).map((c) => [c.id, matchCatalogue(c, cat)])), [claims, cat])

  // Le produit retenu d'une ligne : le choix de la personne s'il existe (même
  // « aucun »), sinon le rapprochement EXACT du catalogue. Jamais d'approximation.
  const chosenById = useMemo(() => {
    const m = new Map()
    for (const c of claims || []) {
      if (!c) continue
      const st = rowState[c.id]
      m.set(c.id, st && Object.hasOwn(st, 'product') ? st.product : autoById.get(c.id)?.product ?? null)
    }
    return m
  }, [claims, rowState, autoById])

  // Les produits sans prix d'achat dans Médiciel : on lit leur dernier prix
  // connu, EN UN SEUL appel groupé (lecture seule, silencieux si ça échoue :
  // la personne saisit alors le prix).
  const wantedKey = useMemo(() => {
    const codes = new Set()
    for (const p of chosenById.values()) {
      const code = String(p?.code ?? '').trim()
      if (code && !(Number(p.prixAchatHT) > 0)) codes.add(code)
    }
    return [...codes].join('\u0000')
  }, [chosenById])

  useEffect(() => {
    const todo = (wantedKey ? wantedKey.split('\u0000') : []).filter((c) => !requestedRef.current.has(c))
    if (todo.length === 0) return
    for (const c of todo) requestedRef.current.add(c)
    // Pas de drapeau « annulé » : en mode strict, le premier passage serait
    // annulé alors que le second ne redemanderait rien (codes déjà notés).
    fetchLatestPrices(todo)
      .then((found) => setLatest((prev) => ({ ...prev, ...found })))
      .catch(() => {})
  }, [wantedKey])

  const visibleClaims = useMemo(() => (claims || []).filter((c) => c && !doneIds[c.id]), [claims, doneIds])

  const rows = useMemo(
    () =>
      visibleClaims.map((claim) => {
        const st = rowState[claim.id] || {}
        const auto = autoById.get(claim.id) || AUCUN_MATCH
        const product = chosenById.get(claim.id) ?? null
        const usingAuto = !Object.hasOwn(st, 'product') && auto.product !== null
        const code = String(product?.code ?? '').trim()
        const prop = proposePrices(product, code ? latest[code] : undefined)
        const paTexte = st.paText ?? (prop.paFcfa !== null ? String(prop.paFcfa) : '')
        const pvTexte = st.pvText ?? (prop.pvFcfa !== null ? String(prop.pvFcfa) : '')
        const pa = lireFcfa(paTexte)
        const pv = lireFcfa(pvTexte)
        const item = { claim, product, paFcfa: pa.value, pvFcfa: pv.value }
        // Le MÊME contrôle que celui du fichier et de l'événement : la case ne
        // se coche que si la ligne entrerait dans le fichier.
        const verdict = buildStockEntryProducts([item])
        const retained = verdict.products.length === 1
        return {
          claim,
          item,
          product,
          auto,
          usingAuto,
          prop,
          paTexte,
          pvTexte,
          pa,
          pv,
          retained,
          raison: retained ? '' : verdict.ignored[0]?.raison || '',
          query: st.query ?? claim.designation,
          selected: retained && (st.checked ?? true),
        }
      }),
    [visibleClaims, rowState, autoById, chosenById, latest],
  )

  const patchRow = (id, patch) => setRowState((s) => ({ ...s, [id]: { ...(s[id] || {}), ...patch } }))
  const pickProduct = (id, product) =>
    patchRow(id, { product, paText: undefined, pvText: undefined, query: undefined, checked: undefined })
  const changeProduct = (id) =>
    patchRow(id, { product: null, paText: undefined, pvText: undefined, query: undefined, checked: undefined })

  /* ---- Totaux : ceux du fichier, ou de la sélection tant qu'il n'y a pas de fichier ---- */

  const selectedItems = useMemo(() => rows.filter((r) => r.selected).map((r) => r.item), [rows])
  const itemsForTotals = file ? file.items : selectedItems
  const totals = useMemo(() => stockEntryTotals(itemsForTotals), [itemsForTotals])
  const fileIds = useMemo(() => new Set((file?.items || []).map((i) => i.claim.id)), [file])

  const suppliers = useMemo(
    () => [...new Set((claims || []).filter(Boolean).map((c) => supplierKey(c.supplier_name)).filter(Boolean))],
    [claims],
  )
  const fournisseur =
    supplierName && String(supplierName).trim()
      ? String(supplierName).trim()
      : suppliers.length === 1
        ? String(claims.find((c) => c && supplierKey(c.supplier_name) === suppliers[0]).supplier_name).trim()
        : ''

  /* ---- Étape 1 : le fichier (aucune écriture en base) ---- */

  const download = async () => {
    if (busyRef.current || downloading || !baseAJour) return
    setDownloading(true)
    setDownloadError('')
    try {
      const { generateXlsxBlob, downloadXlsx } = await import('../utils/csvGenerator.js')
      let f = file
      if (!f) {
        const { products } = buildStockEntryProducts(selectedItems)
        if (products.length === 0) return
        const reference = nouvelleReference(compteurRef)
        f = {
          reference,
          name: `MISE-EN-STOCK-${fileSlug(fournisseur)}-${reference}.xlsx`,
          items: selectedItems,
          products,
        }
      }
      // Le n° de facture et le n° de commande du fichier : la même référence,
      // qui est aussi celle qu'on enregistre ensuite dans le journal.
      downloadXlsx(generateXlsxBlob(f.products, f.reference, f.reference), f.name)
      if (!file) setFile(f)
      setReport(null)
    } catch (err) {
      setDownloadError(`Le fichier n’a pas pu être préparé : ${err?.message || 'erreur inconnue'}.`)
    } finally {
      setDownloading(false)
    }
  }

  /* ---- Étape 2 : l'écriture, une réclamation à la fois ---- */

  const save = async () => {
    if (busyRef.current || !file) return
    busyRef.current = true
    setBusy(true)
    setReport(null)
    const saisiPar = loadSaisiPar()
    try {
      // La liste est relue JUSTE avant d'écrire : une réclamation peut avoir
      // été traitée par un collègue depuis l'ouverture de la fenêtre.
      let fresh
      try {
        fresh = await fetchReclamations()
      } catch (err) {
        setReport({ kind: 'error', lines: [`La liste des réclamations n’a pas pu être relue (${err.message}). Rien n’est enregistré : réessayez.`] })
        return
      }
      const byId = new Map(fresh.map((c) => [c.id, c]))
      const ok = []
      const failed = []
      let baseKO = false
      for (const it of file.items) {
        const nom = `${Number(it.claim.quantite).toLocaleString('fr-FR')} × ${it.claim.designation}`
        const current = byId.get(it.claim.id)
        if (!current) {
          failed.push({ it, nom, message: 'Cette réclamation n’existe plus dans la liste.' })
          continue
        }
        if (current.statut !== 'ouverte') {
          failed.push({
            it,
            nom,
            message: `Déjà traitée par un collègue (${STATUT_LABELS[current.statut] || current.statut}) : rien n’a été écrit. Cette ligne est dans le fichier : vérifiez dans Médiciel qu’elle n’est pas entrée deux fois.`,
          })
          continue
        }
        try {
          const { reclamationId, payload } = buildMisEnStockEvent(
            { claim: current, product: it.product, paFcfa: it.paFcfa, pvFcfa: it.pvFcfa },
            { reference: file.reference, saisiPar },
          )
          await addEvent(reclamationId, payload)
          ok.push(it)
        } catch (err) {
          if (baseNonAJour(err)) {
            baseKO = true
            break // toutes les suivantes échoueraient pareil
          }
          failed.push({ it, nom, message: err?.message || 'Erreur inconnue.' })
        }
      }

      if (ok.length > 0) {
        savedRef.current = true
        for (const it of ok) savedIdsRef.current.add(it.claim.id)
        setDoneIds((d) => ({ ...d, ...Object.fromEntries(ok.map((it) => [it.claim.id, true])) }))
      }
      // Ce qui reste dans le fichier = ce qui n'est pas encore enregistré. La
      // personne a affirmé que le fichier était importé : il l'est donc déjà dans
      // Médiciel (`imported`), et l'écran ne doit plus proposer de le retélécharger
      // ni de le « retirer » (voir le pied de fenêtre).
      const reste = file.items.filter((it) => !ok.includes(it))
      setFile(reste.length > 0 ? { ...file, imported: true, items: reste, products: buildStockEntryProducts(reste).products } : null)

      if (baseKO) {
        setReport({
          kind: 'error',
          lines: [
            MSG_BASE_PAS_A_JOUR,
            'Si le fichier est déjà dans Médiciel, ne l’importez pas une seconde fois : demandez la mise à jour de la base, puis réessayez ici.',
          ],
        })
      } else if (failed.length > 0) {
        setReport({
          kind: ok.length > 0 ? 'warn' : 'error',
          lines: [
            ok.length > 0 ? `${ok.length} ligne${plural(ok.length, '', 's')} enregistrée${plural(ok.length, '', 's')}.` : 'Rien n’a pu être enregistré.',
            `${failed.length} ligne${plural(failed.length, '', 's')} non enregistrée${plural(failed.length, '', 's')} : le fichier est déjà dans Médiciel, ne le réimportez pas. Réessayez l’enregistrement.`,
          ],
          failed,
        })
      } else {
        setReport({
          kind: 'ok',
          lines: [`${ok.length} ligne${plural(ok.length, '', 's')} enregistrée${plural(ok.length, '', 's')} : ${plural(ok.length, 'elle passe', 'elles passent')} à « Mise en stock ».`],
        })
      }
    } finally {
      busyRef.current = false
      setBusy(false)
      setConfirming(false)
      panelRef.current?.querySelector('[data-scroll-body]')?.scrollTo?.({ top: 0 })
    }
  }

  /* ---- Fermeture et clavier ---- */

  // `ids` : les réclamations enregistrées, pour que le parent ne les repropose
  // jamais (même si la relecture de sa liste échoue ensuite).
  const fermer = () => onClose(savedRef.current, [...savedIdsRef.current])

  const requestClose = () => {
    if (busyRef.current) return
    // Un fichier téléchargé qui n'est pas marqué « importé » serait perdu de
    // vue : on demande avant de fermer. Une fois la question posée, un clic sur le
    // fond ou sur la croix n'y répond PAS : seul « Fermer quand même » ferme (un
    // double clic ne doit jamais perdre le suivi d'un fichier peut-être importé).
    if (file) {
      if (!confirmClose) {
        setConfirmClose(true)
        setConfirming(false)
      }
      return
    }
    fermer()
  }

  const onKeyDown = (e) => {
    // Les touches de la fenêtre ne doivent pas atteindre les raccourcis du plan
    // de travail (↑↓/Entrée sur la ligne sélectionnée, ⌘K).
    e.stopPropagation()
    if (e.key === 'Escape') {
      e.preventDefault()
      if (confirmClose) setConfirmClose(false)
      else if (confirming) setConfirming(false)
      else requestClose()
      return
    }
    if (e.key !== 'Tab') return
    // Piège à focus : le fond est masqué, le Tab ne doit pas s'y perdre.
    const items = [...(panelRef.current?.querySelectorAll(FOCUSABLE) || [])]
    if (!items.length) return
    const first = items[0]
    const last = items[items.length - 1]
    const active = document.activeElement
    if (e.shiftKey && (active === first || active === panelRef.current)) {
      e.preventDefault()
      last.focus()
    } else if (!e.shiftKey && active === last) {
      e.preventDefault()
      first.focus()
    }
  }

  // Le focus peut tomber sur <body> sans nouveau rendu (un champ qui devient
  // inactif le perd après coup, une fois le fichier téléchargé) : le gestionnaire
  // ci-dessus ne verrait plus Échap ni Tab. On écoute donc aussi au niveau du
  // document, mais seulement pour les touches dont la cible est hors de la fenêtre :
  // on ramène le focus dedans, puis on traite la touche comme d'habitude.
  const keyRef = useRef(null)
  useEffect(() => {
    keyRef.current = onKeyDown
  })
  useEffect(() => {
    const surDocument = (e) => {
      const panel = panelRef.current
      if (!panel || panel.contains(e.target)) return
      panel.focus()
      keyRef.current?.(e)
    }
    document.addEventListener('keydown', surDocument, true)
    return () => document.removeEventListener('keydown', surDocument, true)
  }, [])

  const locked = file !== null
  const aucune = !(claims || []).some(Boolean)
  const toutFait = !aucune && visibleClaims.length === 0
  const nbSelected = selectedItems.length

  return (
    <div style={{ position: 'fixed', inset: 0, zIndex: 60, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
      <div
        aria-hidden="true"
        onClick={requestClose}
        style={{ position: 'absolute', inset: 0, background: 'color-mix(in srgb, var(--color-bg) 70%, transparent)' }}
      />
      <section
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        onKeyDown={onKeyDown}
        style={{
          position: 'relative',
          display: 'flex',
          flexDirection: 'column',
          width: 'min(760px, 100vw)',
          height: 'min(100dvh, 920px)',
          background: 'var(--color-bg)',
          color: 'var(--color-text)',
          boxShadow: 'var(--shadow-lg)',
          outline: 'none',
        }}
      >
        <header
          style={{
            flex: 'none',
            display: 'flex',
            alignItems: 'flex-start',
            gap: 10,
            padding: '14px clamp(14px, 4vw, 22px) 12px',
            boxShadow: '0 1px 0 var(--color-divider)',
          }}
        >
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={kicker}>Livré non facturé</div>
            <h2 id={titleId} style={{ margin: '2px 0 0', fontFamily: 'var(--font-heading)', fontSize: 19, fontWeight: 500, overflowWrap: 'anywhere' }}>
              Mettre en stock{fournisseur ? ` — ${fournisseur}` : ''}
            </h2>
          </div>
          <button
            type="button"
            onClick={requestClose}
            aria-label="Fermer la mise en stock"
            style={{
              flex: 'none',
              width: 44,
              height: 44,
              border: '1px solid var(--color-divider)',
              background: 'transparent',
              color: 'var(--color-neutral-200)',
              fontSize: 20,
              lineHeight: 1,
              cursor: 'pointer',
            }}
          >
            ×
          </button>
        </header>

        <div data-scroll-body style={{ flex: 1, minHeight: 0, overflowY: 'auto', overscrollBehavior: 'contain' }}>
          <div style={{ padding: '14px clamp(14px, 4vw, 22px) 4px' }}>
            <div style={{ fontSize: 13.5, color: 'var(--color-neutral-300)', lineHeight: 1.5 }}>
              Reçus sans être facturés depuis plus de 60 jours : on les met en stock.
            </div>
            <details style={{ marginTop: 8, fontSize: 12.5, color: 'var(--color-neutral-400)', lineHeight: 1.5 }}>
              <summary style={{ cursor: 'pointer', padding: '13px 0' }}>Comment ça marche ?</summary>
              <ol style={{ margin: '6px 0 0', paddingLeft: 20 }}>
                <li>Vérifiez le produit et les prix de chaque ligne.</li>
                <li>Téléchargez le fichier et importez-le dans Médiciel.</li>
                <li>Revenez ici dire que c’est fait : les réclamations passent à « Mise en stock ».</li>
              </ol>
              <div style={{ marginTop: 4 }}>Rien n’est enregistré avant cette dernière étape.</div>
            </details>
          </div>

          {!baseAJour && (
            <div style={{ padding: '14px clamp(14px, 4vw, 22px) 0' }}>
              <div role="alert" style={warnBox}>
                La base n’est pas encore mise à jour : rien ne peut être enregistré pour l’instant, donc le fichier Médiciel n’est
                pas proposé. Prévenez la personne qui gère la base, puis rouvrez cette fenêtre.
              </div>
            </div>
          )}

          {aucune && (
            <div style={{ padding: '14px clamp(14px, 4vw, 22px)' }}>
              <div style={boxBase}>Aucune réclamation à mettre en stock pour l’instant.</div>
            </div>
          )}

          {!aucune && (cat.length === 0 || changing) && (
            <div style={{ padding: '14px clamp(14px, 4vw, 22px)' }}>
              <Field
                label="Export Médiciel du stock (celui que vous chargez à l’import)"
                hint="Le fichier reste dans votre navigateur : il n’est envoyé nulle part."
              >
                <input
                  type="file"
                  accept=".xlsx,.xls"
                  disabled={uploadBusy}
                  onChange={onFileChosen}
                  style={{ ...inputStyle, padding: '8px 10px' }}
                />
              </Field>
              {changing && !uploadBusy && (
                <div style={{ marginTop: 8 }}>
                  <Btn onClick={() => { setChanging(false); setUploadError('') }}>Garder le fichier actuel</Btn>
                </div>
              )}
              {uploadBusy && <div style={{ fontSize: 12.5, color: 'var(--color-neutral-400)', marginTop: 8 }}>Lecture du fichier…</div>}
              {uploadError && (
                <div role="alert" style={{ ...errorBox, marginTop: 10 }}>
                  {uploadError}
                </div>
              )}
            </div>
          )}

          {cat.length > 0 && !fromProp && !changing && (
            <div style={{ padding: '10px clamp(14px, 4vw, 22px) 0', display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '4px 12px' }}>
              <span className="num" style={{ fontSize: 12.5, color: 'var(--color-neutral-400)' }}>
                Export Médiciel chargé : {cat.length.toLocaleString('fr-FR')} produits.
              </span>
              {!locked && <Btn onClick={() => { setChanging(true); setUploadError('') }}>Choisir un autre fichier</Btn>}
            </div>
          )}

          {cat.length > 0 && (
            <ul style={{ margin: '12px 0 0', padding: 0 }}>
              {rows.map((row) => (
                <StockRow
                  key={row.claim.id}
                  row={row}
                  index={index}
                  today={today}
                  locked={locked}
                  inFile={fileIds.has(row.claim.id)}
                  onPick={pickProduct}
                  onChangeProduct={changeProduct}
                  onQuery={(id, text) => patchRow(id, { query: text })}
                  onPa={(id, text) => patchRow(id, { paText: text })}
                  onPv={(id, text) => patchRow(id, { pvText: text })}
                  onCheck={(id, value) => patchRow(id, { checked: value })}
                />
              ))}
            </ul>
          )}

          {cat.length > 0 && toutFait && (
            <div style={{ padding: '14px clamp(14px, 4vw, 22px)' }}>
              <div style={okBox}>Tout est enregistré. Vous pouvez fermer cette fenêtre.</div>
            </div>
          )}
        </div>

        <footer
          style={{
            flex: 'none',
            maxHeight: '58dvh',
            overflowY: 'auto',
            padding: '12px clamp(14px, 4vw, 22px) calc(14px + env(safe-area-inset-bottom, 0px))',
            background: 'var(--color-bg)',
            boxShadow: '0 -1px 0 var(--color-divider)',
          }}
        >
          {report && (
            <div
              role={report.kind === 'error' ? 'alert' : 'status'}
              style={{ ...(report.kind === 'ok' ? okBox : report.kind === 'warn' ? warnBox : errorBox), marginBottom: 12 }}
            >
              {report.lines.map((l) => (
                <div key={l}>{l}</div>
              ))}
              {report.failed && report.failed.length > 0 && (
                <ul style={{ margin: '6px 0 0', paddingLeft: 18 }}>
                  {report.failed.map((f) => (
                    <li key={f.it.claim.id} style={{ overflowWrap: 'anywhere' }}>
                      <strong>{f.nom}</strong> — {f.message}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}

          {downloadError && (
            <div role="alert" style={{ ...errorBox, marginBottom: 12 }}>
              {downloadError}
            </div>
          )}

          {confirmClose ? (
            <div style={{ ...warnBox }}>
              {file?.imported ? (
                <div>
                  Le fichier <strong>{file.reference}</strong> est déjà dans Médiciel, mais {file.items.length} ligne
                  {plural(file.items.length, ' n’est pas enregistrée', 's ne sont pas enregistrées')} ici. Si vous fermez,{' '}
                  {plural(file.items.length, 'elle sera reproposée', 'elles seront reproposées')} : ne réimportez pas ce fichier,
                  le stock serait compté deux fois.
                </div>
              ) : (
                <div>
                  Le fichier <strong>{file?.reference}</strong> n’est pas marqué comme importé. Si vous l’avez importé dans Médiciel,
                  enregistrez-le d’abord ici : sinon ces produits ne seront plus suivis.
                </div>
              )}
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 10 }}>
                <Btn focusMe onClick={() => setConfirmClose(false)}>Rester ici</Btn>
                <Btn variant="warn" onClick={fermer}>Fermer quand même</Btn>
              </div>
            </div>
          ) : confirming ? (
            <div style={{ ...warnBox }}>
              <div style={{ color: 'var(--color-text)' }}>
                C’est définitif : {totals.lignes} ligne{plural(totals.lignes, '', 's')} {plural(totals.lignes, 'passera', 'passeront')} à « Mise en stock ».
              </div>
              <div style={{ fontSize: 12.5, marginTop: 4 }}>
                Vérifiez que le fichier <strong>{file?.reference}</strong> est bien importé dans Médiciel.
              </div>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 10 }}>
                <Btn focusMe disabled={busy} onClick={() => setConfirming(false)}>Retour</Btn>
                <Btn variant="primary" disabled={busy} onClick={save}>
                  {busy ? 'Enregistrement…' : `Oui, enregistrer ${totals.lignes} ligne${plural(totals.lignes, '', 's')}`}
                </Btn>
              </div>
            </div>
          ) : (
            cat.length > 0 &&
            !toutFait &&
            !aucune && (
              <>
                <div className="num" style={{ fontSize: 13, color: 'var(--color-neutral-200)', lineHeight: 1.5 }} aria-live="polite">
                  {totals.lignes} ligne{plural(totals.lignes, '', 's')} sur {file ? file.items.length : rows.length}
                  {' · '}
                  {totals.unites.toLocaleString('fr-FR')} unité{plural(totals.unites, '', 's')}
                  {' · '}achat {fmtF(totals.valeurAchatFcfa)} F{' · '}vente {fmtF(totals.valeurVenteFcfa)} F
                </div>
                {file?.imported ? (
                  // Le fichier est DÉJÀ dans Médiciel (enregistrement partiel ou refusé) :
                  // un seul geste, réessayer d'enregistrer. Ni « retélécharger », ni « le retirer ».
                  <>
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 10 }}>
                      <Btn variant="primary" disabled={busy} onClick={() => setConfirming(true)}>
                        Réessayer l’enregistrement ({file.items.length} ligne{plural(file.items.length, '', 's')})
                      </Btn>
                      <Btn disabled={busy} onClick={requestClose}>Fermer</Btn>
                    </div>
                    <div style={{ fontSize: 12.5, color: 'var(--color-neutral-400)', marginTop: 8, lineHeight: 1.5 }}>
                      Fichier <strong>{file.reference}</strong> déjà dans Médiciel : ne le réimportez pas.
                    </div>
                  </>
                ) : (
                  <>
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 10 }}>
                      <Btn variant="primary" disabled={downloading || busy || !baseAJour || (!file && nbSelected === 0)} onClick={download}>
                        {downloading
                          ? 'Préparation du fichier…'
                          : file
                            ? `Télécharger de nouveau le fichier (${file.items.length} ligne${plural(file.items.length, '', 's')})`
                            : `1. Télécharger le fichier Médiciel (${nbSelected} ligne${plural(nbSelected, '', 's')})`}
                      </Btn>
                      <Btn disabled={!file || busy} onClick={() => { setConfirming(true); setReport(null) }}>
                        2. J’ai importé le fichier dans Médiciel : enregistrer
                      </Btn>
                    </div>
                    <div style={{ fontSize: 12.5, color: 'var(--color-neutral-400)', marginTop: 8, lineHeight: 1.5 }}>
                      {file ? (
                        <>
                          Fichier <strong>{file.reference}</strong> prêt. Importez-le dans Médiciel, puis revenez ici.{' '}
                          <button
                            type="button"
                            onClick={() => { setFile(null); setReport(null) }}
                            disabled={busy}
                            style={{ border: 0, background: 'transparent', color: 'var(--color-neutral-300)', textDecoration: 'underline', cursor: 'pointer', fontFamily: 'inherit', fontSize: 12.5, minHeight: 44, display: 'inline-flex', alignItems: 'center', padding: 0 }}
                          >
                            Je ne l’ai pas importé : le retirer
                          </button>
                        </>
                      ) : (
                        'Importez ce fichier dans Médiciel, puis revenez ici.'
                      )}
                    </div>
                  </>
                )}
              </>
            )
          )}

          {(toutFait || aucune || cat.length === 0) && !confirmClose && (
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
              <Btn onClick={requestClose}>Fermer</Btn>
            </div>
          )}
        </footer>
      </section>
    </div>
  )
}
