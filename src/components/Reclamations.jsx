import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { fmtEur, fmtEurUnit, fmtF } from '../blConstants.js'
import { supabase } from '../utils/supabaseClient.js'
import { PrimaryButton, SecondaryButton } from './HomeScreen.jsx'
import { StockEntryPanel } from './ReclamationsStock.jsx'
import {
  DELAI_DECISION_JOURS,
  DELAI_RELANCE_JOURS,
  MSG_CONFUSION_IDENTIQUE,
  STATUT_LABELS,
  TYPE_HINTS,
  TYPE_LABELS,
  alertState,
  alertsSummary,
  bulkConfirmationSentence,
  buildDeduitEvent,
  buildWhatsappMessage,
  canonicalSupplierName,
  claimsForRelance,
  claimsToConfirm,
  claimsToStock,
  cleanSupplierName,
  daysSince,
  deductionAmount,
  etape3Presente,
  findDuplicateClaims,
  formatDateFr,
  groupBySupplier,
  isActive,
  montantEur,
  parseNombreSaisi,
  sameProduct,
  supplierKey,
  validateClaimInput,
  whatsappUrl,
} from '../utils/reclamations.js'
import {
  addEvent,
  createConfusion,
  createReclamation,
  fetchBlLines,
  fetchRecentBls,
  fetchReclamations,
  fetchSupplierNames,
  searchProducts,
} from '../utils/reclamationsApi.js'

/**
 * « Réclamations fournisseur » (étape 1) — la liste de ce que le fournisseur
 * a mal facturé ou mal livré, et surtout : a-t-il VRAIMENT régularisé ?
 *
 * Tout est en lecture seule sauf l'ajout : une réclamation ou un événement
 * (relance, réglée, annulée…) s'AJOUTE, rien n'est jamais modifié ni effacé
 * (voir supabase-setup-reclamations.sql). L'écran n'écrit donc jamais « le
 * nouvel état » : il écrit un fait, et la vue `reclamations_suivi` en déduit
 * l'état.
 *
 * Pensé pour la chargée de réclamation qui saisit au déballage, parfois sur
 * téléphone : cartes qui se replient (pas de colonnes fixes), champs à 16 px
 * (iOS zoome sinon), gros boutons de choix.
 *
 * Étape 3 (décisions du titulaire, 15/12/2026) : à 30 jours on relance, à 60
 * jours on tranche — un « facturé non livré » se DÉDUIT de la facture suivante
 * du fournisseur, un « livré non facturé » se MET EN STOCK (fenêtre
 * ReclamationsStock.jsx). Les anciennes réclamations reprises d'Excel (« à
 * vérifier ») se confirment d'abord, en bloc ou une par une. Toute décision est
 * définitive : message d'avertissement + confirmation explicite avant chaque
 * écriture. Les tuiles et le bandeau « À faire » viennent d'alertsSummary SEUL
 * (jamais mélangé avec summarize, dont « à relancer » n'a pas le même sens).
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
  padding: 14,
  fontSize: 13,
  color: 'var(--color-neutral-400)',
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
const OK_TINT = 'color-mix(in srgb, var(--color-accent) 10%, transparent)'
const okBox = {
  ...boxBase,
  border: '1px solid color-mix(in srgb, var(--color-accent) 40%, transparent)',
  background: OK_TINT,
  color: 'var(--color-accent-200)',
}

const inputStyle = {
  width: '100%',
  padding: '9px 11px',
  border: '1px solid var(--color-divider)',
  background: 'var(--color-bg)',
  color: 'var(--color-text)',
  fontFamily: 'inherit',
  fontSize: 16,
}

// Couleur de l'ancienneté, selon l'état d'alerte (alertState). Jamais seule :
// le texte « à relancer » / « à trancher » l'accompagne (daltonisme, écran de
// téléphone au soleil). Une ancienne réclamation « à vérifier » n'est ni à
// relancer ni à trancher : il faut d'abord la confirmer, son âge se dit sans alerte.
const ALERT_COLOR = {
  recente: 'var(--color-neutral-300)',
  a_relancer: 'var(--color-warn)',
  a_trancher: 'var(--color-error)',
  relancee: 'var(--color-neutral-300)',
  a_verifier: 'var(--color-neutral-300)',
}
const ALERT_TEXT = { recente: '', a_relancer: ' · à relancer', a_trancher: ' · à trancher', relancee: ' · relancée', a_verifier: '' }
const RELANCEE_AUJOURDHUI = ' · relancée aujourd’hui'

// Couleur de la pastille de statut (le texte est toujours STATUT_LABELS).
const STATUT_COLOR = {
  a_verifier: 'var(--color-warn)',
  deduite: 'var(--color-accent)',
  mise_en_stock: 'var(--color-accent)',
}

const TYPE_COLOR = {
  facture_non_livre: 'var(--color-warn)',
  livre_non_facture: 'var(--color-accent)',
}

const STATUS_FILTERS = [
  { id: 'actives', label: 'Actives' },
  { id: 'afaire', label: 'À faire' },
  { id: 'terminees', label: 'Terminées' },
  { id: 'annulees', label: 'Annulées' },
  { id: 'toutes', label: 'Toutes' },
]

// « Terminées » = les trois façons de finir une réclamation sans l'annuler.
const TERMINEES = new Set(['reglee', 'deduite', 'mise_en_stock'])

const MSG_BASE_PAS_A_JOUR =
  "La base n'est pas encore à jour pour cette fonction. Rien n'est enregistré : la déduction n'a pas été prise en compte."

const EMPTY_PART = { designation: '', code_mediciel: '', cip: '', quantite: '1', prix: '', picked: false }

const SAISI_PAR_KEY = 'reclamations.saisiPar'

/* ------------------------------------------------------------------ *
 * Petits utilitaires locaux (rien de métier : la logique vit dans
 * utils/reclamations.js)
 * ------------------------------------------------------------------ */

/** « 12,5 » ou « 12.5 » -> 12.5 ; vide ou illisible -> NaN (jamais 0 en silence). */
function toNumber(text) {
  const s = String(text ?? '').trim().replace(',', '.')
  return s === '' ? NaN : Number(s)
}

/** Date locale 'YYYY-MM-DD' (toISOString() décalerait d'un jour le soir, en UTC). */
function isoDate(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

/** Un prix pour un champ de saisie : sans zéros inutiles, au plus 4 décimales. */
function fmtInput(n) {
  return String(Math.round(Number(n) * 10000) / 10000)
}

const norm = (s) => String(s ?? '').trim().toLowerCase()

function plural(n, one, many) {
  return n > 1 ? many : one
}

/**
 * Message d'une écriture de déduction qui échoue. Si la base n'a pas encore la
 * migration de l'étape 3 (colonne `montant_eur` inconnue, ou liste d'événements
 * trop courte), on le dit simplement plutôt que de montrer l'erreur technique.
 * L'erreur d'origine est dans `err.cause` (voir reclamationsApi.js).
 */
function messageEcriture(err) {
  const source = err?.cause || err
  const code = String(source?.code || '')
  const brut = String(source?.message || err?.message || '')
  if (
    code === 'PGRST204' ||
    code === '42703' ||
    code === '23514' ||
    /montant_eur|prix_achat_fcfa|prix_vente_fcfa|event_valide|champs_coherents|schema cache/i.test(brut)
  ) {
    return MSG_BASE_PAS_A_JOUR
  }
  return err?.message || 'Erreur inconnue.'
}

function loadSaisiPar() {
  try {
    return localStorage.getItem(SAISI_PAR_KEY) || ''
  } catch {
    return '' // stockage bloqué (navigation privée) : on repart simplement de vide
  }
}

function saveSaisiPar(value) {
  try {
    localStorage.setItem(SAISI_PAR_KEY, value)
  } catch {
    // Pas grave : le nom sera simplement à retaper la prochaine fois.
  }
}

/** Copie dans le presse-papiers, avec repli pour les navigateurs qui refusent l'API moderne. */
async function copyText(text) {
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    // On tente le repli ci-dessous.
  }
  try {
    const area = document.createElement('textarea')
    area.value = text
    area.setAttribute('readonly', '')
    area.style.position = 'fixed'
    area.style.opacity = '0'
    document.body.appendChild(area)
    area.select()
    const ok = document.execCommand('copy')
    document.body.removeChild(area)
    return ok
  } catch {
    return false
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
      .slice(0, 40) || 'FOURNISSEUR'
  )
}

function byDateAsc(a, b) {
  if (a.date_constat !== b.date_constat) return a.date_constat < b.date_constat ? -1 : 1
  return a.id - b.id
}

/**
 * Charge une donnée après un court délai de frappe, sans setState
 * synchrone dans l'effet : le résultat est rangé avec la clé de la requête
 * qui l'a produit, et n'est rendu que si cette clé est toujours la bonne
 * (donc jamais le résultat périmé d'une frappe précédente).
 */
function useDebouncedLoader(key, enabled, loader, delay = 350) {
  const [state, setState] = useState({ key: null, data: null, error: null })
  const loaderRef = useRef(loader)
  useEffect(() => {
    loaderRef.current = loader
  })
  useEffect(() => {
    if (!enabled) return undefined
    let cancelled = false
    const timer = setTimeout(() => {
      loaderRef
        .current()
        .then((data) => {
          if (!cancelled) setState({ key, data, error: null })
        })
        .catch((err) => {
          if (!cancelled) setState({ key, data: null, error: err.message })
        })
    }, delay)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [key, enabled, delay])
  const current = enabled && state.key === key
  return { data: current ? state.data : null, error: current ? state.error : null, loading: enabled && !current }
}

/* ------------------------------------------------------------------ *
 * Briques d'interface
 * ------------------------------------------------------------------ */

// PrimaryButton/SecondaryButton (accueil) n'ont ni `disabled` côté secondaire
// ni `type` : ce bouton local couvre les actions de ligne, les pastilles à
// choisir et les boutons à désactiver.
// Cible tactile : à 600 px de large et moins, les boutons de décision font au
// moins 44 px de haut (un doigt tombe sur « Réglée… » ou « Toujours ouverte » à 30 px).
// Une media query ne s'écrit pas en style en ligne : une petite feuille, rendue
// une fois par l'écran (voir <style> dans Reclamations).
const TOUCH_CSS = '@media (max-width: 600px) { .recl-touch { min-height: 44px; } }'

function Btn({ children, onClick, disabled, variant = 'secondary', small, pressed, title, touch }) {
  const palette = {
    primary: { border: 'var(--color-accent)', color: 'var(--color-accent)' },
    secondary: { border: 'var(--color-divider)', color: 'var(--color-neutral-200)' },
    danger: { border: 'color-mix(in srgb, var(--color-error) 50%, transparent)', color: 'var(--color-error)' },
  }[variant]
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      title={title}
      aria-pressed={pressed}
      className={touch ? 'recl-touch' : undefined}
      style={{
        padding: small ? '6px 10px' : '8px 14px',
        borderRadius: 'var(--radius-md)',
        border: `1px solid ${palette.border}`,
        background: pressed ? 'color-mix(in srgb, var(--color-accent) 16%, transparent)' : 'transparent',
        color: palette.color,
        fontFamily: 'inherit',
        fontSize: small ? 12.5 : 13,
        cursor: disabled ? 'not-allowed' : 'pointer',
        opacity: disabled ? 0.45 : 1,
        textAlign: 'left',
      }}
    >
      {children}
    </button>
  )
}

function Field({ label, hint, children, style }) {
  return (
    <label style={{ display: 'block', minWidth: 0, ...style }}>
      <div style={{ ...kicker, marginBottom: 5 }}>{label}</div>
      {children}
      {hint && <div style={{ fontSize: 11.5, color: 'var(--color-neutral-500)', marginTop: 4, lineHeight: 1.4 }}>{hint}</div>}
    </label>
  )
}

function Pill({ children, color, strike }) {
  return (
    <span
      style={{
        display: 'inline-block',
        padding: '2px 8px',
        border: `1px solid color-mix(in srgb, ${color} 55%, transparent)`,
        background: `color-mix(in srgb, ${color} 12%, transparent)`,
        color,
        fontSize: 11.5,
        whiteSpace: 'nowrap',
        textDecoration: strike ? 'line-through' : 'none',
      }}
    >
      {children}
    </span>
  )
}

function Notice({ notice, onDismiss }) {
  if (!notice) return null
  const isError = notice.kind === 'error'
  // Collé en haut pendant le défilement : on agit souvent tout en bas de la
  // liste, et sans cela le message de confirmation resterait hors de l'écran.
  // Fond opaque (la teinte seule laisserait transparaître la liste dessous).
  const tone = isError ? errorBox : { ...okBox, background: `linear-gradient(${OK_TINT}, ${OK_TINT}) var(--color-bg)` }
  return (
    <div
      role={isError ? 'alert' : 'status'}
      style={{ ...tone, position: 'sticky', top: 8, zIndex: 5, display: 'flex', gap: 12, alignItems: 'flex-start', marginBottom: 12 }}
    >
      <div style={{ flex: 1, minWidth: 0 }}>{notice.text}</div>
      <button
        type="button"
        onClick={onDismiss}
        aria-label="Fermer ce message"
        style={{ border: 0, background: 'transparent', color: 'inherit', cursor: 'pointer', fontSize: 16, lineHeight: 1 }}
      >
        ×
      </button>
    </div>
  )
}

/* ------------------------------------------------------------------ *
 * L'écran
 * ------------------------------------------------------------------ */

export function Reclamations({ onClose, supabaseStatus }) {
  const configured = Boolean(supabase)
  const unreachable = supabaseStatus === 'unreachable'

  const [claims, setClaims] = useState(null)
  const [loadError, setLoadError] = useState(null)
  const [reloadKey, setReloadKey] = useState(0)
  // « Aujourd'hui » figé à chaque chargement : les « il y a N j » de tout
  // l'écran partent de la même date, et le rendu reste pur.
  const [today, setToday] = useState(() => new Date())
  const [statusFilter, setStatusFilter] = useState('actives')
  const [supplierFilter, setSupplierFilter] = useState('')
  const [panel, setPanel] = useState(null) // null | 'create' | 'relance' | 'confirm'
  // La fenêtre de mise en stock : { claims, supplierName }. Rendue à côté de
  // l'écran (jamais dedans) : voir le contrat de ReclamationsStock.jsx.
  const [stock, setStock] = useState(null)
  const [notice, setNotice] = useState(null)
  const [saisiPar, setSaisiParState] = useState(loadSaisiPar)

  const setSaisiPar = useCallback((value) => {
    setSaisiParState(value)
    saveSaisiPar(value)
  }, [])

  // « Réessayer » doit se voir : on efface l'ancienne erreur AVANT de relire
  // (ici, dans le geste, pas dans l'effet), sinon le même message reste
  // affiché pendant tout l'essai et le bouton semble ne rien faire.
  const refresh = useCallback(() => {
    setLoadError(null)
    setReloadKey((k) => k + 1)
  }, [])

  useEffect(() => {
    // Même garde que « Fiabilité fournisseurs » : aucune requête quand le
    // projet est en pause, et un .catch() pour qu'un échec réseau ne laisse
    // pas l'écran bloqué sur « Chargement… ».
    if (!configured || unreachable) return undefined
    let cancelled = false
    fetchReclamations()
      .then((rows) => {
        if (cancelled) return
        setClaims(rows)
        setToday(new Date())
        setLoadError(null)
      })
      .catch((err) => {
        if (!cancelled) setLoadError(err.message)
      })
    return () => {
      cancelled = true
    }
  }, [configured, unreachable, reloadKey])

  const ready = configured && !unreachable && claims !== null

  const supplierNames = useMemo(() => (claims ? groupBySupplier(claims).map((g) => g.supplier) : []), [claims])

  // Le groupe d'une confusion, pour retrouver « l'autre ligne » même quand
  // le filtre l'a masquée.
  const groupIndex = useMemo(() => {
    const index = new Map()
    for (const c of claims || []) {
      if (!c.groupe_confusion) continue
      if (!index.has(c.groupe_confusion)) index.set(c.groupe_confusion, [])
      index.get(c.groupe_confusion).push(c)
    }
    return index
  }, [claims])

  const bySupplier = useMemo(() => {
    if (!claims) return []
    // Même clé que la liste des fournisseurs (groupBySupplier) : un nom écrit
    // avec une casse ou des espaces différents est le même fournisseur.
    const cle = supplierKey(supplierFilter)
    return cle ? claims.filter((c) => supplierKey(c.supplier_name) === cle) : claims
  }, [claims, supplierFilter])

  // Les alertes (30 j / 60 j) : alertsSummary SEUL, jamais mélangé avec
  // summarize. « Actives » n'y figure pas : on le compte ici, c'est simple.
  const alerts = useMemo(() => alertsSummary(bySupplier, today), [bySupplier, today])
  const activesCount = useMemo(() => bySupplier.filter(isActive).length, [bySupplier])

  const visible = useMemo(() => {
    const keep = {
      actives: (c) => isActive(c),
      // « À faire » = à relancer ou à trancher (pas les « à vérifier », qui ont leur bouton).
      afaire: (c) => {
        const etat = alertState(c, today)
        return etat === 'a_relancer' || etat === 'a_trancher'
      },
      terminees: (c) => TERMINEES.has(c.statut),
      annulees: (c) => c.statut === 'annulee',
      toutes: () => true,
    }[statusFilter]
    const list = bySupplier.filter(keep)
    // Les actives et les « à faire » : les plus anciennes d'abord, c'est ce qui presse.
    return statusFilter === 'actives' || statusFilter === 'afaire' ? [...list].sort(byDateAsc) : list
  }, [bySupplier, statusFilter, today])

  const items = useMemo(() => buildItems(visible), [visible])

  const togglePanel = (name) => setPanel((p) => (p === name ? null : name))

  // Un événement s'AJOUTE (jamais de modification) ; l'erreur remonte à la
  // carte qui l'a demandé, qui l'affiche à côté du bouton.
  const handleEvent = useCallback(
    async (ids, payload, okText) => {
      if (!configured || unreachable) throw new Error('Le service partagé est indisponible : rien n’a été enregistré.')
      await addEvent(ids, { ...payload, saisi_par: saisiPar.trim() || null })
      setNotice({ kind: 'ok', text: okText })
      refresh()
    },
    [configured, unreachable, saisiPar, refresh],
  )

  // La déduction d'un « facturé non livré » : l'événement est construit sur la
  // réclamation RELUE juste avant d'écrire (un collègue a pu la traiter entre-
  // temps ; buildDeduitEvent refuse alors tout seul une réclamation déjà
  // traitée). Définitif : l'erreur remonte à la carte, qui la montre.
  const handleDeduct = useCallback(
    async (claim, { blReference, unitPriceEur }, okText) => {
      if (!configured || unreachable) throw new Error('Le service partagé est indisponible : rien n’a été enregistré.')
      let fresh
      try {
        fresh = await fetchReclamations()
      } catch (err) {
        throw new Error(`La liste n’a pas pu être relue (${err.message}). Rien n’a été enregistré : réessayez.`)
      }
      const current = fresh.find((c) => c.id === claim.id)
      if (!current || current.statut !== 'ouverte') {
        refresh()
        throw new Error(
          current
            ? `Cette réclamation vient d’être traitée (${STATUT_LABELS[current.statut] || current.statut}). Rien n’a été enregistré ; la liste est mise à jour.`
            : 'Cette réclamation n’existe plus. Rien n’a été enregistré ; la liste est mise à jour.',
        )
      }
      const { reclamationId, payload } = buildDeduitEvent(
        { claim: current, unitPriceEur },
        { blReference, saisiPar: saisiPar.trim() || null },
      )
      try {
        await addEvent(reclamationId, payload)
      } catch (err) {
        throw new Error(messageEcriture(err), { cause: err })
      }
      setNotice({ kind: 'ok', text: okText })
      refresh()
    },
    [configured, unreachable, saisiPar, refresh],
  )

  // « Mettre en stock… » du bandeau : les « livré non facturé » confirmés de 60
  // jours et plus, du fournisseur choisi ou de tous.
  const openStockForView = () => {
    const list = claimsToStock(claims, supplierFilter || null, today)
    if (list.length === 0) return
    const fournisseurs = groupBySupplier(list)
    setStock({ claims: list, supplierName: supplierFilter || (fournisseurs.length === 1 ? fournisseurs[0].supplier : null) })
  }

  return (
    <div style={{ height: '100dvh', overflowY: 'auto', background: 'var(--color-bg)', color: 'var(--color-text)' }}>
      <style>{TOUCH_CSS}</style>
      <div style={{ maxWidth: 920, padding: '28px clamp(14px, 4vw, 40px) 60px' }}>
        <header style={{ display: 'flex', alignItems: 'center', gap: 14, marginBottom: 24, flexWrap: 'wrap' }}>
          <img src="/kemet-logo.svg" alt="Kemet Services" style={{ height: 34, width: 'auto', flex: 'none' }} />
          <div style={{ flex: '1 1 160px', minWidth: 0 }}>
            <div style={kicker}>Fournisseurs</div>
            <div style={{ fontFamily: 'var(--font-heading)', fontSize: 15 }}>Réclamations fournisseur</div>
          </div>
          <SecondaryButton onClick={onClose}>← Accueil</SecondaryButton>
        </header>

        <h3 style={{ margin: '0 0 6px', fontSize: 22, fontWeight: 500 }}>Le fournisseur a-t-il vraiment régularisé ?</h3>
        <p style={{ fontSize: 14, color: 'var(--color-neutral-400)', maxWidth: '62ch', marginBottom: 20, lineHeight: 1.5 }}>
          Ici, on note ce que le fournisseur a oublié de livrer ou de facturer, on le relance, et on coche quand c'est
          réglé. Rien n'est jamais effacé : chaque action s'ajoute à l'historique.
        </p>

        {!configured && (
          <div style={boxBase}>Mémoire d'équipe non configurée — voir .env (VITE_SUPABASE_URL).</div>
        )}

        {configured && unreachable && (
          <div style={warnBox}>
            Service indisponible — le projet Supabase semble en pause. Contactez le propriétaire du projet pour le
            relancer, ou réessayez plus tard. Rien ne peut être enregistré pour l'instant.
          </div>
        )}

        {configured && !unreachable && loadError && claims === null && (
          <div role="alert" style={{ ...errorBox, display: 'flex', gap: 12, alignItems: 'center', flexWrap: 'wrap' }}>
            <div style={{ flex: '1 1 240px' }}>{loadError}</div>
            <Btn onClick={refresh}>Réessayer</Btn>
          </div>
        )}

        {configured && !unreachable && !loadError && claims === null && (
          <div style={{ fontSize: 13, color: 'var(--color-neutral-500)' }}>Chargement…</div>
        )}

        {ready && (
          <>
            {loadError && (
              <div role="alert" style={{ ...warnBox, display: 'flex', gap: 12, alignItems: 'center', flexWrap: 'wrap', marginBottom: 12 }}>
                <div style={{ flex: '1 1 240px' }}>
                  La liste n'a pas pu être mise à jour ({loadError}). Ce que vous voyez peut être en retard.
                </div>
                <Btn onClick={refresh}>Réessayer</Btn>
              </div>
            )}

            {alerts.total > 0 && (
              <TodoBanner
                alerts={alerts}
                onList={() => setStatusFilter('afaire')}
                onRelance={() => setPanel('relance')}
                onStock={openStockForView}
                onConfirm={() => setPanel('confirm')}
              />
            )}

            <SummaryTiles alerts={alerts} actives={activesCount} supplier={supplierFilter} />

            <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center', margin: '18px 0 12px' }}>
              <PrimaryButton onClick={() => togglePanel('create')}>Nouvelle réclamation</PrimaryButton>
              <SecondaryButton onClick={() => togglePanel('relance')}>Relancer le fournisseur</SecondaryButton>
            </div>

            <div style={{ display: 'flex', gap: 14, flexWrap: 'wrap', alignItems: 'flex-end', marginBottom: 14 }}>
              <div role="group" aria-label="Filtrer par état" style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                {STATUS_FILTERS.map((f) => (
                  <Btn key={f.id} small pressed={statusFilter === f.id} onClick={() => setStatusFilter(f.id)}>
                    {f.label}
                  </Btn>
                ))}
              </div>
              <label style={{ display: 'block', minWidth: 0 }}>
                <span style={{ ...kicker, marginRight: 8 }}>Fournisseur</span>
                <select
                  value={supplierFilter}
                  onChange={(e) => setSupplierFilter(e.target.value)}
                  style={{ ...inputStyle, width: 'auto', maxWidth: '100%', padding: '6px 10px' }}
                >
                  <option value="">Tous</option>
                  {supplierNames.map((s) => (
                    <option key={s} value={s}>
                      {s}
                    </option>
                  ))}
                </select>
              </label>
            </div>

            <Notice notice={notice} onDismiss={() => setNotice(null)} />

            {panel === 'create' && (
              <ClaimForm
                claims={claims}
                defaultSupplier={supplierFilter}
                today={today}
                saisiPar={saisiPar}
                onSaisiParChange={setSaisiPar}
                onCreated={refresh}
                onClose={() => setPanel(null)}
              />
            )}

            {panel === 'relance' && (
              <RelancePanel
                claims={claims}
                defaultSupplier={supplierFilter}
                today={today}
                saisiPar={saisiPar}
                onSaisiParChange={setSaisiPar}
                onMarked={(text) => {
                  setNotice({ kind: 'ok', text })
                  refresh()
                }}
                onClose={() => setPanel(null)}
              />
            )}

            {panel === 'confirm' && (
              <ConfirmBulkPanel
                claims={claims}
                defaultSupplier={supplierFilter}
                saisiPar={saisiPar}
                onSaisiParChange={setSaisiPar}
                onStale={refresh}
                onDone={(text) => {
                  setNotice({ kind: 'ok', text })
                  setPanel(null)
                  refresh()
                }}
                onClose={() => setPanel(null)}
              />
            )}

            {claims.length === 0 ? (
              <div style={boxBase}>Aucune réclamation pour l'instant. Utilisez « Nouvelle réclamation » pour noter la première.</div>
            ) : visible.length === 0 ? (
              <div style={boxBase}>
                Aucune réclamation dans cette vue. Changez le filtre (« Toutes » les montre toutes) ou le fournisseur.
              </div>
            ) : (
              <>
                <div className="num" style={{ fontSize: 12, color: 'var(--color-neutral-500)', marginBottom: 8 }}>
                  {visible.length} réclamation{plural(visible.length, '', 's')}
                  {(statusFilter === 'actives' || statusFilter === 'afaire') && ' · les plus anciennes d’abord'}
                </div>
                <div style={{ border: '1px solid var(--color-divider)', background: 'var(--color-surface)' }}>
                  {items.map((item) =>
                    item.kind === 'group' ? (
                      <div
                        key={item.id}
                        style={{ borderLeft: '3px solid var(--color-accent-600)', boxShadow: 'inset 0 -1px 0 var(--color-divider)' }}
                      >
                        <div style={{ ...kicker, padding: '9px 14px 0', color: 'var(--color-accent-300)' }}>
                          ⇄ Confusion de produit · {item.claims[0].supplier_name} · facture {item.claims[0].bl_reference}
                        </div>
                        {item.claims.map((c, i) => (
                          <ClaimCard
                            key={`${c.id}-${c.statut}`}
                            claim={c}
                            partner={item.claims.find((o) => o.id !== c.id)}
                            linked={i === 0 ? 'first' : 'second'}
                            today={today}
                            onEvent={handleEvent}
                            onDeduct={handleDeduct}
                            onStock={(c) => setStock({ claims: [c], supplierName: c.supplier_name })}
                          />
                        ))}
                      </div>
                    ) : (
                      <ClaimCard
                        key={`${item.claim.id}-${item.claim.statut}`}
                        claim={item.claim}
                        partner={
                          item.claim.groupe_confusion
                            ? (groupIndex.get(item.claim.groupe_confusion) || []).find((o) => o.id !== item.claim.id)
                            : undefined
                        }
                        today={today}
                        onEvent={handleEvent}
                        onDeduct={handleDeduct}
                        onStock={(c) => setStock({ claims: [c], supplierName: c.supplier_name })}
                      />
                    ),
                  )}
                </div>
              </>
            )}

            {stock && (
              <StockEntryPanel
                claims={stock.claims}
                catalogue={null}
                supplierName={stock.supplierName}
                baseAJour={etape3Presente(claims) !== false}
                onClose={(saved) => {
                  setStock(null)
                  if (saved) {
                    setNotice({ kind: 'ok', text: 'Mise en stock enregistrée : les réclamations concernées sont passées à « Mise en stock ».' })
                    refresh()
                  }
                }}
              />
            )}
          </>
        )}
      </div>
    </div>
  )
}

/** Regroupe les deux lignes d'une confusion (si les deux sont visibles) en un seul bloc. */
function buildItems(list) {
  const groups = new Map()
  for (const c of list) {
    if (!c.groupe_confusion) continue
    if (!groups.has(c.groupe_confusion)) groups.set(c.groupe_confusion, [])
    groups.get(c.groupe_confusion).push(c)
  }
  const items = []
  const placed = new Set()
  for (const c of list) {
    const g = c.groupe_confusion ? groups.get(c.groupe_confusion) : null
    if (g && g.length === 2) {
      if (placed.has(c.groupe_confusion)) continue
      placed.add(c.groupe_confusion)
      // Le produit facturé d'abord, puis celui reçu à la place.
      const ordered = [...g].sort((a, b) => (a.type === 'facture_non_livre' ? -1 : 1) - (b.type === 'facture_non_livre' ? -1 : 1))
      items.push({ kind: 'group', id: c.groupe_confusion, claims: ordered })
    } else {
      items.push({ kind: 'single', claim: c })
    }
  }
  return items
}

/* ------------------------------------------------------------------ *
 * Bandeau « À faire » et tuiles de synthèse (alertsSummary seul)
 * ------------------------------------------------------------------ */

/**
 * Une phrase (« 6 à trancher · 3 à relancer · 15 à vérifier ») et les boutons
 * utiles. Chaque bouton n'apparaît que s'il y a quelque chose à faire avec lui.
 */
function TodoBanner({ alerts, onList, onRelance, onStock, onConfirm }) {
  const parts = []
  if (alerts.aTrancher > 0) parts.push(`${alerts.aTrancher} à trancher`)
  if (alerts.aRelancer > 0) parts.push(`${alerts.aRelancer} à relancer`)
  if (alerts.aVerifier > 0) parts.push(`${alerts.aVerifier} à vérifier`)
  return (
    <section aria-label="À faire" style={{ ...warnBox, marginBottom: 14 }}>
      <div style={{ ...kicker, color: 'var(--color-warn)' }}>À faire</div>
      <div className="num" style={{ fontSize: 17, fontWeight: 600, marginTop: 3, color: 'var(--color-text)' }}>
        {parts.join(' · ')}
      </div>
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 10 }}>
        {alerts.aRelancer + alerts.aTrancher > 0 && <Btn onClick={onList}>Voir ce qui est à faire</Btn>}
        {alerts.aRelancer > 0 && <Btn onClick={onRelance}>Relancer le fournisseur</Btn>}
        {alerts.aMettreEnStock.count > 0 && <Btn onClick={onStock}>Mettre en stock…</Btn>}
        {alerts.aVerifier > 0 && <Btn onClick={onConfirm}>Confirmer les anciennes…</Btn>}
      </div>
    </section>
  )
}

function SummaryTiles({ alerts, actives, supplier }) {
  const deduire = alerts.aDeduire
  const stock = alerts.aMettreEnStock
  // Un « facturé non livré » sans prix ne se chiffre pas : on le dit, sans deviner.
  const deduireDetail = [
    deduire.count > 0 && !(deduire.montantEur === 0 && deduire.nbSansPrix === deduire.count) ? fmtEur(deduire.montantEur) : null,
    deduire.nbSansPrix > 0 ? `${deduire.nbSansPrix} sans prix` : null,
  ]
    .filter(Boolean)
    .join(' · ')
  const tiles = [
    // « Actives » comme le filtre : ouvertes ET à vérifier (celles-ci ont aussi leur tuile).
    { label: 'Actives', value: actives },
    { label: `À relancer (${DELAI_RELANCE_JOURS} j et plus)`, value: alerts.aRelancer, color: alerts.aRelancer > 0 ? 'var(--color-warn)' : null },
    {
      label: `À déduire (${DELAI_DECISION_JOURS} j et plus)`,
      value: deduire.count,
      color: deduire.count > 0 ? 'var(--color-error)' : null,
      detail: deduireDetail,
    },
    {
      label: 'À mettre en stock',
      value: stock.count,
      color: stock.count > 0 ? 'var(--color-error)' : null,
      detail: stock.count > 0 ? `${stock.unites.toLocaleString('fr-FR')} unité${plural(stock.unites, '', 's')}` : '',
    },
    { label: 'À vérifier', value: alerts.aVerifier, color: alerts.aVerifier > 0 ? 'var(--color-warn)' : null },
  ]
  return (
    <div>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(138px, 1fr))', gap: 8 }}>
        {tiles.map((t) => (
          <div key={t.label} style={{ ...boxBase, padding: '10px 12px' }}>
            <div style={{ ...kicker, minHeight: 24, lineHeight: 1.3 }}>{t.label}</div>
            <div className="num" style={{ fontSize: 26, fontWeight: 600, marginTop: 4, color: t.color || 'var(--color-text)' }}>
              {t.value}
            </div>
            {t.detail && (
              <div className="num" style={{ fontSize: 11.5, color: 'var(--color-neutral-400)', marginTop: 2, lineHeight: 1.35 }}>
                {t.detail}
              </div>
            )}
          </div>
        ))}
      </div>
      <div style={{ fontSize: 11.5, color: 'var(--color-neutral-500)', marginTop: 6, lineHeight: 1.5 }}>
        {supplier ? `Chiffres pour ${supplier}.` : 'Chiffres pour tous les fournisseurs.'} {DELAI_RELANCE_JOURS} jours : on
        relance. {DELAI_DECISION_JOURS} jours : vous tranchez (déduire de la facture suivante, ou mettre en stock). Une
        ancienne réclamation « à vérifier » se confirme d'abord.
      </div>
    </div>
  )
}

/* ------------------------------------------------------------------ *
 * Confirmer les anciennes réclamations « à vérifier » (en bloc)
 * ------------------------------------------------------------------ */

const NOTE_CONFIRMATION_EN_BLOC =
  'Confirmée en bloc : le fournisseur n’a rien régularisé (ancienne réclamation reprise d’un fichier).'

function ConfirmBulkPanel({ claims, defaultSupplier, saisiPar, onSaisiParChange, onStale, onDone, onClose }) {
  const groups = useMemo(() => groupBySupplier(claimsToConfirm(claims, null)), [claims])
  const [choice, setChoice] = useState(() => {
    const cle = supplierKey(defaultSupplier)
    const trouve = cle ? groups.find((g) => supplierKey(g.supplier) === cle) : null
    return trouve ? trouve.supplier : '*'
  })
  const [confirming, setConfirming] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(null)
  const busyRef = useRef(false)

  const allSuppliers = choice === '*'
  const list = useMemo(() => claimsToConfirm(claims, allSuppliers ? null : choice), [claims, allSuppliers, choice])
  const total = groups.reduce((n, g) => n + g.claims.length, 0)

  const confirmer = async () => {
    if (busyRef.current || list.length === 0) return
    busyRef.current = true
    setBusy(true)
    setError(null)
    try {
      // La liste est relue juste avant d'écrire : un collègue a pu en traiter
      // une depuis. Si elle a changé, on n'écrit RIEN et on remontre la liste.
      let fresh
      try {
        fresh = await fetchReclamations()
      } catch (err) {
        throw new Error(`La liste n’a pas pu être relue (${err.message}). Rien n’est enregistré : réessayez.`)
      }
      const ids = list.map((c) => c.id)
      const maintenant = claimsToConfirm(fresh, allSuppliers ? null : choice).map((c) => c.id)
      if (maintenant.length !== ids.length || maintenant.some((id) => !ids.includes(id))) {
        onStale()
        setConfirming(false)
        throw new Error(
          'La liste a changé depuis votre affichage (quelqu’un a peut-être déjà traité certaines lignes). Rien n’est enregistré : relisez-la puis confirmez de nouveau.',
        )
      }
      // UN seul envoi pour toutes les lignes : tout est enregistré, ou rien.
      await addEvent(ids, { event: 'confirme', note: NOTE_CONFIRMATION_EN_BLOC, saisi_par: saisiPar.trim() || null })
      onDone(
        `${ids.length} ancienne${plural(ids.length, '', 's')} réclamation${plural(ids.length, '', 's')} confirmée${plural(ids.length, '', 's')} : ${plural(ids.length, 'elle reste ouverte', 'elles restent ouvertes')}. ${plural(ids.length, 'Elle apparaît', 'Elles apparaissent')} maintenant dans « Actives » avec leur vraie urgence.`,
      )
    } catch (err) {
      setError(err.message)
    } finally {
      busyRef.current = false
      setBusy(false)
    }
  }

  return (
    <div style={{ ...boxBase, marginBottom: 16, color: 'var(--color-text)' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 12 }}>
        <div style={{ flex: 1, fontFamily: 'var(--font-heading)', fontSize: 17 }}>Confirmer les anciennes réclamations</div>
        <Btn small onClick={onClose}>Fermer</Btn>
      </div>

      {total === 0 ? (
        <div style={{ fontSize: 13, color: 'var(--color-neutral-400)' }}>Aucune ancienne réclamation à confirmer.</div>
      ) : (
        <>
          <div style={{ fontSize: 13, color: 'var(--color-neutral-300)', lineHeight: 1.5, marginBottom: 10 }}>
            Ces lignes viennent d'anciens fichiers Excel. Tant qu'elles ne sont pas confirmées, elles ne partent ni en
            relance, ni en déduction, ni en mise en stock.
          </div>
          <Field label="Quel fournisseur ?">
            <select
              value={allSuppliers ? '*' : choice}
              onChange={(e) => { setChoice(e.target.value); setConfirming(false); setError(null) }}
              style={inputStyle}
            >
              <option value="*">Tous les fournisseurs ({total})</option>
              {groups.map((g) => (
                <option key={g.supplier} value={g.supplier}>
                  {g.supplier} ({g.claims.length})
                </option>
              ))}
            </select>
          </Field>

          {list.length > 0 && (
            <details style={{ marginTop: 10, fontSize: 12.5, color: 'var(--color-neutral-400)' }}>
              <summary style={{ cursor: 'pointer', padding: '13px 0' }}>Voir les {list.length} ligne{plural(list.length, '', 's')}</summary>
              <ul style={{ margin: '6px 0 0', paddingLeft: 18, lineHeight: 1.5 }}>
                {list.map((c) => (
                  <li key={c.id} style={{ overflowWrap: 'anywhere' }}>
                    {Number(c.quantite).toLocaleString('fr-FR')} × {c.designation}
                    {allSuppliers ? ` — ${c.supplier_name}` : ''} — {TYPE_LABELS[c.type] || c.type}, constaté le {formatDateFr(c.date_constat)}
                  </li>
                ))}
              </ul>
            </details>
          )}

          {error && <div role="alert" style={{ ...errorBox, marginTop: 10 }}>{error}</div>}

          {list.length === 0 ? (
            <div style={{ fontSize: 13, color: 'var(--color-neutral-400)', marginTop: 12 }}>Aucune ancienne réclamation pour ce fournisseur.</div>
          ) : !confirming ? (
            <div style={{ marginTop: 14 }}>
              <Btn variant="primary" onClick={() => { setConfirming(true); setError(null) }}>
                Confirmer ces {list.length} ligne{plural(list.length, '', 's')}…
              </Btn>
            </div>
          ) : (
            <div style={{ ...warnBox, marginTop: 14 }}>
              <div style={{ color: 'var(--color-text)', lineHeight: 1.5 }}>
                {bulkConfirmationSentence(list)} <strong>C'est définitif.</strong>
              </div>
              <Field label="Confirmé par (facultatif)" style={{ marginTop: 10 }}>
                <input value={saisiPar} onChange={(e) => onSaisiParChange(e.target.value)} autoComplete="name" maxLength={100} style={inputStyle} />
              </Field>
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 10 }}>
                <Btn disabled={busy} onClick={() => setConfirming(false)}>Non</Btn>
                <Btn variant="primary" disabled={busy} onClick={confirmer}>
                  {busy ? 'Enregistrement…' : `Oui, confirmer ${list.length} ligne${plural(list.length, '', 's')}`}
                </Btn>
              </div>
            </div>
          )}
        </>
      )}
    </div>
  )
}

/* ------------------------------------------------------------------ *
 * Une réclamation (carte) et ses actions
 * ------------------------------------------------------------------ */

function ClaimCard({ claim, partner, linked, today, onEvent, onDeduct, onStock }) {
  const [mode, setMode] = useState(null) // null | 'regle' | 'annule' | 'deduit' | 'confirme'
  // Déduction : formulaire, puis confirmation (définitif). Le prix est celui de
  // la facture d'origine s'il est connu, sinon il faut le saisir.
  const [deduitStep, setDeduitStep] = useState('form') // 'form' | 'confirm'
  const [deduitPrix, setDeduitPrix] = useState('')
  const [blRef, setBlRef] = useState('')
  const [note, setNote] = useState('')
  const [withPartner, setWithPartner] = useState(true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(null)
  const [done, setDone] = useState(null)
  const busyRef = useRef(false)

  const active = isActive(claim)
  // L'état d'alerte (30 j / 60 j) : à relancer, à trancher, déjà relancée, ou
  // « à vérifier » (ancienne réclamation à confirmer avant toute décision).
  const alert = active ? alertState(claim, today) : null
  const days = daysSince(claim.date_constat, today)
  const montant = montantEur(claim)
  const nbRelances = Number(claim.nb_relances) || 0
  // Relancée aujourd'hui : on le dit (le travail est fait). « À trancher » reste
  // affiché : c'est une décision, pas une relance.
  const relanceeAujourdhui = nbRelances > 0 && Boolean(claim.derniere_relance) && daysSince(claim.derniere_relance, today) === 0
  const urgencyText = alert ? (alert === 'relancee' && relanceeAujourdhui ? RELANCEE_AUJOURDHUI : ALERT_TEXT[alert]) : ''
  const aTrancher = alert === 'a_trancher'
  const deduitCalc = deductionAmount(claim, parseNombreSaisi(deduitPrix))
  const prixConnu = claim.prix_eur != null && Number(claim.prix_eur) > 0 ? Number(claim.prix_eur) : null
  const partnerActive = Boolean(partner) && isActive(partner)
  const quantite = Number(claim.quantite).toLocaleString('fr-FR')

  // Anti double-clic : le ref bloque avant même que l'état ait eu le temps
  // de désactiver les boutons.
  const run = async (ids, payload, okText) => {
    if (busyRef.current) return
    busyRef.current = true
    setBusy(true)
    setError(null)
    try {
      await onEvent(ids, payload, okText)
      setDone(okText)
      setMode(null)
    } catch (err) {
      setError(err.message)
    } finally {
      busyRef.current = false
      setBusy(false)
    }
  }

  const idsWithPartner = withPartner && partnerActive ? [claim.id, partner.id] : [claim.id]

  const submitRegle = () => {
    if (!blRef.trim() && !note.trim()) {
      setError('Indiquez la facture ou la livraison où c’est régularisé, ou écrivez une note.')
      return
    }
    run(
      idsWithPartner,
      { event: 'regle', bl_reference: blRef.trim() || null, note: note.trim() || null },
      idsWithPartner.length > 1 ? 'Les deux lignes de la confusion sont marquées réglées.' : 'Réclamation marquée comme réglée.',
    )
  }

  // Les contrôles du formulaire de déduction, dits en français simple.
  const deduitPrixNum = parseNombreSaisi(deduitPrix)
  const deduitPrixErreur =
    deduitPrix.trim() === ''
      ? 'Indiquez le prix unitaire HT en euros.'
      : deduitPrixNum === null
        ? 'Écrivez un nombre (par exemple 2,145).'
        : deduitPrixNum <= 0
          ? 'Le prix doit être supérieur à zéro.'
          : ''
  const deduitRefErreur = blRef.trim() === '' ? 'Indiquez le numéro de la facture sur laquelle vous déduisez.' : ''

  const goConfirmDeduit = () => {
    if (deduitRefErreur || deduitPrixErreur) {
      setError(deduitRefErreur || deduitPrixErreur)
      return
    }
    setError(null)
    setDeduitStep('confirm')
  }

  const submitDeduit = async () => {
    if (busyRef.current) return
    const montant = deduitCalc.montantEur
    const okText = `Déduction enregistrée : ${fmtEur(montant)} sur la facture N° ${blRef.trim()}.`
    busyRef.current = true
    setBusy(true)
    setError(null)
    try {
      await onDeduct(claim, { blReference: blRef.trim(), unitPriceEur: deduitPrixNum }, okText)
      setDone(okText)
      setMode(null)
    } catch (err) {
      setError(err.message)
    } finally {
      busyRef.current = false
      setBusy(false)
    }
  }

  const submitAnnule = () =>
    run(
      idsWithPartner,
      { event: 'annule', note: note.trim() || null },
      idsWithPartner.length > 1 ? 'Les deux lignes de la confusion sont annulées.' : 'Réclamation annulée.',
    )

  const openMode = (next) => {
    setMode(next)
    setError(null)
    setBlRef('')
    setNote('')
    setWithPartner(true)
    setDeduitStep('form')
    setDeduitPrix(prixConnu !== null ? fmtInput(prixConnu) : '')
  }

  return (
    <div
      style={{
        padding: '12px 14px',
        boxShadow: linked === 'second' ? 'inset 0 1px 0 var(--color-divider)' : linked ? 'none' : 'inset 0 -1px 0 var(--color-divider)',
        opacity: active ? 1 : 0.72,
      }}
    >
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'baseline', gap: '6px 10px' }}>
        <Pill color={TYPE_COLOR[claim.type] || 'var(--color-neutral-300)'}>{TYPE_LABELS[claim.type] || claim.type}</Pill>
        <span className="num" style={{ fontSize: 14.5, fontWeight: 600 }}>
          {quantite} ×
        </span>
        <span style={{ fontSize: 14.5, fontWeight: 500, minWidth: 0, overflowWrap: 'anywhere' }}>{claim.designation}</span>
        <Pill color={STATUT_COLOR[claim.statut] || 'var(--color-neutral-300)'} strike={claim.statut === 'annulee'}>
          {STATUT_LABELS[claim.statut] || claim.statut}
        </Pill>
      </div>
      <div style={{ fontSize: 11.5, color: 'var(--color-neutral-500)', marginTop: 3 }}>{TYPE_HINTS[claim.type]}</div>

      <div style={{ display: 'flex', flexWrap: 'wrap', gap: '3px 16px', fontSize: 12.5, color: 'var(--color-neutral-400)', marginTop: 8 }}>
        <span>
          {claim.type === 'livre_non_facture' ? 'Livraison / facture' : 'Facture'}{' '}
          <span className="num" style={{ color: 'var(--color-neutral-200)' }}>{claim.bl_reference}</span>
        </span>
        <span className="num">
          constaté le {formatDateFr(claim.date_constat)} ·{' '}
          <span style={{ color: alert ? ALERT_COLOR[alert] : 'var(--color-neutral-400)', fontWeight: alert === 'a_relancer' || alert === 'a_trancher' ? 600 : 400 }}>
            {days === 0 ? 'aujourd’hui' : `il y a ${days} j`}
            {urgencyText}
          </span>
        </span>
        <span className="num">
          {montant !== null ? fmtEur(montant) : <span style={{ color: 'var(--color-neutral-600)' }}>prix inconnu</span>}
          {montant !== null && claim.prix_eur != null && (
            <span style={{ color: 'var(--color-neutral-500)' }}> ({fmtEurUnit(Number(claim.prix_eur))} l’unité)</span>
          )}
        </span>
        {active && (
          <span className="num">
            {nbRelances > 0
              ? `${nbRelances} relance${plural(nbRelances, '', 's')} · dernière le ${formatDateFr(claim.derniere_relance)}`
              : 'jamais relancée'}
          </span>
        )}
        {claim.saisi_par && <span>saisi par {claim.saisi_par}</span>}
      </div>

      {claim.note && (
        <div style={{ fontSize: 12.5, color: 'var(--color-neutral-300)', marginTop: 6, overflowWrap: 'anywhere' }}>Note : {claim.note}</div>
      )}

      {claim.groupe_confusion && !linked && (
        <div style={{ fontSize: 12, color: 'var(--color-accent-300)', marginTop: 6 }}>
          ⇄ Confusion de produit
          {partner
            ? ` — lié à : ${partner.designation} (${TYPE_LABELS[partner.type] || partner.type}, ${STATUT_LABELS[partner.statut] || partner.statut})`
            : ''}
        </div>
      )}

      {claim.statut === 'a_verifier' && (
        <div
          title="Ancienne réclamation reprise d'un fichier Excel. Tant qu'elle n'est pas confirmée, elle ne part ni en relance, ni en déduction, ni en mise en stock."
          style={{ ...warnBox, padding: '8px 10px', marginTop: 8, fontSize: 12.5 }}
        >
          À confirmer d'abord (ancienne réclamation reprise d'un fichier).
        </div>
      )}

      {/* Plus de 60 jours, confirmée : c'est au titulaire de trancher. */}
      {aTrancher && !done && claim.type === 'facture_non_livre' && (
        <div style={{ ...boxBase, padding: '8px 10px', marginTop: 8, fontSize: 12.5, background: 'var(--color-bg)' }}>
          À déduire de la prochaine facture :{' '}
          <strong className="num" style={{ color: 'var(--color-text)' }}>
            {montant !== null ? fmtEur(montant) : 'prix à saisir'}
          </strong>
        </div>
      )}
      {aTrancher && !done && claim.type === 'livre_non_facture' && (
        <div style={{ ...boxBase, padding: '8px 10px', marginTop: 8, fontSize: 12.5, background: 'var(--color-bg)' }}>
          À mettre en stock : reçu depuis plus de {DELAI_DECISION_JOURS} jours, jamais facturé.
        </div>
      )}

      {claim.statut === 'deduite' && (
        <div className="num" style={{ fontSize: 12.5, color: 'var(--color-accent-300)', marginTop: 6 }}>
          Déduite{claim.date_deduit ? ` le ${formatDateFr(claim.date_deduit)}` : ''}
          {claim.bl_deduit ? ` · sur la facture ${claim.bl_deduit}` : ''}
          {claim.montant_deduit_eur != null ? ` · ${fmtEur(Number(claim.montant_deduit_eur))}` : ''}
        </div>
      )}

      {claim.statut === 'mise_en_stock' && (
        <div className="num" style={{ fontSize: 12.5, color: 'var(--color-accent-300)', marginTop: 6 }}>
          Mise en stock{claim.date_mise_en_stock ? ` le ${formatDateFr(claim.date_mise_en_stock)}` : ''}
          {claim.ref_mise_en_stock ? ` · fichier ${claim.ref_mise_en_stock}` : ''}
          {claim.pa_mise_en_stock_fcfa != null ? ` · achat ${fmtF(Number(claim.pa_mise_en_stock_fcfa))} F` : ''}
          {claim.pv_mise_en_stock_fcfa != null ? ` · vente ${fmtF(Number(claim.pv_mise_en_stock_fcfa))} F` : ''}
        </div>
      )}

      {claim.statut === 'reglee' && (
        <div style={{ fontSize: 12.5, color: 'var(--color-accent-300)', marginTop: 6 }} className="num">
          Réglée{claim.date_regle ? ` le ${formatDateFr(claim.date_regle)}` : ''}
          {claim.bl_regle ? ` · sur la facture / livraison ${claim.bl_regle}` : ''}
        </div>
      )}

      {done && (
        <div role="status" style={{ fontSize: 12.5, color: 'var(--color-accent-300)', marginTop: 8 }}>
          {done} Mise à jour de la liste…
        </div>
      )}

      {active && !done && mode === null && (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '10px 8px', marginTop: 10 }}>
          {aTrancher && claim.type === 'facture_non_livre' && (
            <Btn small touch variant="primary" disabled={busy} onClick={() => openMode('deduit')}>
              Déduit sur la facture…
            </Btn>
          )}
          {aTrancher && claim.type === 'livre_non_facture' && (
            <Btn small touch variant="primary" disabled={busy} onClick={() => onStock(claim)}>
              Mettre en stock…
            </Btn>
          )}
          <Btn small touch disabled={busy} onClick={() => openMode('regle')}>Réglée…</Btn>
          {claim.statut === 'a_verifier' && (
            <Btn small touch disabled={busy} onClick={() => openMode('confirme')}>
              Toujours ouverte…
            </Btn>
          )}
          <Btn small touch variant="danger" disabled={busy} onClick={() => openMode('annule')}>
            Annuler (erreur de saisie)
          </Btn>
        </div>
      )}

      {active && !done && mode === 'regle' && (
        <div style={{ ...boxBase, marginTop: 10, background: 'var(--color-bg)' }}>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 10 }}>
            <Field label="Facture ou livraison où c'est régularisé">
              <input value={blRef} onChange={(e) => setBlRef(e.target.value)} style={inputStyle} autoComplete="off" maxLength={200} />
            </Field>
            <Field label="Note (facultatif)">
              <input value={note} onChange={(e) => setNote(e.target.value)} style={inputStyle} autoComplete="off" maxLength={1000} />
            </Field>
          </div>
          <div style={{ fontSize: 12.5, color: 'var(--color-warn)', marginTop: 10, lineHeight: 1.5 }}>
            Définitif : une réclamation réglée ne peut pas être rouverte. Vérifiez que le fournisseur a bien régularisé.
          </div>
          <PartnerCheck partner={partner} partnerActive={partnerActive} checked={withPartner} onChange={setWithPartner} verb="réglée" />
          {error && <div role="alert" style={{ color: 'var(--color-error)', fontSize: 12.5, marginTop: 8 }}>{error}</div>}
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 10 }}>
            <Btn small touch variant="primary" disabled={busy} onClick={submitRegle}>
              {busy ? 'Enregistrement…' : 'Oui, c’est réglé : enregistrer'}
            </Btn>
            <Btn small touch disabled={busy} onClick={() => setMode(null)}>Retour</Btn>
          </div>
        </div>
      )}

      {active && !done && mode === 'deduit' && (
        <div style={{ ...boxBase, marginTop: 10, background: 'var(--color-bg)' }}>
          {deduitStep === 'form' ? (
            <>
              <div style={{ color: 'var(--color-neutral-200)', fontSize: 13, lineHeight: 1.5, marginBottom: 10 }}>
                Le fournisseur n'a jamais livré ce produit. Vous retirez son montant quand vous réglez sa prochaine
                facture ; l'appli enregistre seulement que c'est fait.
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 10 }}>
                <Field label="Facture sur laquelle vous déduisez" hint="Le numéro de la facture que vous réglez.">
                  <input value={blRef} onChange={(e) => { setBlRef(e.target.value); setError(null) }} style={inputStyle} autoComplete="off" maxLength={200} />
                </Field>
                <Field
                  label="Prix unitaire HT en €"
                  hint={prixConnu !== null ? 'Prix de la facture d’origine : vous pouvez le corriger.' : 'Prix inconnu : indiquez-le.'}
                >
                  <input value={deduitPrix} onChange={(e) => { setDeduitPrix(e.target.value); setError(null) }} inputMode="decimal" style={inputStyle} autoComplete="off" />
                </Field>
              </div>
              <div className="num" style={{ fontSize: 13.5, color: 'var(--color-text)', marginTop: 12 }}>
                {deduitPrixErreur === '' && deduitCalc.montantEur !== null ? (
                  <>
                    Montant à déduire : {quantite} × {fmtEurUnit(deduitCalc.unitPriceEur)} = <strong>{fmtEur(deduitCalc.montantEur)}</strong>
                  </>
                ) : (
                  <span style={{ color: 'var(--color-neutral-500)' }}>Montant à déduire : à calculer (il manque le prix).</span>
                )}
              </div>
              {error && <div role="alert" style={{ color: 'var(--color-error)', fontSize: 12.5, marginTop: 8 }}>{error}</div>}
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 10 }}>
                <Btn small touch variant="primary" disabled={busy} onClick={goConfirmDeduit}>Continuer</Btn>
                <Btn small touch disabled={busy} onClick={() => setMode(null)}>Retour</Btn>
              </div>
            </>
          ) : (
            <>
              <div style={{ color: 'var(--color-text)', fontSize: 13.5, lineHeight: 1.5 }}>
                Vous déduisez <strong className="num">{fmtEur(deduitCalc.montantEur ?? 0)}</strong> ({quantite} × {fmtEurUnit(deduitCalc.unitPriceEur ?? 0)}) sur la
                facture N° <strong>{blRef.trim()}</strong>.
              </div>
              <div style={{ fontSize: 12.5, color: 'var(--color-warn)', marginTop: 8, lineHeight: 1.5 }}>
                C'est définitif : cette réclamation passera à « Déduite » et ne pourra pas être rouverte. Vérifiez que
                vous avez bien retiré ce montant (ou que vous allez le faire) en réglant cette facture.
              </div>
              {error && <div role="alert" style={{ color: 'var(--color-error)', fontSize: 12.5, marginTop: 8 }}>{error}</div>}
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 10 }}>
                <Btn small touch disabled={busy} onClick={() => { setDeduitStep('form'); setError(null) }}>Retour</Btn>
                <Btn small touch variant="primary" disabled={busy} onClick={submitDeduit}>
                  {busy ? 'Enregistrement…' : 'Oui, c’est déduit : enregistrer'}
                </Btn>
              </div>
            </>
          )}
        </div>
      )}

      {active && !done && mode === 'confirme' && (
        <div style={{ ...boxBase, marginTop: 10, background: 'var(--color-bg)' }}>
          <div style={{ color: 'var(--color-neutral-200)', fontSize: 13, lineHeight: 1.5 }}>
            Vous confirmez que le fournisseur n'a rien régularisé. <strong>C'est définitif.</strong> La réclamation reste
            ouverte et pourra être relancée, puis déduite ou mise en stock.
          </div>
          {error && <div role="alert" style={{ color: 'var(--color-error)', fontSize: 12.5, marginTop: 8 }}>{error}</div>}
          <div style={{ display: 'flex', gap: '10px 8px', flexWrap: 'wrap', marginTop: 10 }}>
            <Btn
              small
              touch
              variant="primary"
              disabled={busy}
              onClick={() => run([claim.id], { event: 'confirme' }, 'Réclamation confirmée : elle reste ouverte.')}
            >
              {busy ? 'Enregistrement…' : 'Oui, toujours ouverte'}
            </Btn>
            <Btn small touch disabled={busy} onClick={() => setMode(null)}>Non, retour</Btn>
          </div>
        </div>
      )}

      {active && !done && mode === 'annule' && (
        <div style={{ ...boxBase, marginTop: 10, background: 'var(--color-bg)' }}>
          <div style={{ color: 'var(--color-neutral-200)', fontSize: 13, lineHeight: 1.5 }}>
            Annuler cette réclamation ? Elle quittera les réclamations actives. <strong>Définitif : on ne pourra pas
            revenir en arrière.</strong> À utiliser seulement pour une erreur de saisie (si le fournisseur a régularisé,
            choisissez plutôt « Réglée… »).
          </div>
          <Field label="Raison (facultatif)" style={{ marginTop: 8 }}>
            <input value={note} onChange={(e) => setNote(e.target.value)} style={inputStyle} autoComplete="off" maxLength={1000} />
          </Field>
          <PartnerCheck partner={partner} partnerActive={partnerActive} checked={withPartner} onChange={setWithPartner} verb="annulée" />
          {error && <div role="alert" style={{ color: 'var(--color-error)', fontSize: 12.5, marginTop: 8 }}>{error}</div>}
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 10 }}>
            <Btn small touch variant="danger" disabled={busy} onClick={submitAnnule}>
              {busy ? 'Annulation…' : 'Oui, annuler'}
            </Btn>
            <Btn small touch disabled={busy} onClick={() => setMode(null)}>Non, garder</Btn>
          </div>
        </div>
      )}

      {/* Une erreur d'un bouton direct (« Toujours ouverte ») : pas de formulaire ouvert pour l'afficher. */}
      {error && mode === null && !done && (
        <div role="alert" style={{ color: 'var(--color-error)', fontSize: 12.5, marginTop: 8 }}>{error}</div>
      )}
    </div>
  )
}

function PartnerCheck({ partner, partnerActive, checked, onChange, verb }) {
  if (!partner || !partnerActive) return null
  return (
    <label style={{ display: 'flex', gap: 8, alignItems: 'flex-start', fontSize: 12.5, color: 'var(--color-neutral-300)', marginTop: 10, cursor: 'pointer' }}>
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} style={{ marginTop: 3 }} />
      <span>
        Marquer aussi l'autre ligne de la confusion comme {verb} : {partner.designation} ({TYPE_LABELS[partner.type] || partner.type})
      </span>
    </label>
  )
}

/* ------------------------------------------------------------------ *
 * Création (panneau)
 * ------------------------------------------------------------------ */

const KINDS = [
  { id: 'facture_non_livre', title: TYPE_LABELS.facture_non_livre, hint: TYPE_HINTS.facture_non_livre },
  { id: 'livre_non_facture', title: TYPE_LABELS.livre_non_facture, hint: TYPE_HINTS.livre_non_facture },
  { id: 'confusion', title: 'Confusion de produit (crée 2 lignes)', hint: 'Un produit à la place d’un autre : facturé l’un, reçu l’autre' },
]

function ClaimForm({ claims, defaultSupplier, today, saisiPar, onSaisiParChange, onCreated, onClose }) {
  const [supplier, setSupplier] = useState(defaultSupplier || '')
  const [kind, setKind] = useState(null)
  const [blRef, setBlRef] = useState('')
  const [facture, setFacture] = useState(EMPTY_PART)
  const [livre, setLivre] = useState(EMPTY_PART)
  const [date, setDate] = useState(() => isoDate(today))
  const [note, setNote] = useState('')
  const [errors, setErrors] = useState([])
  const [submitting, setSubmitting] = useState(false)
  const [saved, setSaved] = useState(null)
  const [recentBls, setRecentBls] = useState([])
  const [fetchedSuppliers, setFetchedSuppliers] = useState([])
  const [helpersError, setHelpersError] = useState(false)
  // Doublon repéré avant l'envoi : { signature, lines }. Il ne vaut que pour la
  // saisie qui l'a produit (voir dupSignature) : si on la change, il disparaît.
  const [dupAsk, setDupAsk] = useState(null)
  const busyRef = useRef(false)
  const savedRef = useRef(null)
  const todayIso = isoDate(today)

  // Le bouton « Enregistrer » est tout en bas d'un long formulaire : on
  // ramène le message de réussite à l'écran, sinon on ne verrait rien.
  useEffect(() => {
    if (saved && savedRef.current) savedRef.current.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
  }, [saved])

  // Les suggestions (factures récentes, fournisseurs connus) aident mais ne
  // bloquent jamais : sans elles, tout reste saisissable à la main.
  useEffect(() => {
    let cancelled = false
    fetchRecentBls(60)
      .then((rows) => {
        if (!cancelled) setRecentBls(rows)
      })
      .catch(() => {
        if (!cancelled) setHelpersError(true)
      })
    fetchSupplierNames()
      .then((rows) => {
        if (!cancelled) setFetchedSuppliers(rows)
      })
      .catch(() => {
        if (!cancelled) setHelpersError(true)
      })
    return () => {
      cancelled = true
    }
  }, [])

  const suppliers = useMemo(() => {
    const all = new Map()
    // Le premier nom vu gagne (ceux des bons de livraison d'abord) ; la clé
    // ignore casse, accents et espaces multiples.
    for (const name of [...fetchedSuppliers, ...claims.map((c) => c.supplier_name)]) {
      const cle = supplierKey(name)
      if (cle && !all.has(cle)) all.set(cle, String(name).trim())
    }
    return [...all.values()].sort((a, b) => a.localeCompare(b, 'fr'))
  }, [fetchedSuppliers, claims])

  // Ce qui sera réellement enregistré : l'écriture du fournisseur connu qui a
  // la même clé (« champeaux » → « PHARMACIE DE CHAMPEAUX »), sinon le texte
  // tapé, nettoyé. Évite qu'une saisie libre crée un second fournisseur.
  const canonicalSupplier = useMemo(() => canonicalSupplierName(supplier, suppliers), [supplier, suppliers])
  const supplierIsKnown = suppliers.some((s) => supplierKey(s) === supplierKey(supplier))
  let supplierHint = null
  if (supplier.trim() && supplierIsKnown && canonicalSupplier !== cleanSupplierName(supplier)) {
    supplierHint = `Sera enregistré sous le nom « ${canonicalSupplier} » (fournisseur déjà connu).`
  } else if (supplier.trim() && suppliers.length > 0 && !supplierIsKnown) {
    supplierHint = `Fournisseur inconnu : « ${cleanSupplierName(supplier)} » sera créé tel quel. Pour un fournisseur déjà connu, touchez son nom ci-dessous.`
  }

  const supplierBls = useMemo(
    () => recentBls.filter((b) => supplierKey(b.supplier_name) === supplierKey(supplier)),
    [recentBls, supplier],
  )
  const matchedBl = supplierBls.find((b) => norm(b.bl_reference) === norm(blRef))

  // Les lignes de la facture, pour cliquer le produit au lieu de le retaper
  // (seulement quand un produit FACTURÉ est à désigner).
  const needLines = (kind === 'facture_non_livre' || kind === 'confusion') && blRef.trim() !== '' && supplier.trim() !== ''
  // Le BL connu donne l'écriture exacte (majuscules comprises) : la lecture
  // des lignes compare le texte à l'identique, « f123 » ne trouverait pas « F123 ».
  const lineSupplier = matchedBl ? matchedBl.supplier_name : canonicalSupplier
  const lineRef = matchedBl ? matchedBl.bl_reference : blRef.trim()
  const blLines = useDebouncedLoader(`${lineSupplier}|${lineRef}`, needLines, () => fetchBlLines(lineRef, lineSupplier), 450)

  const updateFacture = (patch) => {
    setSaved(null)
    setFacture((p) => ({ ...p, ...patch }))
  }
  const updateLivre = (patch) => {
    setSaved(null)
    setLivre((p) => ({ ...p, ...patch }))
  }

  const dupSignature = JSON.stringify([supplierKey(canonicalSupplier), norm(blRef), kind, norm(facture.designation), norm(livre.designation)])
  const showDup = dupAsk !== null && dupAsk.signature === dupSignature

  const partPayload = (p) => ({
    designation: p.designation,
    code_mediciel: p.code_mediciel,
    cip: p.cip,
    quantite: toNumber(p.quantite),
    prix_eur: p.prix.trim() === '' ? null : toNumber(p.prix),
  })

  // Les erreurs d'un produit, séparées de celles de la facture/du fournisseur
  // (on valide chaque morceau avec des valeurs neutres pour l'autre morceau :
  // sinon les deux produits d'une confusion répéteraient « fournisseur
  // manquant »).
  const partErrors = (p, type, prefix) => {
    const out = []
    const payload = partPayload(p)
    if (p.prix.trim() !== '' && !(Number.isFinite(payload.prix_eur) && payload.prix_eur >= 0)) {
      out.push(`${prefix}Le prix doit être un nombre (par exemple 12,50) ou rester vide si on ne le connaît pas.`)
    }
    const res = validateClaimInput({ supplier_name: 'x', bl_reference: 'x', type, ...payload, prix_eur: Number.isFinite(payload.prix_eur) ? payload.prix_eur : null })
    out.push(...res.errors.map((e) => `${prefix}${e}`))
    if (res.ok && !(payload.quantite > 0 && payload.quantite <= 100000)) {
      out.push(`${prefix}La quantité doit être un nombre plus grand que 0.`)
    }
    return out
  }

  const submit = async (skipDuplicateCheck = false) => {
    if (busyRef.current) return
    setDupAsk(null)
    const common = {
      supplier_name: canonicalSupplier,
      bl_reference: blRef,
      date_constat: date,
      saisi_par: saisiPar,
      note,
    }
    const found = []
    if (!kind) found.push('Choisissez le type de réclamation.')
    if (kind) {
      found.push(...validateClaimInput({ ...common, type: kind === 'confusion' ? 'facture_non_livre' : kind, designation: 'x', quantite: 1 }).errors)
      if (kind === 'facture_non_livre') found.push(...partErrors(facture, 'facture_non_livre', ''))
      else if (kind === 'livre_non_facture') found.push(...partErrors(livre, 'livre_non_facture', ''))
      else {
        found.push(...partErrors(facture, 'facture_non_livre', 'Produit facturé : '))
        found.push(...partErrors(livre, 'livre_non_facture', 'Produit reçu à la place : '))
        if (sameProduct(facture, livre)) found.push(MSG_CONFUSION_IDENTIQUE)
      }
    }
    if (found.length > 0) {
      setErrors([...new Set(found)])
      return
    }

    // Une réclamation active identique existe déjà (même fournisseur, facture,
    // type et produit) : on demande avant d'enregistrer un doublon, qui
    // gonflerait les montants « en jeu » et enverrait le produit deux fois.
    if (!skipDuplicateCheck) {
      const parties =
        kind === 'confusion'
          ? [['facture_non_livre', facture], ['livre_non_facture', livre]]
          : [[kind, kind === 'facture_non_livre' ? facture : livre]]
      const lines = parties.flatMap(([type, p]) =>
        findDuplicateClaims(claims, {
          supplier_name: common.supplier_name,
          bl_reference: common.bl_reference,
          type,
          designation: p.designation,
          code_mediciel: p.code_mediciel,
          cip: p.cip,
        }).map((d) => `« ${d.designation} » est déjà dans les réclamations actives (${TYPE_LABELS[d.type] || d.type}, saisie le ${formatDateFr(d.created_at || d.date_constat)}).`),
      )
      if (lines.length > 0) {
        setErrors([])
        setDupAsk({ signature: dupSignature, lines: [...new Set(lines)] })
        return
      }
    }

    busyRef.current = true
    setSubmitting(true)
    setErrors([])
    try {
      if (kind === 'confusion') {
        await createConfusion({ facture: partPayload(facture), livre: partPayload(livre), common })
        setSaved({ text: `Confusion enregistrée (2 lignes) : « ${facture.designation.trim()} » facturé, « ${livre.designation.trim()} » reçu à la place.` })
      } else {
        const part = kind === 'facture_non_livre' ? facture : livre
        await createReclamation({ ...common, type: kind, ...partPayload(part) })
        setSaved({ text: `Réclamation enregistrée : ${part.quantite.trim()} × ${part.designation.trim()}.` })
      }
      // On garde fournisseur, facture, date et type : au déballage on en
      // saisit souvent plusieurs d'affilée sur la même facture.
      setFacture(EMPTY_PART)
      setLivre(EMPTY_PART)
      setNote('')
      setDupAsk(null)
      onCreated()
    } catch (err) {
      setErrors([err.message])
    } finally {
      busyRef.current = false
      setSubmitting(false)
    }
  }

  const blLabel =
    kind === 'livre_non_facture'
      ? 'Facture ou livraison où c’est arrivé'
      : kind === 'confusion'
        ? 'Facture concernée (la même pour les deux produits)'
        : 'Facture concernée'

  return (
    <div style={{ ...boxBase, marginBottom: 16, color: 'var(--color-text)' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 12 }}>
        <div style={{ flex: 1, fontFamily: 'var(--font-heading)', fontSize: 17 }}>Nouvelle réclamation</div>
        <Btn small onClick={onClose}>Fermer</Btn>
      </div>

      {saved && (
        <div ref={savedRef} role="status" style={{ ...okBox, marginBottom: 12 }}>
          {saved.text} Vous pouvez en saisir une autre sur la même facture, ou fermer.
        </div>
      )}

      {helpersError && (
        <div style={{ ...warnBox, marginBottom: 12, fontSize: 12.5 }}>
          Les suggestions (fournisseurs, factures récentes) ne se chargent pas. Vous pouvez tout saisir à la main.
        </div>
      )}

      <Field label="1. Quel fournisseur ?" hint={supplierHint}>
        <input
          value={supplier}
          onChange={(e) => setSupplier(e.target.value)}
          placeholder="Choisissez ci-dessous ou écrivez le nom"
          autoComplete="off"
          maxLength={200}
          style={inputStyle}
        />
      </Field>
      {suppliers.length > 0 && (
        <div role="group" aria-label="Fournisseurs connus" style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 8 }}>
          {suppliers.slice(0, 12).map((s) => (
            <Btn key={s} small pressed={supplierKey(s) === supplierKey(supplier)} onClick={() => setSupplier(s)}>
              {s}
            </Btn>
          ))}
        </div>
      )}

      <div style={{ ...kicker, margin: '18px 0 8px' }}>2. Quel problème ?</div>
      <div role="radiogroup" aria-label="Type de réclamation" style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
        {KINDS.map((k) => {
          const selected = kind === k.id
          return (
            <button
              key={k.id}
              type="button"
              role="radio"
              aria-checked={selected}
              onClick={() => setKind(k.id)}
              style={{
                flex: '1 1 210px',
                padding: '12px 14px',
                textAlign: 'left',
                border: `1px solid ${selected ? 'var(--color-accent)' : 'var(--color-divider)'}`,
                background: selected ? 'color-mix(in srgb, var(--color-accent) 12%, transparent)' : 'var(--color-bg)',
                color: 'var(--color-text)',
                fontFamily: 'inherit',
                cursor: 'pointer',
              }}
            >
              <div style={{ fontSize: 14.5, fontWeight: 500 }}>{k.title}</div>
              <div style={{ fontSize: 12, color: 'var(--color-neutral-400)', marginTop: 3, lineHeight: 1.4 }}>{k.hint}</div>
            </button>
          )
        })}
      </div>

      {kind && (
        <>
          <div style={{ ...kicker, margin: '18px 0 8px' }}>3. Les détails</div>

          <Field label={blLabel}>
            <input
              value={blRef}
              onChange={(e) => setBlRef(e.target.value)}
              placeholder="N° de facture, tel qu'écrit sur le papier"
              autoComplete="off"
              maxLength={200}
              style={inputStyle}
            />
          </Field>
          {supplierBls.length > 0 && (
            <div role="group" aria-label="Factures récentes de ce fournisseur" style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 8 }}>
              {supplierBls.slice(0, 8).map((b) => (
                <Btn key={`${b.supplier_name}|${b.bl_reference}`} small pressed={norm(b.bl_reference) === norm(blRef)} onClick={() => setBlRef(b.bl_reference)}>
                  {b.bl_reference} · {formatDateFr(b.created_at)}
                </Btn>
              ))}
            </div>
          )}
          {needLines && blLines.loading && (
            <div style={{ fontSize: 12, color: 'var(--color-neutral-500)', marginTop: 8 }}>Recherche des lignes de cette facture…</div>
          )}
          {needLines && !blLines.loading && blLines.error && (
            <div role="status" style={{ fontSize: 12, color: 'var(--color-warn)', marginTop: 8 }}>
              Lecture des lignes de cette facture impossible ({blLines.error}) : écrivez le produit ci-dessous.
            </div>
          )}
          {needLines && !blLines.loading && !blLines.error && blLines.data && blLines.data.length === 0 && (
            <div role="status" style={{ fontSize: 12, color: 'var(--color-neutral-500)', marginTop: 8 }}>
              Cette facture n'est pas dans l'historique de ce fournisseur : écrivez le produit ci-dessous.
            </div>
          )}

          {kind === 'facture_non_livre' && (
            <PartFields
              part={facture}
              onChange={updateFacture}
              lines={blLines.data}
              title="Le produit facturé mais pas reçu"
            />
          )}
          {kind === 'livre_non_facture' && (
            <PartFields part={livre} onChange={updateLivre} title="Le produit reçu mais pas facturé" priceHint="Pré-rempli avec le dernier prix connu, vous pouvez le corriger." />
          )}
          {kind === 'confusion' && (
            <>
              <PartFields
                part={facture}
                onChange={updateFacture}
                lines={blLines.data}
                title="Le produit FACTURÉ (sur la facture, mais pas reçu)"
              />
              <PartFields
                part={livre}
                onChange={updateLivre}
                title="Le produit REÇU à la place (pas sur la facture)"
                priceHint="Pré-rempli avec le dernier prix connu, vous pouvez le corriger."
              />
            </>
          )}

          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(190px, 1fr))', gap: 12, marginTop: 16 }}>
            <Field label="Date constatée">
              <input type="date" value={date} max={todayIso} onChange={(e) => setDate(e.target.value)} style={inputStyle} />
            </Field>
            <Field label="Saisi par" hint="Retenu sur cet appareil pour la prochaine fois.">
              <input value={saisiPar} onChange={(e) => onSaisiParChange(e.target.value)} autoComplete="name" maxLength={100} style={inputStyle} />
            </Field>
          </div>
          <Field
            label="Note (facultatif)"
            style={{ marginTop: 12 }}
            hint="Cette note apparaît dans l'Excel envoyé au fournisseur : pas de prix, pas de remarque interne."
          >
            <input value={note} onChange={(e) => setNote(e.target.value)} autoComplete="off" maxLength={1000} style={inputStyle} />
          </Field>

          {errors.length > 0 && (
            <div role="alert" style={{ ...errorBox, marginTop: 14 }}>
              {errors.map((e) => (
                <div key={e}>{e}</div>
              ))}
            </div>
          )}

          {showDup && (
            <div role="alert" style={{ ...warnBox, marginTop: 14 }}>
              {dupAsk.lines.map((l) => (
                <div key={l}>{l}</div>
              ))}
              <div style={{ marginTop: 6 }}>L'enregistrer quand même ?</div>
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 8 }}>
                <Btn small variant="primary" disabled={submitting} onClick={() => submit(true)}>
                  {submitting ? 'Enregistrement…' : 'Oui, l’enregistrer quand même'}
                </Btn>
                <Btn small disabled={submitting} onClick={() => setDupAsk(null)}>Non, je corrige</Btn>
              </div>
            </div>
          )}

          <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', marginTop: 16 }}>
            <PrimaryButton onClick={() => submit()} disabled={submitting}>
              {submitting ? 'Enregistrement…' : kind === 'confusion' ? 'Enregistrer la confusion (2 lignes)' : 'Enregistrer la réclamation'}
            </PrimaryButton>
            <SecondaryButton onClick={onClose}>Terminé</SecondaryButton>
          </div>
        </>
      )}
    </div>
  )
}

/** Un produit : lignes de la facture à cliquer, désignation (avec suggestions), quantité, prix. */
function PartFields({ title, part, onChange, lines, priceHint }) {
  const [lineFilter, setLineFilter] = useState('')
  const q = part.designation.trim()
  const suggestions = useDebouncedLoader(`p|${q.toLowerCase()}`, q.length >= 2 && !part.picked, () => searchProducts(q), 350)

  // Une ligne de facture porte sa quantité (« sur la facture : N ») : on la
  // propose comme quantité réclamée, modifiable. Les produits cherchés dans
  // l'historique n'en ont pas : la quantité saisie reste inchangée.
  const pick = (item) => {
    const qte = Number(item.qty_livree)
    onChange({
      designation: item.designation || '',
      code_mediciel: item.code_mediciel || '',
      cip: item.cip || '',
      prix: item.prix_achat_eur != null ? fmtInput(item.prix_achat_eur) : '',
      picked: true,
      ...(Number.isFinite(qte) && qte > 0 ? { quantite: fmtInput(qte) } : {}),
    })
  }

  const f = norm(lineFilter)
  const shownLines = (lines || []).filter((l) => !f || norm(l.designation).includes(f))

  return (
    <div style={{ marginTop: 16, paddingTop: 14, borderTop: '1px solid var(--color-divider)' }}>
      <div style={{ fontSize: 14, fontWeight: 500, marginBottom: 10 }}>{title}</div>

      {lines && lines.length > 0 && (
        <div style={{ marginBottom: 12 }}>
          <div style={{ ...kicker, marginBottom: 6 }}>Lignes de cette facture — touchez le produit concerné</div>
          {lines.length > 8 && (
            <input
              value={lineFilter}
              onChange={(e) => setLineFilter(e.target.value)}
              placeholder="Filtrer les lignes…"
              aria-label="Filtrer les lignes de la facture"
              style={{ ...inputStyle, marginBottom: 6 }}
            />
          )}
          <div style={{ maxHeight: 220, overflowY: 'auto', border: '1px solid var(--color-divider)', background: 'var(--color-bg)' }}>
            {shownLines.length === 0 && <div style={{ padding: 10, fontSize: 12.5, color: 'var(--color-neutral-500)' }}>Aucune ligne ne correspond.</div>}
            {shownLines.map((l, i) => (
              <button
                key={`${l.code_mediciel || l.cip || ''}-${i}`}
                type="button"
                onClick={() => pick(l)}
                style={{
                  display: 'flex',
                  flexWrap: 'wrap',
                  gap: '2px 12px',
                  width: '100%',
                  padding: '8px 10px',
                  textAlign: 'left',
                  border: 0,
                  boxShadow: 'inset 0 -1px 0 var(--color-divider)',
                  background: 'transparent',
                  color: 'var(--color-text)',
                  fontFamily: 'inherit',
                  fontSize: 13,
                  cursor: 'pointer',
                }}
              >
                <span style={{ flex: '1 1 200px', minWidth: 0, overflowWrap: 'anywhere' }}>{l.designation}</span>
                <span className="num" style={{ color: 'var(--color-neutral-500)', fontSize: 12 }}>
                  sur la facture : {l.qty_livree ?? '?'}
                  {l.prix_achat_eur != null ? ` · ${fmtEurUnit(Number(l.prix_achat_eur))}` : ''}
                </span>
              </button>
            ))}
          </div>
          <div style={{ fontSize: 11.5, color: 'var(--color-neutral-500)', marginTop: 4 }}>
            Le produit n'y est pas (il n'a peut-être pas été enregistré à l'export) ? Écrivez-le ci-dessous.
          </div>
        </div>
      )}

      {/* Retaper la désignation d'un produit choisi : le prix repris de l'ancien
          produit ne correspond plus, on le vide (sinon il fausserait le montant « en jeu »). */}
      <Field label="Produit (désignation)">
        <input
          value={part.designation}
          onChange={(e) =>
            onChange({ designation: e.target.value, code_mediciel: '', cip: '', picked: false, ...(part.picked ? { prix: '' } : {}) })
          }
          placeholder="Écrivez le nom : les produits connus apparaissent"
          autoComplete="off"
          maxLength={300}
          style={inputStyle}
        />
      </Field>

      {q.length >= 2 && !part.picked && (
        <div style={{ marginTop: 6 }}>
          {suggestions.loading && <div style={{ fontSize: 12, color: 'var(--color-neutral-500)' }}>Recherche…</div>}
          {suggestions.error && <div style={{ fontSize: 12, color: 'var(--color-warn)' }}>Recherche impossible ({suggestions.error}) : saisie libre.</div>}
          {suggestions.data && suggestions.data.length === 0 && (
            <div style={{ fontSize: 12, color: 'var(--color-neutral-500)' }}>Aucun produit connu avec ce nom : saisie libre, c'est possible.</div>
          )}
          {suggestions.data && suggestions.data.length > 0 && (
            <div style={{ border: '1px solid var(--color-divider)', background: 'var(--color-bg)', maxHeight: 220, overflowY: 'auto' }}>
              {suggestions.data.map((s, i) => (
                <button
                  key={`${s.code_mediciel || s.designation}-${i}`}
                  type="button"
                  onClick={() => pick(s)}
                  style={{
                    display: 'flex',
                    flexWrap: 'wrap',
                    gap: '2px 12px',
                    width: '100%',
                    padding: '8px 10px',
                    textAlign: 'left',
                    border: 0,
                    boxShadow: 'inset 0 -1px 0 var(--color-divider)',
                    background: 'transparent',
                    color: 'var(--color-text)',
                    fontFamily: 'inherit',
                    fontSize: 13,
                    cursor: 'pointer',
                  }}
                >
                  <span style={{ flex: '1 1 200px', minWidth: 0, overflowWrap: 'anywhere' }}>{s.designation}</span>
                  <span className="num" style={{ color: 'var(--color-neutral-500)', fontSize: 12 }}>
                    {s.prix_achat_eur != null ? `dernier prix ${fmtEurUnit(Number(s.prix_achat_eur))}` : 'prix inconnu'}
                  </span>
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {part.picked && (part.code_mediciel || part.cip) && (
        <div className="num" style={{ fontSize: 11.5, color: 'var(--color-neutral-500)', marginTop: 5 }}>
          Produit reconnu{part.code_mediciel ? ` · code ${part.code_mediciel}` : ''}
          {part.cip ? ` · CIP ${part.cip}` : ''}
        </div>
      )}

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))', gap: 12, marginTop: 12 }}>
        <Field label="Quantité">
          <input value={part.quantite} onChange={(e) => onChange({ quantite: e.target.value })} inputMode="decimal" autoComplete="off" style={inputStyle} />
        </Field>
        <Field
          label="Prix unitaire HT en € (facultatif)"
          hint={part.prix.trim() === '' ? 'Vide = prix inconnu : le montant ne sera pas compté.' : priceHint}
        >
          <input value={part.prix} onChange={(e) => onChange({ prix: e.target.value })} inputMode="decimal" autoComplete="off" placeholder="prix inconnu" style={inputStyle} />
        </Field>
      </div>
    </div>
  )
}

/* ------------------------------------------------------------------ *
 * Relance (panneau)
 * ------------------------------------------------------------------ */

function RelancePanel({ claims, defaultSupplier, today, saisiPar, onSaisiParChange, onMarked, onClose }) {
  // Par fournisseur : n = à relancer, nVerif = « À vérifier » (reprises de
  // fichiers Excel, pas encore confirmées : elles ne partent PAS dans le message,
  // sinon la relance les ferait passer « Ouverte » sans que personne les vérifie).
  const withActive = useMemo(
    () =>
      groupBySupplier(claims.filter((c) => isActive(c))).map((g) => ({
        name: g.supplier,
        n: g.claims.filter((c) => c.statut !== 'a_verifier').length,
        nVerif: g.claims.filter((c) => c.statut === 'a_verifier').length,
      })),
    [claims],
  )
  const [supplier, setSupplier] = useState(() => {
    const parDefaut = defaultSupplier ? withActive.find((s) => supplierKey(s.name) === supplierKey(defaultSupplier)) : null
    if (parDefaut) return parDefaut.name
    return withActive.length === 1 ? withActive[0].name : ''
  })
  const [edit, setEdit] = useState({ base: null, text: '' })
  const [feedback, setFeedback] = useState(null)
  const [excelBusy, setExcelBusy] = useState(false)
  const [confirming, setConfirming] = useState(false)
  const [marking, setMarking] = useState(false)
  const [markedIds, setMarkedIds] = useState([])
  const [markError, setMarkError] = useState(null)
  const busyRef = useRef(false)

  // Le fournisseur choisi, retrouvé par sa clé : si l'écriture affichée change
  // après une mise à jour de la liste, la sélection reste la bonne.
  const selected = withActive.find((s) => supplierKey(s.name) === supplierKey(supplier)) || null
  const list = useMemo(() => (supplier ? claimsForRelance(claims, supplier) : []), [claims, supplier])
  const built = useMemo(() => (list.length > 0 ? buildWhatsappMessage(list, { today }) : ''), [list, today])
  // Un texte retouché à la main n'est gardé que tant que le message de
  // départ n'a pas changé (autre fournisseur, nouvelle réclamation).
  const text = edit.base === built ? edit.text : built
  const edited = edit.base === built && edit.text !== built

  const todayIso = isoDate(today)
  const relancedToday = (c) => Boolean(c.derniere_relance) && isoDate(new Date(c.derniere_relance)) === todayIso
  const toMark = list.filter((c) => !markedIds.includes(c.id) && !relancedToday(c))

  const copy = async () => {
    const ok = await copyText(text)
    setFeedback(
      ok
        ? { kind: 'ok', text: 'Message copié. Collez-le dans WhatsApp.' }
        : { kind: 'error', text: 'Copie impossible ici : sélectionnez le texte et copiez-le à la main.' },
    )
  }

  const downloadExcel = async () => {
    if (excelBusy) return
    setExcelBusy(true)
    try {
      // csvGenerator embarque xlsx : chargé à la demande (comme « Estimer une commande »).
      const { downloadBlob, generateReclamationsXlsxBlob } = await import('../utils/csvGenerator.js')
      const blob = generateReclamationsXlsxBlob(list, { supplierName: supplier, date: today.toLocaleDateString('fr-FR') })
      downloadBlob(blob, `RECLAMATIONS-${fileSlug(supplier)}-${todayIso}.xlsx`)
      setFeedback({ kind: 'ok', text: 'Fichier Excel téléchargé (sans les prix des produits).' })
    } catch (err) {
      setFeedback({ kind: 'error', text: `Excel impossible : ${err.message}` })
    } finally {
      setExcelBusy(false)
    }
  }

  const markRelanced = async () => {
    if (busyRef.current || toMark.length === 0) return
    busyRef.current = true
    setMarking(true)
    setMarkError(null)
    const ids = toMark.map((c) => c.id)
    try {
      await addEvent(ids, { event: 'relance', saisi_par: saisiPar.trim() || null })
      setMarkedIds((prev) => [...prev, ...ids])
      setConfirming(false)
      onMarked(`${ids.length} réclamation${plural(ids.length, '', 's')} marquée${plural(ids.length, '', 's')} comme relancée${plural(ids.length, '', 's')} (${supplier}).`)
    } catch (err) {
      setMarkError(err.message)
    } finally {
      busyRef.current = false
      setMarking(false)
    }
  }

  return (
    <div style={{ ...boxBase, marginBottom: 16, color: 'var(--color-text)' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 12 }}>
        <div style={{ flex: 1, fontFamily: 'var(--font-heading)', fontSize: 17 }}>Relancer le fournisseur</div>
        <Btn small onClick={onClose}>Fermer</Btn>
      </div>

      {withActive.length === 0 ? (
        <div style={{ fontSize: 13, color: 'var(--color-neutral-400)' }}>Aucune réclamation active : il n'y a personne à relancer.</div>
      ) : (
        <>
          <Field label="Fournisseur à relancer">
            <select value={selected ? selected.name : ''} onChange={(e) => { setSupplier(e.target.value); setFeedback(null); setConfirming(false) }} style={inputStyle}>
              <option value="">Choisir…</option>
              {withActive.map((s) => (
                <option key={s.name} value={s.name}>
                  {s.name} — {s.n} à relancer{s.nVerif > 0 ? `, ${s.nVerif} à vérifier d'abord` : ''}
                </option>
              ))}
            </select>
          </Field>

          {selected && selected.nVerif > 0 && (
            <div style={{ ...warnBox, marginTop: 10, fontSize: 12.5, lineHeight: 1.5 }}>
              {selected.nVerif} réclamation{plural(selected.nVerif, '', 's')} « À vérifier » {plural(selected.nVerif, 'ne part', 'ne partent')} pas
              dans ce message : {plural(selected.nVerif, 'ancienne réclamation reprise', 'anciennes réclamations reprises')} d'un fichier Excel,
              pas encore confirmée{plural(selected.nVerif, '', 's')}. Confirmez-{plural(selected.nVerif, 'la', 'les')} d'abord, toutes d'un
              coup : bouton « Confirmer les anciennes… » en haut de l'écran.
            </div>
          )}

          {supplier && list.length > 0 && (
            <>
              <Field
                label={`Message WhatsApp — ${list.length} ligne${plural(list.length, '', 's')}, sans aucun prix`}
                style={{ marginTop: 14 }}
                hint="Vous pouvez corriger le texte avant de l'envoyer."
              >
                <textarea
                  value={text}
                  onChange={(e) => setEdit({ base: built, text: e.target.value })}
                  rows={12}
                  style={{ ...inputStyle, lineHeight: 1.5, resize: 'vertical' }}
                />
              </Field>
              {edited && (
                <div style={{ marginTop: 6 }}>
                  <Btn small onClick={() => setEdit({ base: null, text: '' })}>Remettre le texte d'origine</Btn>
                </div>
              )}

              <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center', marginTop: 14 }}>
                <Btn onClick={copy}>Copier le message</Btn>
                <a
                  href={whatsappUrl(text)}
                  target="_blank"
                  rel="noopener noreferrer"
                  style={{
                    padding: '8px 14px',
                    border: '1px solid var(--color-accent)',
                    color: 'var(--color-accent)',
                    fontSize: 13,
                    whiteSpace: 'nowrap',
                    textDecoration: 'none',
                  }}
                >
                  Ouvrir WhatsApp
                </a>
                <Btn disabled={excelBusy} onClick={downloadExcel}>{excelBusy ? 'Préparation…' : 'Télécharger l’Excel'}</Btn>
              </div>
              {list.some((c) => c.note) && (
                <div style={{ fontSize: 12, color: 'var(--color-neutral-500)', marginTop: 8 }}>
                  L'Excel reprend aussi les notes saisies avec les réclamations (colonne « Note »), pas le message WhatsApp.
                </div>
              )}
              {text.length > 1800 && (
                <div style={{ fontSize: 12, color: 'var(--color-warn)', marginTop: 8 }}>
                  Message long : si WhatsApp ne l'affiche pas en entier, utilisez « Copier le message » puis collez-le.
                </div>
              )}
              {feedback && (
                <div role={feedback.kind === 'error' ? 'alert' : 'status'} style={{ fontSize: 12.5, marginTop: 8, color: feedback.kind === 'error' ? 'var(--color-error)' : 'var(--color-accent-300)' }}>
                  {feedback.text}
                </div>
              )}

              <div style={{ marginTop: 18, paddingTop: 14, borderTop: '1px solid var(--color-divider)' }}>
                <div style={{ fontSize: 13, color: 'var(--color-neutral-300)', lineHeight: 1.5, marginBottom: 10 }}>
                  Une fois le message envoyé, marquez ces réclamations comme relancées : l'historique garde la date de
                  chaque relance.
                </div>
                {toMark.length === 0 ? (
                  <Btn disabled>Relance enregistrée ✓</Btn>
                ) : !confirming ? (
                  <Btn onClick={() => { setConfirming(true); setMarkError(null) }}>
                    Marquer ces réclamations comme relancées ({toMark.length})
                  </Btn>
                ) : (
                  <div style={{ ...boxBase, background: 'var(--color-bg)' }}>
                    <div style={{ color: 'var(--color-neutral-200)', lineHeight: 1.5 }}>
                      Confirmer : vous avez relancé <strong>{supplier}</strong> pour {toMark.length} réclamation{plural(toMark.length, '', 's')} ?
                    </div>
                    <Field label="Relancé par (facultatif)" style={{ marginTop: 8 }}>
                      <input value={saisiPar} onChange={(e) => onSaisiParChange(e.target.value)} autoComplete="name" maxLength={100} style={inputStyle} />
                    </Field>
                    {markError && <div role="alert" style={{ color: 'var(--color-error)', fontSize: 12.5, marginTop: 8 }}>{markError}</div>}
                    <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 10 }}>
                      <Btn variant="primary" disabled={marking} onClick={markRelanced}>
                        {marking ? 'Enregistrement…' : 'Oui, marquer comme relancées'}
                      </Btn>
                      <Btn disabled={marking} onClick={() => setConfirming(false)}>Non</Btn>
                    </div>
                  </div>
                )}
              </div>
            </>
          )}

          {supplier && list.length === 0 && (
            <div style={{ fontSize: 13, color: 'var(--color-neutral-400)', marginTop: 12 }}>Aucune réclamation à relancer pour ce fournisseur.</div>
          )}
        </>
      )}
    </div>
  )
}
