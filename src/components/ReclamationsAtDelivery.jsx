import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { fmtEurUnit } from '../blConstants.js'
import {
  activeClaimsForSupplier,
  buildRegleEvent,
  confusionNote,
  daysSince,
  formatDateFr,
  otherSuppliersWithActiveClaims,
  preselectSuggestion,
  supplierKey,
} from '../utils/reclamations.js'
import { addEvent } from '../utils/reclamationsApi.js'
import { cleRef, useDeliveryClaims } from '../useDeliveryClaims.js'

/**
 * Les réclamations fournisseur au moment du BL SUIVANT (étape 2 du suivi).
 *
 * Quand la chargée ouvre la facture d'un fournisseur qui a des réclamations
 * actives, l'appli l'aide à savoir si le fournisseur a tenu ses promesses :
 *  - « livré non facturé » : l'appli SUGGÈRE les lignes de cette facture qui
 *    correspondent ; la chargée valide (ou non) ;
 *  - « facturé non livré » : la chargée COCHE ce qui est arrivé dans le colis ;
 *    si le produit réapparaît sur la facture, un avertissement (sans conclure)
 *    signale le risque de double facturation.
 * Ce qui n'est pas réglé reste ouvert : l'écran Réclamations (accueil) sert à
 * le relancer.
 *
 * RÈGLES D'OR de ce fichier :
 *  - on ne quitte JAMAIS la session de BL (changer d'écran dans App.jsx la
 *    démonterait et ferait perdre le travail) : tout est bandeau + panneau ;
 *  - aucune écriture sans clic sur « Enregistrer » PUIS confirmation ; aucune
 *    écriture à l'export ; un événement « regle » s'AJOUTE (jamais de
 *    modification, voir reclamationsApi.js) et il est définitif ;
 *  - le bandeau est silencieux si Supabase est absent, en pause ou en erreur :
 *    il ne doit jamais gêner le travail sur le BL.
 */

/* ------------------------------------------------------------------ *
 * Styles et petits utilitaires (la logique métier vit dans
 * utils/reclamations.js ; ces styles reprennent ceux de Reclamations.jsx)
 * ------------------------------------------------------------------ */

const kicker = {
  fontSize: 10,
  letterSpacing: '.1em',
  textTransform: 'uppercase',
  color: 'var(--color-neutral-500)',
}

const boxBase = {
  border: '1px solid var(--color-divider)',
  background: 'var(--color-surface)',
  padding: '10px 12px',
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
const okBox = {
  ...boxBase,
  border: '1px solid color-mix(in srgb, var(--color-accent) 40%, transparent)',
  background: 'color-mix(in srgb, var(--color-accent) 10%, transparent)',
  color: 'var(--color-accent-200)',
}

const inputStyle = {
  width: '100%',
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

// Valeur de repli posée par App.jsx quand le BL ne donne aucun fournisseur.
const FOURNISSEUR_INCONNU = 'Fournisseur non renseigné'

const BY_TEXT = { code: 'même code', cip: 'même CIP', libelle: 'même libellé' }

function loadSaisiPar() {
  try {
    return (localStorage.getItem(SAISI_PAR_KEY) || '').trim()
  } catch {
    return '' // stockage bloqué (navigation privée) : l'événement part sans nom
  }
}

const plural = (n, one, many) => (n > 1 ? many : one)

function fmtQte(q) {
  const n = Number(q)
  return Number.isFinite(n) ? n.toLocaleString('fr-FR') : String(q ?? '')
}

/** « constatée le 03/11/2026 · il y a 42 j » */
function ageText(claim, today) {
  const date = formatDateFr(claim.date_constat)
  const jours = daysSince(claim.date_constat, today || undefined)
  const quand = jours === 0 ? 'aujourd’hui' : `il y a ${jours} j`
  return date ? `constatée le ${date} · ${quand}` : quand
}

function uniq(values) {
  return [...new Set(values.filter(Boolean))]
}

const isLivre = (s) => s.claim.type === 'livre_non_facture'

/* ------------------------------------------------------------------ *
 * Briques d'interface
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
        cursor: disabled ? 'not-allowed' : 'pointer',
        opacity: disabled ? 0.45 : 1,
        width: block ? '100%' : 'auto',
      }}
    >
      {children}
    </button>
  )
}

function Pill({ children, color, title }) {
  return (
    <span
      title={title}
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
        minHeight: 44, // une chargée qui tient un colis : cible large
        marginTop: 10,
        padding: '6px 12px',
        border: `1px solid ${checked ? 'var(--color-accent)' : 'var(--color-divider)'}`,
        background: checked ? 'color-mix(in srgb, var(--color-accent) 12%, transparent)' : 'var(--color-bg)',
        cursor: disabled ? 'not-allowed' : 'pointer',
        opacity: disabled ? 0.6 : 1,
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

function SectionTitle({ id, title, hint }) {
  return (
    <div style={{ padding: '0 clamp(14px, 4vw, 22px)', margin: '22px 0 8px' }}>
      <h3 id={id} style={{ margin: 0, fontFamily: 'var(--font-heading)', fontSize: 15.5, fontWeight: 500 }}>
        {title}
      </h3>
      <div style={{ fontSize: 12.5, color: 'var(--color-neutral-400)', marginTop: 3, lineHeight: 1.5 }}>{hint}</div>
    </div>
  )
}

/**
 * Une réclamation : ce qui a été réclamé, ce que l'appli a trouvé sur la
 * facture en cours, et la case à cocher.
 */
function ClaimItem({ item, kind, today, claimsForNotes, linesByIdx, currentRefs, checked, canCheck, partage, disabled, onToggle }) {
  const showRefs = currentRefs.length > 1
  const { claim, matches, qtyFound, partial, refacture } = item
  const confusion = confusionNote(claim, claimsForNotes)
  const libelleSeul = matches.length > 0 && matches.every((m) => m.by === 'libelle')
  // Un bon de commande couvrait la ligne : une partie des unités facturées peut
  // venir de cette commande, pas de la régularisation.
  const commande = matches.some((m) => Number(m.commande) > 0)
  const sansIdentifiant = !String(claim.code_mediciel ?? '').trim() && !String(claim.cip ?? '').trim()
  const nomCase = `${fmtQte(claim.quantite)} × ${claim.designation}`
  // « Reçu » règle toute la réclamation : au-delà d'une unité, on dit « en totalité ».
  const toutLeLot = Number(claim.quantite) > 1
  // Une réclamation née de CETTE facture n'est jamais rapprochée d'elle-même
  // (ce serait la facture d'origine, pas la suivante) : on le dit, plutôt qu'un
  // « pas sur cette facture » trompeur.
  const dIci = currentRefs.some((r) => cleRef(r) === cleRef(claim.bl_reference))

  return (
    <li
      style={{
        listStyle: 'none',
        padding: '12px clamp(14px, 4vw, 22px)',
        boxShadow: 'inset 0 -1px 0 var(--color-divider)',
        // Une réclamation sans rapprochement est « grisée » : rien à faire dessus.
        opacity: kind === 'livre' && matches.length === 0 ? 0.7 : 1,
      }}
    >
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'baseline', gap: '4px 10px' }}>
        <span className="num" style={{ fontSize: 14.5, fontWeight: 600 }}>
          {fmtQte(claim.quantite)} ×
        </span>
        <span style={{ fontSize: 14.5, fontWeight: 500, minWidth: 0, overflowWrap: 'anywhere' }}>{claim.designation}</span>
        {claim.statut === 'a_verifier' && (
          <Pill color="var(--color-warn)" title="Ancienne réclamation reprise d’un fichier, pas encore confirmée.">
            ancienne
          </Pill>
        )}
      </div>
      <div className="num" style={{ fontSize: 12.5, color: 'var(--color-neutral-400)', marginTop: 4, overflowWrap: 'anywhere' }}>
        {kind === 'livre' ? 'Livraison / facture' : 'Facture'} N° {claim.bl_reference} · {ageText(claim, today)}
      </div>
      {confusion && <div style={{ fontSize: 12, color: 'var(--color-accent-300)', marginTop: 3 }}>⇄ {confusion}</div>}

      {kind === 'livre' && (
        <>
          {matches.length === 0 ? (
            <div style={{ fontSize: 13, color: 'var(--color-neutral-500)', marginTop: 8 }}>
              {dIci
                ? 'Réclamation née de cette même facture : à chercher sur la prochaine.'
                : `Aucune ligne identique trouvée sur cette facture.${sansIdentifiant ? ' Cette réclamation n’a ni code ni CIP : vérifiez à la main sur la facture.' : ''}`}
            </div>
          ) : (
            <div style={{ ...okBox, marginTop: 8 }}>
              <div style={{ fontWeight: 600 }}>Trouvé sur cette facture :</div>
              {matches.map((m) => (
                <div key={m.lineIdx} style={{ marginTop: 2, overflowWrap: 'anywhere' }}>
                  <span className="num">{fmtQte(m.qty)} ×</span> {m.label}{' '}
                  <span className="num" style={{ color: 'var(--color-neutral-300)' }}>
                    (ligne n° {m.lineIdx + 1}, {BY_TEXT[m.by] || m.by}
                    {m.commande !== undefined ? `, commandé ${fmtQte(m.commande)}` : ''}
                    {showRefs && m.blReference ? `, facture ${m.blReference}` : ''})
                  </span>
                </div>
              ))}
              {partial && (
                <div style={{ marginTop: 6, color: 'var(--color-warn)' }}>
                  <div style={{ fontWeight: 600 }}>
                    {fmtQte(qtyFound)} sur {fmtQte(claim.quantite)} seulement : le reste n’est pas facturé.
                  </div>
                  <div style={{ marginTop: 2 }}>
                    Pas de case ici : une réclamation réglée se ferme en entier et le reste ne serait plus suivi. Elle reste
                    ouverte ; traitez-la dans Réclamations, à l’accueil, après l’export.
                  </div>
                </div>
              )}
              {commande && (
                <div style={{ marginTop: 6, color: 'var(--color-warn)' }}>
                  Ce produit avait été commandé : une partie des unités facturées peut venir de la commande. Vérifiez avant de cocher.
                </div>
              )}
              {libelleSeul && (
                <div style={{ marginTop: 6, color: 'var(--color-warn)' }}>
                  Rapproché par le libellé seulement : vérifiez le dosage et le conditionnement avant de cocher.
                </div>
              )}
              {partage && (
                <div style={{ marginTop: 6, color: 'var(--color-warn)' }}>
                  Ces unités servent déjà à une autre réclamation du même produit : la facture ne les porte qu’une fois.
                  Pas de pré-coche, vérifiez avant de cocher.
                </div>
              )}
            </div>
          )}
          {canCheck && (
            <CheckRow checked={checked} disabled={disabled} onChange={onToggle} label="Régularisé" ariaLabel={`Régularisé : ${nomCase}`} />
          )}
        </>
      )}

      {kind === 'facture' && (
        <>
          {refacture && (
            <div role="note" style={{ ...warnBox, marginTop: 8, lineHeight: 1.5 }}>
              <div style={{ fontWeight: 600 }}>
                ⚠ Ce produit figure de nouveau sur cette facture (
                {Number(qtyFound) > 0
                  ? `${fmtQte(qtyFound)} ${plural(Number(qtyFound), 'unité', 'unités')}`
                  : 'quantité nulle ou non lue : regardez le prix de la ligne'}
                ) : vérifiez qu’il n’est pas facturé deux fois.
              </div>
              {matches.map((m) => {
                const prix = Number(linesByIdx.get(m.lineIdx)?.eur)
                return (
                  <div key={m.lineIdx} className="num" style={{ marginTop: 3, fontSize: 12.5, overflowWrap: 'anywhere' }}>
                    {fmtQte(m.qty)} × {m.label} (ligne n° {m.lineIdx + 1}
                    {Number.isFinite(prix) ? `, ${fmtEurUnit(prix)} l’unité` : ''}
                    {showRefs && m.blReference ? `, facture ${m.blReference}` : ''})
                  </div>
                )
              })}
            </div>
          )}
          <CheckRow
            checked={checked}
            disabled={disabled}
            onChange={onToggle}
            label={toutLeLot ? 'Reçu en totalité' : 'Reçu'}
            ariaLabel={`${toutLeLot ? 'Reçu en totalité' : 'Reçu'} : ${nomCase}`}
          />
          {toutLeLot && (
            <div style={{ fontSize: 12.5, color: 'var(--color-neutral-400)', marginTop: 6, lineHeight: 1.5 }}>
              Une partie seulement est arrivée ? Ne cochez pas : la réclamation reste ouverte.
            </div>
          )}
        </>
      )}
    </li>
  )
}

/* ------------------------------------------------------------------ *
 * Le panneau
 * ------------------------------------------------------------------ */

const FOCUSABLE = 'button:not([disabled]), input:not([disabled]), select:not([disabled]), [href], [tabindex]:not([tabindex="-1"])'

export function ReclamationsAtDelivery({ supplierName, lines, blDocuments, onClose }) {
  const titleId = useId()
  const livreTitleId = useId()
  const factureTitleId = useId()

  // Le fournisseur lu sur le BL peut ne correspondre à aucune réclamation
  // (nom écrit autrement) : la chargée peut alors choisir le bon.
  const [chosen, setChosen] = useState(null)
  const effectiveSupplier = chosen ?? supplierName

  const { suggestions, unitesPrises, allClaims, loaded, loading, error, reload, today, currentRefs } = useDeliveryClaims({
    supplierName: effectiveSupplier,
    lines,
    blDocuments,
  })

  // Choix explicites de la chargée (id de réclamation -> coché ou non). Ce qui
  // n'y figure pas retombe sur la pré-coche de la suggestion : on ne perd donc
  // rien quand la liste est relue.
  const [overrides, setOverrides] = useState({})
  const [doneIds, setDoneIds] = useState({}) // enregistrées pendant cette ouverture
  const [confirming, setConfirming] = useState(false)
  const [confirmClose, setConfirmClose] = useState(false)
  const [busy, setBusy] = useState(false)
  const [report, setReport] = useState(null)
  const busyRef = useRef(false) // anti double-clic : bloque avant même que l'état ait réagi
  const savedRef = useRef(false)
  const panelRef = useRef(null)

  // Le focus entre dans le panneau à l'ouverture (clavier, lecteur d'écran) et
  // revient où il était à la fermeture.
  useEffect(() => {
    const before = document.activeElement
    panelRef.current?.focus()
    return () => {
      // Si l'élément d'origine a disparu entre-temps, le bouton du bandeau.
      const cible = before instanceof HTMLElement && before.isConnected ? before : document.querySelector('[data-claims-open]')
      if (cible instanceof HTMLElement) cible.focus()
    }
  }, [])

  // Le panneau est modal : le focus ne doit jamais en sortir. Quand un bouton
  // disparaît (« Revenir », « Retour », fin d'un enregistrement…), le navigateur
  // renvoie le focus au <body>, hors de onKeyDown : Échap et le piège à focus
  // ne marcheraient plus. On le ramène donc au panneau après chaque rendu.
  useEffect(() => {
    const panel = panelRef.current
    if (panel && !panel.contains(document.activeElement)) panel.focus()
  })

  // Quand une confirmation s'affiche (en bas du panneau), le focus va sur son
  // bouton « Retour » / « Revenir » : au clavier, on n'a pas à retraverser toute
  // la liste de cases, et le choix par défaut n'est pas le geste définitif.
  useEffect(() => {
    if (!confirming && !confirmClose) return
    const retour = panelRef.current?.querySelector('[data-focus-me="true"]')
    if (retour instanceof HTMLElement) retour.focus()
  }, [confirming, confirmClose])

  const linesByIdx = useMemo(() => new Map((lines || []).map((l) => [l.idx, l])), [lines])

  const visible = useMemo(() => suggestions.filter((s) => !doneIds[s.claim.id]), [suggestions, doneIds])
  const livres = useMemo(() => visible.filter(isLivre), [visible])
  const factures = visible.filter((s) => !isLivre(s))

  // Un « livré non facturé » sans ligne rapprochée n'a pas de case (rien à
  // valider), ni un rapprochement PARTIEL (1 sur 2 par exemple) : l'événement
  // « regle » ferme la réclamation en entier (la vue SQL ne regarde pas la
  // quantité) et l'unité qui manque ne serait plus suivie nulle part. Un
  // « facturé non livré » a toujours une case (« Reçu en totalité »).
  const canCheck = (s) => !isLivre(s) || (s.matches.length > 0 && !s.partial)

  // Sans n° de facture lu, on ne peut ni écarter la facture d'origine, ni savoir
  // quelles unités ont déjà servi à une autre réclamation entre deux ouvertures
  // du panneau : rien n'est pré-coché, la chargée coche elle-même.
  const sansRef = loaded && currentRefs.length === 0

  // Lignes dont le produit Médiciel n'est encore qu'une proposition : leur code
  // ne sert pas au rapprochement (seuls le CIP et le libellé du BL servent).
  const nonConfirmees = useMemo(
    () => (lines || []).filter((l) => l && ['auto', 'seen', 'warning'].includes(l.status)).length,
    [lines],
  )

  // Cases des « livrés non facturés » : la pré-coche de la suggestion, sauf
  // choix explicite de la chargée. Une ligne de facture ne porte ses unités
  // qu'une fois : deux réclamations du même produit ne peuvent pas être
  // pré-cochées contre les mêmes unités (la plus ancienne passe d'abord, dans
  // l'ordre de `livres`). `partages` : celles dont les unités sont déjà prises,
  // pour le dire à l'écran.
  const { livreChecked, partages } = useMemo(() => {
    const reste = new Map() // ligne -> unités pas encore attribuées
    const checked = new Map()
    const partages = new Set()
    for (const s of livres) {
      if (s.matches.length === 0) continue
      for (const m of s.matches) {
        if (!reste.has(m.lineIdx)) reste.set(m.lineIdx, Math.max(0, (Number(m.qty) || 0) - (unitesPrises[m.lineIdx] || 0)))
      }
      const besoin = Number(s.claim.quantite) || 0
      const dispo = s.matches.reduce((t, m) => t + reste.get(m.lineIdx), 0)
      const dejaPris = s.matches.some((m) => reste.get(m.lineIdx) < (Number(m.qty) || 0))
      const manquant = dejaPris && dispo < besoin
      if (manquant) partages.add(s.claim.id)
      const o = overrides[s.claim.id]
      const coche = o !== undefined ? o : preselectSuggestion(s) && !manquant && !sansRef
      checked.set(s.claim.id, coche)
      if (coche) {
        let aPrendre = besoin
        for (const m of s.matches) {
          const prend = Math.min(aPrendre, reste.get(m.lineIdx))
          reste.set(m.lineIdx, reste.get(m.lineIdx) - prend)
          aPrendre -= prend
        }
      }
    }
    return { livreChecked: checked, partages }
  }, [livres, overrides, unitesPrises, sansRef])

  const isChecked = (s) => (isLivre(s) ? livreChecked.get(s.claim.id) === true : overrides[s.claim.id] === true) // « Reçu » : jamais pré-cochée
  const selected = visible.filter((s) => canCheck(s) && isChecked(s))
  const hasUserChecks = selected.some((s) => overrides[s.claim.id] === true)

  const originalCount = useMemo(() => activeClaimsForSupplier(allClaims, supplierName).length, [allClaims, supplierName])
  const others = useMemo(() => otherSuppliersWithActiveClaims(allClaims, supplierName), [allClaims, supplierName])
  const showSupplierPicker = loaded && others.length > 0 && (chosen !== null || originalCount === 0)

  const setChecked = (s, value) => setOverrides((o) => ({ ...o, [s.claim.id]: value }))

  const requestClose = () => {
    if (busyRef.current) return
    // Une case cochée par la chargée serait perdue : on demande d'abord.
    if (hasUserChecks && !confirmClose) {
      setConfirmClose(true)
      setConfirming(false)
      return
    }
    onClose(savedRef.current)
  }

  const onKeyDown = (e) => {
    // Les touches du panneau ne doivent pas atteindre les raccourcis du plan
    // de travail (↑↓/Entrée sur la ligne sélectionnée, ⌘K), qui détourneraient
    // le défilement et l'appui sur les boutons.
    e.stopPropagation()
    if (e.key === 'Escape') {
      e.preventDefault()
      requestClose()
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

  // L'écriture : une réclamation à la fois, l'échec de l'une n'arrête pas les
  // autres, et un échec ne décoche rien (on peut réessayer).
  const save = async () => {
    if (busyRef.current) return
    busyRef.current = true
    setBusy(true)
    const saisiPar = loadSaisiPar()
    const enregistrees = []
    const echecs = []
    try {
      for (const s of selected) {
        const mode = isLivre(s) ? 'facture' : 'recu'
        const blReference =
          mode === 'facture' ? uniq(s.matches.map((m) => m.blReference)).join(' + ') : currentRefs.join(' + ')
        try {
          const { reclamationId, payload } = buildRegleEvent(s, { blReference, saisiPar, mode })
          await addEvent(reclamationId, payload)
          enregistrees.push(s)
        } catch (err) {
          echecs.push({ item: s, message: err?.message || 'Erreur inconnue.' })
        }
      }
    } finally {
      busyRef.current = false
      setBusy(false)
      setConfirming(false)
      if (enregistrees.length) {
        savedRef.current = true
        setDoneIds((d) => ({ ...d, ...Object.fromEntries(enregistrees.map((s) => [s.claim.id, true])) }))
      }
      setReport({ ok: enregistrees.map((s) => s.claim), failed: echecs })
      // Même après un échec : une écriture a pu aboutir sans que la réponse
      // nous revienne, la liste relue dit la vérité.
      reload()
      panelRef.current?.scrollTo?.({ top: 0 })
    }
  }

  const refsText = currentRefs.join(' + ')
  const nothing = loaded && livres.length === 0 && factures.length === 0

  return (
    <div style={{ position: 'fixed', inset: 0, zIndex: 50, display: 'flex', justifyContent: 'flex-end' }}>
      <div
        aria-hidden="true"
        onClick={requestClose}
        style={{ position: 'absolute', inset: 0, background: 'color-mix(in srgb, var(--color-bg) 62%, transparent)' }}
      />
      <aside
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
          width: 'min(560px, 100vw)',
          height: '100dvh',
          overflowY: 'auto',
          background: 'var(--color-bg)',
          color: 'var(--color-text)',
          boxShadow: 'var(--shadow-lg)',
          outline: 'none',
        }}
      >
        <header
          style={{
            position: 'sticky',
            top: 0,
            zIndex: 2,
            flex: 'none', // sans cela, le flex-shrink écrase l'en-tête et le pied
            display: 'flex',
            alignItems: 'flex-start',
            gap: 10,
            padding: '14px clamp(14px, 4vw, 22px) 12px',
            background: 'var(--color-bg)',
            boxShadow: '0 1px 0 var(--color-divider)',
          }}
        >
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={kicker}>Suivi des réclamations</div>
            <h2
              id={titleId}
              style={{ margin: '2px 0 0', fontFamily: 'var(--font-heading)', fontSize: 19, fontWeight: 500, overflowWrap: 'anywhere' }}
            >
              Réclamations ouvertes — {effectiveSupplier}
            </h2>
            <div style={{ fontSize: 12.5, color: 'var(--color-neutral-400)', marginTop: 4, overflowWrap: 'anywhere' }}>
              Facture en cours :{' '}
              <span className="num" style={{ color: 'var(--color-neutral-200)' }}>
                {refsText || 'numéro non lu'}
              </span>
            </div>
          </div>
          <button
            type="button"
            onClick={requestClose}
            aria-label="Fermer le panneau des réclamations"
            style={{
              flex: 'none',
              width: 44,
              height: 44,
              border: '1px solid var(--color-divider)',
              borderRadius: 'var(--radius-sm)',
              background: 'transparent',
              color: 'var(--color-neutral-300)',
              fontFamily: 'inherit',
              fontSize: 20,
              lineHeight: 1,
              cursor: 'pointer',
            }}
          >
            ×
          </button>
        </header>

        <div style={{ flex: '1 0 auto' }}>
          {report && (
            <div
              role={report.failed.length ? 'alert' : 'status'}
              style={{ margin: '14px clamp(14px, 4vw, 22px) 0', display: 'grid', gap: 8 }}
            >
              {report.ok.length > 0 && (
                <div style={okBox}>
                  <div style={{ fontWeight: 600 }}>
                    ✓ {report.ok.length} réclamation{plural(report.ok.length, '', 's')} enregistrée{plural(report.ok.length, '', 's')}{' '}
                    comme réglée{plural(report.ok.length, '', 's')}.
                  </div>
                  {report.ok.map((c) => (
                    <div key={c.id} style={{ marginTop: 2, overflowWrap: 'anywhere' }}>
                      {fmtQte(c.quantite)} × {c.designation}
                    </div>
                  ))}
                </div>
              )}
              {report.failed.length > 0 && (
                <div style={errorBox}>
                  <div style={{ fontWeight: 600 }}>
                    ✗ {report.failed.length} réclamation{plural(report.failed.length, '', 's')} non enregistrée
                    {plural(report.failed.length, '', 's')}. Les cases restent cochées : vous pouvez réessayer.
                  </div>
                  {report.failed.map((f) => (
                    <div key={f.item.claim.id} style={{ marginTop: 4, overflowWrap: 'anywhere' }}>
                      {fmtQte(f.item.claim.quantite)} × {f.item.claim.designation} — {f.message}
                    </div>
                  ))}
                </div>
              )}
              <div>
                <button
                  type="button"
                  onClick={() => setReport(null)}
                  style={{ border: 0, background: 'transparent', color: 'var(--color-neutral-400)', fontSize: 12.5, textDecoration: 'underline', cursor: 'pointer', padding: 4 }}
                >
                  Masquer ce message
                </button>
              </div>
            </div>
          )}

          {!loaded && loading && (
            <div role="status" style={{ ...boxBase, margin: '14px clamp(14px, 4vw, 22px)' }}>
              Chargement des réclamations…
            </div>
          )}

          {error && (
            <div
              role="alert"
              style={{ ...(loaded ? warnBox : errorBox), margin: '14px clamp(14px, 4vw, 22px) 0', display: 'flex', gap: 12, alignItems: 'center', flexWrap: 'wrap' }}
            >
              <div style={{ flex: '1 1 220px' }}>{loaded ? `La liste n’a pas pu être relue. ${error}` : error}</div>
              <Btn onClick={reload}>Réessayer</Btn>
            </div>
          )}

          {showSupplierPicker && (
            <div style={{ ...boxBase, margin: '14px clamp(14px, 4vw, 22px) 0' }}>
              <label style={{ display: 'block' }}>
                <div style={{ lineHeight: 1.5, marginBottom: 8, color: 'var(--color-neutral-300)' }}>
                  {chosen === null && originalCount === 0
                    ? `Aucune réclamation ouverte au nom de « ${supplierName} ». D’autres fournisseurs en ont : si ce BL est bien l’un d’eux, choisissez-le.`
                    : 'Fournisseur dont vous voulez voir les réclamations :'}
                </div>
                <select
                  value={chosen ?? ''}
                  onChange={(e) => {
                    setChosen(e.target.value || null)
                    setOverrides({})
                    setConfirming(false)
                    setConfirmClose(false)
                  }}
                  disabled={busy}
                  style={inputStyle}
                >
                  <option value="">{supplierName}</option>
                  {others.map((o) => (
                    <option key={o.supplier} value={o.supplier}>
                      {o.supplier} ({o.count} ouverte{plural(o.count, '', 's')})
                    </option>
                  ))}
                </select>
              </label>
            </div>
          )}

          {sansRef && (
            <div role="note" style={{ ...warnBox, margin: '14px clamp(14px, 4vw, 22px) 0', lineHeight: 1.5 }}>
              Numéro de facture non lu : l’appli ne peut pas vérifier qu’une même unité n’est pas attribuée à deux réclamations.
              Rien n’est pré-coché, vérifiez avant de cocher.
            </div>
          )}

          {nothing && !error && (
            <div style={{ ...boxBase, margin: '14px clamp(14px, 4vw, 22px) 0' }}>
              {Object.keys(doneIds).length > 0
                ? 'Plus aucune réclamation ouverte pour ce fournisseur.'
                : 'Aucune réclamation ouverte pour ce fournisseur.'}
            </div>
          )}

          {livres.length > 0 && (
            <section aria-labelledby={livreTitleId}>
              <SectionTitle
                id={livreTitleId}
                title="Livrés non facturés : figurent-ils sur cette facture ?"
                hint={
                  nonConfirmees > 0
                    ? `Le fournisseur devait les facturer sur la facture suivante. L’appli propose, c’est vous qui validez. ${nonConfirmees} ligne${plural(nonConfirmees, '', 's')} du BL ${plural(nonConfirmees, 'n’est', 'ne sont')} pas encore validée${plural(nonConfirmees, '', 's')} : seuls le CIP et le libellé imprimés sur le BL servent au rapprochement.`
                    : 'Le fournisseur devait les facturer sur la facture suivante. L’appli propose, c’est vous qui validez.'
                }
              />
              <ul style={{ margin: 0, padding: 0, boxShadow: 'inset 0 1px 0 var(--color-divider)' }}>
                {livres.map((s) => (
                  <ClaimItem
                    key={s.claim.id}
                    item={s}
                    kind="livre"
                    today={today}
                    claimsForNotes={allClaims}
                    linesByIdx={linesByIdx}
                    currentRefs={currentRefs}
                    checked={isChecked(s)}
                    canCheck={canCheck(s)}
                    partage={partages.has(s.claim.id)}
                    disabled={busy || confirming || loading}
                    onToggle={(v) => setChecked(s, v)}
                  />
                ))}
              </ul>
            </section>
          )}

          {factures.length > 0 && (
            <section aria-labelledby={factureTitleId}>
              <SectionTitle
                id={factureTitleId}
                title="Facturés non livrés : est-ce arrivé dans ce colis ?"
                hint="Le fournisseur devait les livrer avec la livraison suivante. Ne cochez que ce que vous avez vraiment reçu."
              />
              <ul style={{ margin: 0, padding: 0, boxShadow: 'inset 0 1px 0 var(--color-divider)' }}>
                {factures.map((s) => (
                  <ClaimItem
                    key={s.claim.id}
                    item={s}
                    kind="facture"
                    today={today}
                    claimsForNotes={allClaims}
                    linesByIdx={linesByIdx}
                    currentRefs={currentRefs}
                    checked={isChecked(s)}
                    canCheck
                    disabled={busy || confirming || loading}
                    onToggle={(v) => setChecked(s, v)}
                  />
                ))}
              </ul>
            </section>
          )}

          <p style={{ margin: '20px clamp(14px, 4vw, 22px) 20px', fontSize: 12.5, color: 'var(--color-neutral-400)', lineHeight: 1.55 }}>
            Ce qui n’est pas réglé reste ouvert. Vous le retrouverez dans Réclamations, à l’accueil, après l’export.
          </p>
        </div>

        <footer
          style={{
            position: 'sticky',
            bottom: 0,
            zIndex: 2,
            flex: 'none',
            maxHeight: '60dvh',
            overflowY: 'auto',
            padding: '12px clamp(14px, 4vw, 22px) calc(12px + env(safe-area-inset-bottom, 0px))',
            background: 'var(--color-bg)',
            boxShadow: '0 -1px 0 var(--color-divider-strong)',
          }}
        >
          {confirmClose ? (
            <div role="alertdialog" aria-label="Fermer sans enregistrer ?">
              <div style={{ fontSize: 13.5, lineHeight: 1.5, color: 'var(--color-neutral-200)' }}>
                Fermer sans enregistrer ? Vos cases cochées seront perdues.
              </div>
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 10 }}>
                <Btn variant="warn" onClick={() => onClose(savedRef.current)}>
                  Fermer sans enregistrer
                </Btn>
                <Btn focusMe onClick={() => setConfirmClose(false)}>
                  Revenir
                </Btn>
              </div>
            </div>
          ) : confirming ? (
            <div role="alertdialog" aria-label="Confirmer l’enregistrement">
              <div style={{ fontSize: 13.5, lineHeight: 1.5, color: 'var(--color-neutral-200)' }}>
                Vous allez marquer {selected.length} réclamation{plural(selected.length, '', 's')} comme réglée
                {plural(selected.length, '', 's')} :
              </div>
              <ul style={{ margin: '6px 0 0', paddingLeft: 18, fontSize: 12.5, color: 'var(--color-neutral-300)', lineHeight: 1.5 }}>
                {selected.map((s) => (
                  <li key={s.claim.id} style={{ overflowWrap: 'anywhere' }}>
                    {fmtQte(s.claim.quantite)} × {s.claim.designation} —{' '}
                    {isLivre(s) ? 'retrouvé sur cette facture' : 'reçu dans ce colis'}
                    {s.refacture && (
                      <span style={{ color: 'var(--color-warn)' }}>
                        {' '}
                        ⚠ figure aussi sur cette facture : vérifiez la double facturation
                      </span>
                    )}
                  </li>
                ))}
              </ul>
              <div style={{ fontSize: 12.5, color: 'var(--color-warn)', marginTop: 8, lineHeight: 1.5 }}>
                Définitif : une réclamation réglée ne peut pas être rouverte.
              </div>
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 10 }}>
                <Btn variant="primary" disabled={busy} onClick={save}>
                  {busy ? 'Enregistrement…' : `Oui, enregistrer (${selected.length})`}
                </Btn>
                <Btn focusMe disabled={busy} onClick={() => setConfirming(false)}>
                  Retour
                </Btn>
              </div>
            </div>
          ) : (
            <>
              <Btn
                variant="primary"
                block
                disabled={selected.length === 0 || busy || loading}
                onClick={() => {
                  setReport(null)
                  setConfirming(true)
                }}
              >
                Enregistrer ({selected.length})
              </Btn>
              <div style={{ fontSize: 12, color: 'var(--color-neutral-400)', marginTop: 6, lineHeight: 1.45 }}>
                Définitif : une réclamation enregistrée comme réglée ne peut plus être rouverte. Une confirmation vous sera demandée.
              </div>
            </>
          )}
        </footer>
      </aside>
    </div>
  )
}

/* ------------------------------------------------------------------ *
 * Le bandeau d'appel
 * ------------------------------------------------------------------ */

function BannerShell({ tone, children, onOpen, actionLabel }) {
  const accent = tone === 'warn' ? 'var(--color-warn)' : 'var(--color-accent)'
  return (
    <div
      style={{
        display: 'flex',
        alignItems: 'center',
        flexWrap: 'wrap',
        gap: '8px 12px',
        padding: '10px 14px',
        borderRadius: 'var(--radius-md)',
        background: 'color-mix(in srgb, var(--color-accent) 8%, var(--color-surface))',
        boxShadow: `inset 0 0 0 1px color-mix(in srgb, ${accent} 40%, transparent)`,
        marginBottom: 12,
      }}
    >
      <div style={{ flex: '1 1 260px', minWidth: 0, fontSize: 12.5, lineHeight: 1.5, color: 'var(--color-neutral-300)' }}>{children}</div>
      <button
        type="button"
        onClick={onOpen}
        data-claims-open="true"
        style={{
          padding: '5px 12px',
          borderRadius: 'var(--radius-md)',
          border: `1px solid ${accent}`,
          background: 'transparent',
          color: accent,
          fontFamily: 'inherit',
          fontSize: 12,
          cursor: 'pointer',
          whiteSpace: 'nowrap',
        }}
      >
        {actionLabel}
      </button>
    </div>
  )
}

// Deux noms de fournisseur « proches » : l'un contient l'autre (« PHARMACIE DE
// CHAMPEAUX » lu sur le BL, « Champeaux » saisi dans la réclamation). Sert
// seulement à proposer le choix du bon fournisseur : rien n'est écrit.
function nomsProches(a, b) {
  return a.length >= 4 && b.length >= 4 && (a.includes(b) || b.includes(a))
}

/**
 * Le bandeau d'appel au-dessus de la table. Silencieux (null) tant qu'il n'y a
 * rien à dire : chargement en cours, Supabase absent/injoignable/en erreur, ou
 * aucune réclamation active pour ce fournisseur.
 *
 * Deux exceptions assumées au « rien » : quand le BL n'a aucun fournisseur
 * lisible (« Fournisseur non renseigné »), ou quand le nom lu ressemble à celui
 * d'un autre fournisseur qui a des réclamations ouvertes (nom écrit autrement),
 * aucune réclamation ne PEUT correspondre telle quelle : le bandeau le dit,
 * sinon le choix du bon fournisseur (dans le panneau) serait inatteignable.
 * Sur un fournisseur sans rapport, il reste muet.
 *
 * `refreshKey` : change quand le panneau a enregistré quelque chose, le bandeau
 * relit alors ses chiffres SANS être remonté (il garde son bouton, donc le
 * focus clavier). Pendant la relecture, les anciens chiffres restent affichés.
 */
export function ReclamationsBanner({ supplierName, lines, blDocuments, onOpen, refreshKey = 0 }) {
  const { claims, suggestions, allClaims, loaded, error, reload } = useDeliveryClaims({ supplierName, lines, blDocuments })
  const premiereCle = useRef(refreshKey)
  useEffect(() => {
    if (refreshKey !== premiereCle.current) {
      premiereCle.current = refreshKey
      reload()
    }
  }, [refreshKey, reload])
  if (error || !loaded) return null

  if (claims.length === 0) {
    const cle = supplierKey(supplierName)
    const inconnu = !cle || cle === supplierKey(FOURNISSEUR_INCONNU)
    const others = otherSuppliersWithActiveClaims(allClaims, supplierName)
    if (!others.length) return null
    if (inconnu) {
      return (
        <BannerShell onOpen={onOpen} actionLabel="Choisir le fournisseur">
          Le fournisseur de ce BL n’est pas lu. Des réclamations sont ouvertes chez {others.length}{' '}
          {plural(others.length, 'autre fournisseur', 'autres fournisseurs')}.
        </BannerShell>
      )
    }
    const proches = others.filter((o) => nomsProches(cle, supplierKey(o.supplier)))
    if (!proches.length) return null
    return (
      <BannerShell onOpen={onOpen} actionLabel="Choisir le fournisseur">
        Aucune réclamation ouverte au nom de « {supplierName} », mais {plural(proches.length, 'un fournisseur au nom proche en a', 'des fournisseurs au nom proche en ont')} :{' '}
        {proches.map((o) => o.supplier).join(', ')}. C’est peut-être le même.
      </BannerShell>
    )
  }

  const nbLivre = claims.filter((c) => c.type === 'livre_non_facture').length
  const nbFacture = claims.length - nbLivre
  const parts = []
  if (nbLivre) parts.push(`${nbLivre} livré${plural(nbLivre, '', 's')} non facturé${plural(nbLivre, '', 's')}`)
  if (nbFacture) parts.push(`${nbFacture} facturé${plural(nbFacture, '', 's')} non livré${plural(nbFacture, '', 's')}`)
  // Seulement les rapprochements complets : un partiel n'a pas de case et un
  // rapprochement n'est qu'une proposition, d'où « semble(nt) ».
  const retrouvees = suggestions.filter((s) => isLivre(s) && s.matches.length > 0 && !s.partial).length
  const doubles = suggestions.filter((s) => s.refacture).length

  return (
    <BannerShell tone={doubles ? 'warn' : 'accent'} onOpen={onOpen} actionLabel="Vérifier avec cette facture">
      <strong style={{ color: 'var(--color-text)', fontWeight: 600 }}>
        {claims.length} réclamation{plural(claims.length, '', 's')} ouverte{plural(claims.length, '', 's')}
      </strong>{' '}
      chez {supplierName} ({parts.join(', ')}). Le fournisseur a-t-il tenu ses promesses ?
      {retrouvees > 0 && (
        <div style={{ color: 'var(--color-accent-200)' }}>
          {retrouvees} produit{plural(retrouvees, '', 's')} réclamé{plural(retrouvees, '', 's')} {plural(retrouvees, 'semble', 'semblent')} figurer sur cette facture.
        </div>
      )}
      {doubles > 0 && (
        <div style={{ color: 'var(--color-warn)' }}>
          ⚠ {doubles} produit{plural(doubles, '', 's')} déjà facturé{plural(doubles, '', 's')} {doubles > 1 ? 'réapparaissent' : 'réapparaît'} sur cette facture : risque de double facturation.
        </div>
      )}
    </BannerShell>
  )
}
