import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { fmtEurUnit, fmtF } from '../blConstants.js'
import {
  DELAI_DECISION_JOURS,
  LIMITES,
  activeClaimsForSupplier,
  buildDeduitEvent,
  buildRegleEvent,
  confusionNote,
  daysSince,
  decisionBlockedReason,
  deductionAmount,
  deductionListRows,
  deductionTotals,
  excludeHandledClaims,
  formatDateFr,
  otherSuppliersWithActiveClaims,
  parseNombreSaisi,
  preselectSuggestion,
  supplierKey,
} from '../utils/reclamations.js'
import { addEvent, fetchReclamations } from '../utils/reclamationsApi.js'
import { cleRef, useDeliveryClaims } from '../useDeliveryClaims.js'
import { StockEntryPanel } from './ReclamationsStock'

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
 * Étape 3 : passé 60 jours, deux décisions DÉFINITIVES sont proposées ici :
 *  - « facturé non livré » : le propriétaire DÉDUIT LUI-MÊME le montant au
 *    règlement de CETTE facture ; l'appli affiche le montant, la liste Excel
 *    pour la comptable, et note la décision (événement « deduit ») ;
 *  - « livré non facturé » : mise en stock (fenêtre StockEntryPanel, qui écrit
 *    elle-même ses événements « mis_en_stock » après confirmation).
 * Une ligne ne peut pas être à la fois « Reçu » et « Je déduis ».
 *
 * RÈGLES D'OR de ce fichier :
 *  - on ne quitte JAMAIS la session de BL (changer d'écran dans App.jsx la
 *    démonterait et ferait perdre le travail) : tout est bandeau + panneau ;
 *  - aucune écriture sans clic sur « Enregistrer » PUIS confirmation ; aucune
 *    écriture à l'export ; un événement « regle » s'AJOUTE (jamais de
 *    modification, voir reclamationsApi.js) et il est définitif ;
 *  - la liste est RELUE juste avant d'écrire (comme les autres écrans) : une
 *    réclamation qu'un collègue a traitée entre-temps n'est jamais écrite une
 *    seconde fois (un 2e « deduit » écraserait le 1er dans la vue) ;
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
 * Déduction (étape 3) : montants, prix saisis, fichier Excel
 * ------------------------------------------------------------------ */

// Un montant en euros pour l'écran : virgule, de 2 à 6 décimales sans zéros de
// fin (« 4,29 », « 6,435 »). Mêmes chiffres que la note de l'événement
// « deduit » (buildDeduitEvent) : ce que le propriétaire lit est ce qui est noté.
const fmtMontant = (n) => n.toLocaleString('fr-FR', { minimumFractionDigits: 2, maximumFractionDigits: 6 })

const MSG_BASE_PAS_A_JOUR = 'La base n’est pas encore à jour pour les déductions. Rien n’est enregistré.'

/**
 * La base refuse-t-elle l'événement « deduit » parce que la migration de
 * l'étape 3 (supabase-reclamations-etape3.sql) n'a pas encore été lancée ?
 * Deux signes : la colonne montant_eur n'existe pas (PGRST204 / 42703), ou la
 * liste d'événements autorisés ne contient pas encore « deduit » (23514 sur
 * reclamation_events_event_valide). Toute autre erreur (réseau, montant refusé…)
 * garde son message habituel.
 */
function baseSansDeduction(err) {
  const cause = err?.cause
  const code = String(cause?.code ?? '')
  const texte = `${cause?.message ?? ''} ${cause?.details ?? ''} ${cause?.hint ?? ''}`.toLowerCase()
  if (code === 'PGRST204' || code === '42703') return texte.includes('montant_eur')
  if (code === '23514') return texte.includes('event_valide')
  return false
}

/**
 * Ce que l'écran sait du montant à déduire pour une réclamation « facturé non
 * livré » : le prix de la facture s'il est connu (et > 0), sinon celui que la
 * personne a tapé. Rien n'est deviné : sans prix valable, pas de montant.
 * `item` est ce que reçoivent deductionTotals, le fichier Excel et
 * buildDeduitEvent (un prix connu à 0 compte pour « inconnu » : un événement
 * « deduit » à 0 € serait une décision définitive sans objet).
 */
function infoDeduction(s, texte) {
  const claim = s.claim
  const connu = parseNombreSaisi(claim.prix_eur)
  const prixConnu = connu !== null && connu > 0
  const vide = String(texte ?? '').trim() === ''
  const saisi = parseNombreSaisi(texte)
  let erreurPrix = ''
  if (!prixConnu && !vide) {
    if (saisi === null) erreurPrix = 'Prix illisible : écrivez par exemple 2,145.'
    else if (saisi <= 0) erreurPrix = 'Le prix doit être supérieur à zéro.'
  }
  const unitPriceEur = !prixConnu && saisi !== null && saisi > 0 ? saisi : undefined
  const item = { claim: prixConnu ? claim : { ...claim, prix_eur: null }, unitPriceEur }
  const d = deductionAmount(item.claim, unitPriceEur)
  if (!erreurPrix && d.montantEur !== null && d.montantEur > LIMITES.montant_eur) {
    erreurPrix = 'Montant trop grand : vérifiez le prix.'
  }
  const utilisable = d.montantEur !== null && d.montantEur > 0 && d.montantEur <= LIMITES.montant_eur
  return { prixConnu, erreurPrix, item, prixEur: d.unitPriceEur, montantEur: utilisable ? d.montantEur : null, source: d.source, utilisable }
}

// Texte sûr pour un nom de fichier (fournisseur, n° de facture).
const nomFichier = (texte) =>
  String(texte ?? '')
    .replace(/[\\/:*?"<>|]+/g, '-')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')

const nomListeDeductions = (fournisseur, facture) =>
  `DEDUCTIONS-${nomFichier(fournisseur) || 'FOURNISSEUR'}-${nomFichier(facture) || 'SANS-REF'}.xlsx`

// « ≈ 3 150 F au taux de 686 » ('' si le taux est inconnu).
function equivalentFcfa(totaux, taux) {
  if (totaux.montantFcfa === null) return ''
  const t = parseNombreSaisi(taux)
  return `≈ ${fmtF(totaux.montantFcfa)} F au taux de ${t.toLocaleString('fr-FR', { maximumFractionDigits: 3 })}`
}

/* ------------------------------------------------------------------ *
 * Briques d'interface
 * ------------------------------------------------------------------ */

function Btn({ children, onClick, disabled, variant = 'secondary', block, focusMe, attrs }) {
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
      {...attrs}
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

function CheckRow({ checked, onChange, disabled, label, ariaLabel, describedBy }) {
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
        aria-describedby={describedBy}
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
function ClaimItem({ item, kind, today, claimsForNotes, linesByIdx, currentRefs, checked, canCheck, partage, exclusion, disabled, onToggle }) {
  const exclusionId = useId()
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
            // Déjà cochée « Je déduis » plus bas : une ligne ne peut pas être à la fois reçue et déduite.
            disabled={disabled || Boolean(exclusion)}
            onChange={onToggle}
            label={toutLeLot ? 'Reçu en totalité' : 'Reçu'}
            ariaLabel={`${toutLeLot ? 'Reçu en totalité' : 'Reçu'} : ${nomCase}`}
            describedBy={exclusion ? exclusionId : undefined}
          />
          {exclusion && (
            <div id={exclusionId} style={{ fontSize: 12.5, color: 'var(--color-warn)', marginTop: 6, lineHeight: 1.5 }}>
              {exclusion}
            </div>
          )}
          {toutLeLot && !exclusion && (
            <div style={{ fontSize: 12.5, color: 'var(--color-neutral-400)', marginTop: 6, lineHeight: 1.5 }}>
              Une partie seulement est arrivée ? Ne cochez pas : la réclamation reste ouverte.
            </div>
          )}
        </>
      )}
    </li>
  )
}

/**
 * Une réclamation « facturé non livré » de 60 jours et plus : le montant à
 * déduire (prix de la facture, ou prix tapé s'il est inconnu) et la case
 * « Je déduis ». Jamais pré-cochée.
 */
function DeductItem({ row, texte, onTexte, today, claimsForNotes, sansRef, baseAbsente, checked, disabled, onToggle }) {
  const prixId = useId()
  const aideId = useId()
  const { s, info, recuCochee } = row
  const { claim, refacture, qtyFound } = s
  const confusion = confusionNote(claim, claimsForNotes)
  const nomCase = `${fmtQte(claim.quantite)} × ${claim.designation}`
  // Pourquoi la case est fermée (une phrase) : facture non lue, déjà « Reçu »
  // plus haut, ou prix à donner. Sans raison, la case est libre.
  let raison = ''
  if (baseAbsente) raison = 'La base n’est pas encore mise à jour : rien ne peut être déduit pour l’instant.'
  else if (sansRef) raison = 'Numéro de facture non lu : on ne sait pas sur quelle facture vous déduisez.'
  else if (recuCochee) raison = 'Cochée « Reçu » plus haut : une ligne ne peut pas être à la fois reçue et déduite. Décochez-la d’abord.'
  else if (!info.utilisable) raison = info.prixConnu ? 'Montant à vérifier.' : 'Indiquez le prix d’une unité pour pouvoir déduire cette ligne.'

  return (
    <li style={{ listStyle: 'none', padding: '12px clamp(14px, 4vw, 22px)', boxShadow: 'inset 0 -1px 0 var(--color-divider)' }}>
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'baseline', gap: '4px 10px' }}>
        <span className="num" style={{ fontSize: 14.5, fontWeight: 600 }}>
          {fmtQte(claim.quantite)} ×
        </span>
        <span style={{ fontSize: 14.5, fontWeight: 500, minWidth: 0, overflowWrap: 'anywhere' }}>{claim.designation}</span>
      </div>
      <div className="num" style={{ fontSize: 12.5, color: 'var(--color-neutral-400)', marginTop: 4, overflowWrap: 'anywhere' }}>
        Facture N° {claim.bl_reference} · {ageText(claim, today)}
      </div>
      {confusion && <div style={{ fontSize: 12, color: 'var(--color-accent-300)', marginTop: 3 }}>⇄ {confusion}</div>}

      {refacture && (
        <div role="note" style={{ ...warnBox, marginTop: 8, lineHeight: 1.5 }}>
          <div style={{ fontWeight: 600 }}>
            ⚠ Ce produit figure de nouveau sur cette facture
            {Number(qtyFound) > 0 ? ` (${fmtQte(qtyFound)} ${plural(Number(qtyFound), 'unité', 'unités')})` : ''} : vérifiez qu’il n’est ni reçu
            ni refacturé avant de déduire.
          </div>
        </div>
      )}

      {info.prixConnu ? (
        <div className="num" style={{ fontSize: 13.5, marginTop: 8, overflowWrap: 'anywhere' }}>
          Prix de la facture : {fmtEurUnit(info.prixEur)} l’unité →{' '}
          <strong style={{ color: 'var(--color-text)' }}>{fmtMontant(info.montantEur ?? 0)} € HT</strong>
        </div>
      ) : (
        <div style={{ marginTop: 8 }}>
          <label htmlFor={prixId} style={{ display: 'block', fontSize: 12.5, color: 'var(--color-neutral-300)', lineHeight: 1.45 }}>
            Prix d’une unité, HT, en euros (inconnu : à saisir)
          </label>
          <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: '6px 12px', marginTop: 4 }}>
            <input
              id={prixId}
              type="text"
              inputMode="decimal"
              autoComplete="off"
              placeholder="ex. 2,145"
              value={texte}
              disabled={disabled}
              aria-invalid={info.erreurPrix ? true : undefined}
              aria-describedby={info.erreurPrix ? aideId : undefined}
              onChange={(e) => onTexte(e.target.value)}
              style={{ ...inputStyle, width: 150, minHeight: 44, borderColor: info.erreurPrix ? 'var(--color-error)' : 'var(--color-divider)' }}
            />
            {info.montantEur !== null && (
              <span className="num" style={{ fontSize: 13.5 }}>
                → <strong style={{ color: 'var(--color-text)' }}>{fmtMontant(info.montantEur)} € HT</strong>
              </span>
            )}
          </div>
          {info.erreurPrix && (
            <div id={aideId} style={{ fontSize: 12.5, color: 'var(--color-error)', marginTop: 4 }}>
              {info.erreurPrix}
            </div>
          )}
        </div>
      )}

      <CheckRow
        checked={checked}
        disabled={disabled || (Boolean(raison) && !checked)}
        onChange={onToggle}
        label="Je déduis"
        ariaLabel={`Je déduis : ${nomCase}`}
        describedBy={raison ? `${aideId}-raison` : undefined}
      />
      {raison && (
        <div id={`${aideId}-raison`} style={{ fontSize: 12.5, color: 'var(--color-neutral-400)', marginTop: 6, lineHeight: 1.5 }}>
          {raison}
        </div>
      )}
    </li>
  )
}

/* ------------------------------------------------------------------ *
 * Le panneau
 * ------------------------------------------------------------------ */

const FOCUSABLE = 'button:not([disabled]), input:not([disabled]), select:not([disabled]), [href], [tabindex]:not([tabindex="-1"])'

/**
 * `medicielProducts` : le catalogue Médiciel de la session (pour choisir le
 * produit à mettre en stock) ; `taux` : nombre de FCFA pour 1 € (équivalent en
 * francs des montants à déduire), null si inconnu.
 */
export function ReclamationsAtDelivery({ supplierName, lines, blDocuments, medicielProducts, taux = null, onClose }) {
  const titleId = useId()
  const livreTitleId = useId()
  const factureTitleId = useId()
  const deductTitleId = useId()
  const stockTitleId = useId()

  // Le fournisseur lu sur le BL peut ne correspondre à aucune réclamation
  // (nom écrit autrement) : la chargée peut alors choisir le bon.
  const [chosen, setChosen] = useState(null)
  const effectiveSupplier = chosen ?? supplierName

  const {
    suggestions,
    unitesPrises,
    allClaims,
    aDeduire,
    aMettreEnStock: aMettreEnStockLu,
    stockSurFacture,
    aConfirmer,
    etape3,
    loaded,
    loading,
    error,
    reload,
    today,
    currentRefs,
  } = useDeliveryClaims({
    supplierName: effectiveSupplier,
    lines,
    blDocuments,
  })

  // La migration SQL de l'étape 3 n'est pas passée : on peut lire et régler,
  // mais ni déduire ni mettre en stock (rien ne serait enregistré, et un fichier
  // de mise en stock importé dans Médiciel ne serait jamais suivi).
  const etape3Absente = etape3 === false

  // Choix explicites de la chargée (id de réclamation -> coché ou non). Ce qui
  // n'y figure pas retombe sur la pré-coche de la suggestion : on ne perd donc
  // rien quand la liste est relue.
  const [overrides, setOverrides] = useState({})
  // Étape 3 : « Je déduis » (jamais pré-coché) et prix saisis quand le prix de
  // la facture d'origine est inconnu. Par id de réclamation.
  const [deductChecked, setDeductChecked] = useState({})
  const [prixSaisis, setPrixSaisis] = useState({})
  // La fenêtre de mise en stock est un FRÈRE du panneau (voir le rendu).
  const [stockOpen, setStockOpen] = useState(false)
  // Mises en stock enregistrées par cette fenêtre : tant qu'une relecture réussie
  // n'a pas confirmé leur nouvel état, on ne les repropose jamais (si la
  // relecture échoue, les anciennes lignes resteraient affichées, cochées d'office,
  // et leur fichier pourrait être importé une seconde fois dans Médiciel).
  const [stockedIds, setStockedIds] = useState({})
  const [excelBusy, setExcelBusy] = useState(false)
  const [excelError, setExcelError] = useState('')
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
  // SAUF pendant la fenêtre de mise en stock, qui a son propre focus : on ne le
  // lui vole pas. À sa fermeture, le focus revient sur « Mettre en stock… ».
  const stockOuvertAvant = useRef(false)
  useEffect(() => {
    if (stockOpen) {
      stockOuvertAvant.current = true
      return
    }
    const panel = panelRef.current
    if (stockOuvertAvant.current) {
      const retour = panel?.querySelector('[data-stock-open]')
      // Le bouton est grisé pendant la relecture de la liste (juste après une
      // mise en stock) : on garde la demande en attente jusqu'au rendu où il
      // redevient actif ; entre-temps le focus reste sur le panneau (Échap marche).
      if (retour instanceof HTMLButtonElement && !retour.disabled) {
        stockOuvertAvant.current = false
        retour.focus()
        return
      }
      if (!retour) stockOuvertAvant.current = false
    }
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
  const refsText = currentRefs.join(' + ')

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
  const selectedRegle = visible.filter((s) => canCheck(s) && isChecked(s))

  // Étape 3 : les lignes à déduire, avec leur montant. « Reçu » et « Je déduis »
  // s'excluent : une ligne cochée « Reçu » n'est pas déductible (et
  // inversement, voir `exclusion` plus bas). Sans n° de facture lu, on ne sait
  // pas sur quelle facture on déduit : aucune ligne n'est déductible.
  const deductRows = useMemo(
    () =>
      aDeduire
        .filter((s) => !doneIds[s.claim.id])
        .map((s) => {
          const info = infoDeduction(s, prixSaisis[s.claim.id])
          const recuCochee = overrides[s.claim.id] === true
          return { s, info, recuCochee, eligible: info.utilisable && !sansRef && !recuCochee }
        }),
    [aDeduire, doneIds, prixSaisis, overrides, sansRef],
  )
  const selectedDeduit = deductRows.filter((r) => r.eligible && deductChecked[r.s.claim.id] === true)
  const totalSelected = selectedRegle.length + selectedDeduit.length
  const totauxCoches = deductionTotals(
    selectedDeduit.map((r) => r.info.item),
    taux,
  )
  const totauxTous = deductionTotals(
    deductRows.map((r) => r.info.item),
    taux,
  )
  const nbEligibles = deductRows.filter((r) => r.eligible).length
  const toutCoche = nbEligibles > 0 && selectedDeduit.length === nbEligibles

  const hasUserChecks = selectedRegle.some((s) => overrides[s.claim.id] === true) || selectedDeduit.length > 0

  // La mise en stock : unités des réclamations proposées (le détail est dans la fenêtre).
  const aMettreEnStock = useMemo(() => excludeHandledClaims(aMettreEnStockLu, stockedIds), [aMettreEnStockLu, stockedIds])
  const unitesAMettreEnStock = aMettreEnStock.reduce((t, c) => t + (Number(c.quantite) || 0), 0)

  const originalCount = useMemo(() => activeClaimsForSupplier(allClaims, supplierName).length, [allClaims, supplierName])
  const others = useMemo(() => otherSuppliersWithActiveClaims(allClaims, supplierName), [allClaims, supplierName])
  const showSupplierPicker = loaded && others.length > 0 && (chosen !== null || originalCount === 0)

  const setChecked = (s, value) => setOverrides((o) => ({ ...o, [s.claim.id]: value }))
  const setDeductCheck = (id, value) => setDeductChecked((d) => ({ ...d, [id]: value }))
  // Un prix qui n'est plus valable décoche la ligne : jamais de case cochée sur un montant inconnu.
  const setPrix = (s, texte) => {
    setPrixSaisis((p) => ({ ...p, [s.claim.id]: texte }))
    if (!infoDeduction(s, texte).utilisable) setDeductCheck(s.claim.id, false)
  }
  const toggleTout = () => {
    if (etape3Absente) return
    const valeur = !toutCoche
    setDeductChecked((d) => ({
      ...d,
      ...Object.fromEntries(deductRows.filter((r) => r.eligible).map((r) => [r.s.claim.id, valeur])),
    }))
  }

  const requestClose = () => {
    if (busyRef.current || stockOpen) return
    // Une case cochée par la chargée serait perdue : on demande d'abord. Une fois
    // la question posée, un clic sur le fond ou sur la croix ne vaut PAS « Fermer
    // sans enregistrer » : seul ce bouton-là ferme (sinon un double clic jetterait
    // les cases cochées sans réponse).
    if (hasUserChecks) {
      if (!confirmClose) {
        setConfirmClose(true)
        setConfirming(false)
      }
      return
    }
    onClose(savedRef.current)
  }

  const onKeyDown = (e) => {
    // Fenêtre de mise en stock ouverte : c'est elle qui gère les touches.
    if (stockOpen) return
    // Les touches du panneau ne doivent pas atteindre les raccourcis du plan
    // de travail (↑↓/Entrée sur la ligne sélectionnée, ⌘K), qui détourneraient
    // le défilement et l'appui sur les boutons.
    e.stopPropagation()
    if (e.key === 'Escape') {
      e.preventDefault()
      // Un second Échap répond « Revenir » à « Fermer sans enregistrer ? » (le
      // choix sûr, comme dans la fenêtre de mise en stock) : deux Échap de
      // suite ne doivent jamais jeter des cases cochées et des prix saisis.
      if (confirmClose) setConfirmClose(false)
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

  // La liste des déductions pour la comptable (Excel, AVEC les prix : fichier
  // interne, à ne pas envoyer au fournisseur). AUCUNE écriture en base. Les
  // lignes cochées si l'on en a coché, sinon toutes les lignes DÉDUCTIBLES du
  // bloc (jamais une ligne cochée « Reçu » ni sans facture lue : voir
  // deductionListRows) ; `items` : ce qui vient d'être enregistré (rapport).
  // `proposition` : liste préparée avant l'enregistrement, le fichier le dit.
  const downloadList = async (items, { proposition = false } = {}) => {
    if (excelBusy) return
    setExcelBusy(true)
    setExcelError('')
    try {
      // csvGenerator embarque xlsx : chargé à la demande, comme ailleurs dans l'appli.
      const { downloadBlob, generateDeductionXlsxBlob } = await import('../utils/csvGenerator.js')
      const blob = generateDeductionXlsxBlob(items, { supplier: effectiveSupplier, blReference: refsText, taux, proposition })
      downloadBlob(blob, nomListeDeductions(effectiveSupplier, refsText))
    } catch (err) {
      setExcelError(`Le fichier Excel n’a pas pu être préparé (${err?.message || 'erreur inconnue'}).`)
    } finally {
      setExcelBusy(false)
    }
  }
  const listeDeductions = deductionListRows(deductRows, (r) => deductChecked[r.s.claim.id] === true)
  const itemsDeLaListe = listeDeductions.rows.map((r) => r.info.item)

  // La fenêtre de mise en stock se ferme : si elle a écrit quelque chose, on relit
  // la liste. `ids` : les réclamations qu'elle a enregistrées ; on les garde de
  // côté pour ne jamais les reproposer, même si la relecture échoue.
  const onStockClose = (saved, ids = []) => {
    setStockOpen(false)
    if (ids.length > 0) setStockedIds((d) => ({ ...d, ...Object.fromEntries(ids.map((id) => [id, true])) }))
    if (saved) {
      savedRef.current = true
      reload()
    }
  }

  // L'écriture : une réclamation à la fois, l'échec de l'une n'arrête pas les
  // autres, et un échec ne décoche rien (on peut réessayer). Les « régularisé »
  // et « reçu » d'abord, les déductions ensuite : si la base n'a pas encore la
  // migration de l'étape 3, les premières sont déjà passées et les déductions
  // s'arrêtent net, sans rien écrire (inutile d'insister).
  const save = async () => {
    if (busyRef.current) return
    busyRef.current = true
    setBusy(true)
    const saisiPar = loadSaisiPar()
    const enregistrees = [] // { s, kind: 'facture' | 'recu' | 'deduit', item? }
    const echecs = [] // { item: s, kind, message }
    let baseAbsente = false
    let general = '' // un message pour toute l'opération (la relecture a échoué)
    try {
      // La liste est relue JUSTE avant d'écrire (comme dans Réclamations et dans
      // la mise en stock) : un collègue a pu traiter une ligne depuis l'ouverture
      // du panneau. La base est en ajout seul : un second « deduit » écraserait le
      // premier dans la vue, et un « deduit » après un « regle » resterait invisible.
      let fraiche = null
      try {
        fraiche = new Map((await fetchReclamations()).map((c) => [c.id, c]))
      } catch (err) {
        general = `La liste des réclamations n’a pas pu être relue (${err?.message || 'erreur inconnue'}). Rien n’est enregistré : réessayez.`
      }
      for (const s of fraiche ? selectedRegle : []) {
        const mode = isLivre(s) ? 'facture' : 'recu'
        const perimee = decisionBlockedReason(fraiche.get(s.claim.id), 'regle')
        if (perimee) {
          echecs.push({ item: s, kind: mode, message: perimee })
          continue
        }
        const blReference =
          mode === 'facture' ? uniq(s.matches.map((m) => m.blReference)).join(' + ') : currentRefs.join(' + ')
        try {
          const { reclamationId, payload } = buildRegleEvent(s, { blReference, saisiPar, mode })
          await addEvent(reclamationId, payload)
          enregistrees.push({ s, kind: mode })
        } catch (err) {
          echecs.push({ item: s, kind: mode, message: err?.message || 'Erreur inconnue.' })
        }
      }
      for (const r of fraiche ? selectedDeduit : []) {
        const perimee = decisionBlockedReason(fraiche.get(r.s.claim.id), 'deduit')
        if (perimee) {
          echecs.push({ item: r.s, kind: 'deduit', message: perimee })
          continue
        }
        if (baseAbsente) {
          echecs.push({ item: r.s, kind: 'deduit', message: '' })
          continue
        }
        try {
          const { reclamationId, payload } = buildDeduitEvent(r.info.item, { blReference: refsText, saisiPar })
          await addEvent(reclamationId, payload)
          enregistrees.push({ s: r.s, kind: 'deduit', item: r.info.item })
        } catch (err) {
          if (baseSansDeduction(err)) baseAbsente = true
          echecs.push({ item: r.s, kind: 'deduit', message: baseAbsente ? '' : err?.message || 'Erreur inconnue.' })
        }
      }
    } finally {
      busyRef.current = false
      setBusy(false)
      setConfirming(false)
      if (enregistrees.length) {
        savedRef.current = true
        setDoneIds((d) => ({ ...d, ...Object.fromEntries(enregistrees.map((e) => [e.s.claim.id, true])) }))
      }
      setReport({
        ok: enregistrees.map((e) => ({ claim: e.s.claim, kind: e.kind, item: e.item })),
        failed: echecs,
        baseAbsente,
        general,
      })
      // Même après un échec : une écriture a pu aboutir sans que la réponse
      // nous revienne, la liste relue dit la vérité.
      reload()
      panelRef.current?.scrollTo?.({ top: 0 })
    }
  }

  const nothing = loaded && livres.length === 0 && factures.length === 0

  // « 2 régularisés, 1 reçu, 3 déduits pour 12,45 € HT » : chaque sorte de case, pour la confirmation.
  const nRegularises = selectedRegle.filter(isLivre).length
  const nRecus = selectedRegle.length - nRegularises
  const resume = [
    nRegularises > 0 && `${nRegularises} régularisé${plural(nRegularises, '', 's')}`,
    nRecus > 0 && `${nRecus} reçu${plural(nRecus, '', 's')}`,
    selectedDeduit.length > 0 &&
      `${selectedDeduit.length} déduit${plural(selectedDeduit.length, '', 's')} pour ${fmtMontant(totauxCoches.montantEur)} € HT`,
  ]
    .filter(Boolean)
    .join(', ')

  return (
    <>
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
          // Pendant la fenêtre de mise en stock, le panneau est figé (ni focus ni clic dessous).
          inert={stockOpen}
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
                role={report.failed.length || report.general ? 'alert' : 'status'}
                style={{ margin: '14px clamp(14px, 4vw, 22px) 0', display: 'grid', gap: 8 }}
              >
                {report.general && <div style={errorBox}>{report.general}</div>}
                {report.ok.some((o) => o.kind !== 'deduit') && (
                  <div style={okBox}>
                    {(() => {
                      const liste = report.ok.filter((o) => o.kind !== 'deduit')
                      return (
                        <>
                          <div style={{ fontWeight: 600 }}>
                            ✓ {liste.length} réclamation{plural(liste.length, '', 's')} enregistrée{plural(liste.length, '', 's')} comme
                            réglée{plural(liste.length, '', 's')}.
                          </div>
                          {liste.map((o) => (
                            <div key={o.claim.id} style={{ marginTop: 2, overflowWrap: 'anywhere' }}>
                              {fmtQte(o.claim.quantite)} × {o.claim.designation}
                            </div>
                          ))}
                        </>
                      )
                    })()}
                  </div>
                )}
                {report.ok.some((o) => o.kind === 'deduit') && (
                  <div style={okBox}>
                    {(() => {
                      const liste = report.ok.filter((o) => o.kind === 'deduit')
                      const total = deductionTotals(
                        liste.map((o) => o.item),
                        taux,
                      )
                      return (
                        <>
                          <div style={{ fontWeight: 600 }}>
                            ✓ {liste.length} déduction{plural(liste.length, '', 's')} enregistrée{plural(liste.length, '', 's')} :{' '}
                            {fmtMontant(total.montantEur)} € HT. Pensez à les déduire à votre règlement.
                          </div>
                          {liste.map((o) => (
                            <div key={o.claim.id} style={{ marginTop: 2, overflowWrap: 'anywhere' }}>
                              {fmtQte(o.claim.quantite)} × {o.claim.designation}
                            </div>
                          ))}
                          <div style={{ marginTop: 8 }}>
                            <Btn disabled={excelBusy} onClick={() => downloadList(liste.map((o) => o.item))}>
                              Télécharger la liste (Excel)
                            </Btn>
                            {excelError && <div style={{ marginTop: 6, color: 'var(--color-error)' }}>{excelError}</div>}
                          </div>
                        </>
                      )
                    })()}
                  </div>
                )}
                {report.failed.length > 0 && (
                  <div style={errorBox}>
                    <div style={{ fontWeight: 600 }}>
                      ✗ {report.failed.length} réclamation{plural(report.failed.length, '', 's')} non enregistrée
                      {plural(report.failed.length, '', 's')}. Les cases restent cochées : vous pouvez réessayer.
                    </div>
                    {report.baseAbsente && <div style={{ marginTop: 4 }}>{MSG_BASE_PAS_A_JOUR}</div>}
                    {report.failed.map((f) => (
                      <div key={f.item.claim.id} style={{ marginTop: 4, overflowWrap: 'anywhere' }}>
                        {fmtQte(f.item.claim.quantite)} × {f.item.claim.designation}
                        {f.message ? ` — ${f.message}` : ''}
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

            {etape3Absente && (deductRows.length > 0 || aMettreEnStock.length > 0) && (
              <div role="note" style={{ ...warnBox, margin: '14px clamp(14px, 4vw, 22px) 0', lineHeight: 1.5 }}>
                La base n’est pas encore mise à jour : rien ne peut être déduit ni mis en stock pour l’instant. Le reste fonctionne
                normalement. Prévenez la personne qui gère la base.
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
                      setDeductChecked({})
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
                      exclusion={
                        deductChecked[s.claim.id] === true
                          ? 'Cochée « Je déduis » plus bas : une ligne ne peut pas être à la fois reçue et déduite. Décochez-la d’abord.'
                          : ''
                      }
                      disabled={busy || confirming || loading}
                      onToggle={(v) => setChecked(s, v)}
                    />
                  ))}
                </ul>
              </section>
            )}

            {deductRows.length > 0 && (
              <section aria-labelledby={deductTitleId}>
                <SectionTitle
                  id={deductTitleId}
                  title={`À déduire au règlement de cette facture (${DELAI_DECISION_JOURS} jours et plus)`}
                  hint="Facturés, jamais livrés, depuis plus de deux mois. Vous déduisez vous-même ce montant quand vous réglez cette facture."
                />
                <div style={{ padding: '0 clamp(14px, 4vw, 22px)', display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: '8px 12px' }}>
                  <Btn disabled={busy || confirming || loading || nbEligibles === 0 || etape3Absente} onClick={toggleTout}>
                    {toutCoche ? 'Tout décocher' : 'Tout cocher'}
                  </Btn>
                  <details style={{ fontSize: 12.5, color: 'var(--color-neutral-400)', lineHeight: 1.5, flex: '1 1 220px' }}>
                    <summary style={{ cursor: 'pointer', minHeight: 44, display: 'flex', alignItems: 'center' }}>Comment ça marche ?</summary>
                    <div style={{ paddingBottom: 8 }}>
                      Cochez « Je déduis » pour chaque ligne que vous retirez de votre paiement, puis « Enregistrer » : l’appli note votre
                      décision (définitive). Elle ne paie rien et ne retire rien elle-même. Le fichier Excel dit à la comptable quoi déduire.
                    </div>
                  </details>
                </div>
                <ul style={{ margin: '8px 0 0', padding: 0, boxShadow: 'inset 0 1px 0 var(--color-divider)' }}>
                  {deductRows.map((row) => (
                    <DeductItem
                      key={row.s.claim.id}
                      row={row}
                      texte={prixSaisis[row.s.claim.id] ?? ''}
                      onTexte={(t) => setPrix(row.s, t)}
                      today={today}
                      claimsForNotes={allClaims}
                      sansRef={sansRef}
                      baseAbsente={etape3Absente}
                      checked={deductChecked[row.s.claim.id] === true}
                      disabled={busy || confirming || loading}
                      onToggle={(v) => setDeductCheck(row.s.claim.id, v)}
                    />
                  ))}
                </ul>
                <div style={{ ...boxBase, margin: '12px clamp(14px, 4vw, 22px) 0', lineHeight: 1.55 }} aria-live="polite">
                  <div className="num" style={{ color: 'var(--color-text)' }}>
                    {selectedDeduit.length === 0 ? (
                      'Aucune ligne cochée.'
                    ) : (
                      <>
                        <strong>
                          {selectedDeduit.length} ligne{plural(selectedDeduit.length, '', 's')} cochée{plural(selectedDeduit.length, '', 's')}
                        </strong>{' '}
                        : {fmtMontant(totauxCoches.montantEur)} € HT
                        {equivalentFcfa(totauxCoches, taux) && ` ${equivalentFcfa(totauxCoches, taux)}`}
                      </>
                    )}
                  </div>
                  {totauxTous.nbSansPrix > 0 && (
                    <div style={{ color: 'var(--color-warn)', marginTop: 2 }}>
                      {totauxTous.nbSansPrix} sans prix : tapez le prix d’une unité pour pouvoir {plural(totauxTous.nbSansPrix, 'la', 'les')}{' '}
                      déduire.
                    </div>
                  )}
                  <div style={{ marginTop: 10 }}>
                    <Btn
                      disabled={busy || loading || excelBusy || itemsDeLaListe.length === 0}
                      onClick={() => downloadList(itemsDeLaListe, { proposition: true })}
                    >
                      Télécharger la liste (Excel)
                    </Btn>
                    <div style={{ fontSize: 12, marginTop: 4 }}>
                      {listeDeductions.coches
                        ? 'Les lignes cochées'
                        : itemsDeLaListe.length > 0
                          ? 'Les lignes déductibles (aucune n’est cochée)'
                          : 'Aucune ligne déductible pour l’instant'}
                      {itemsDeLaListe.length > 0 ? ', avec les prix' : ''}. Fichier interne pour la comptable : ne l’envoyez pas au
                      fournisseur. Rien n’est enregistré.
                    </div>
                    {excelError && (
                      <div role="alert" style={{ fontSize: 12.5, marginTop: 6, color: 'var(--color-error)' }}>
                        {excelError}
                      </div>
                    )}
                  </div>
                </div>
              </section>
            )}

            {aMettreEnStock.length > 0 && (
              <section aria-labelledby={stockTitleId}>
                <SectionTitle
                  id={stockTitleId}
                  title={`À mettre en stock (${DELAI_DECISION_JOURS} jours et plus)`}
                  hint="Reçus, jamais facturés, depuis plus de deux mois. L’appli propose les prix du dernier achat : c’est vous qui validez."
                />
                <div style={{ ...boxBase, margin: '0 clamp(14px, 4vw, 22px)', lineHeight: 1.55 }}>
                  <div className="num" style={{ color: 'var(--color-text)' }}>
                    <strong>
                      {aMettreEnStock.length} produit{plural(aMettreEnStock.length, '', 's')}
                    </strong>{' '}
                    · {fmtQte(unitesAMettreEnStock)} {plural(unitesAMettreEnStock, 'unité', 'unités')}
                  </div>
                  {stockSurFacture.length > 0 && (
                    <div style={{ marginTop: 4 }}>
                      {stockSurFacture.length} autre{plural(stockSurFacture.length, '', 's')} {plural(stockSurFacture.length, 'figure', 'figurent')}{' '}
                      sur cette facture : voir « Livrés non facturés » plus haut.
                    </div>
                  )}
                  <div style={{ marginTop: 10 }}>
                    <Btn
                      disabled={busy || confirming || loading || etape3Absente}
                      attrs={{ 'data-stock-open': 'true' }}
                      onClick={() => setStockOpen(true)}
                    >
                      Mettre en stock…
                    </Btn>
                  </div>
                </div>
              </section>
            )}

            {aConfirmer.length > 0 && (
              <p role="note" style={{ margin: '18px clamp(14px, 4vw, 22px) 0', fontSize: 12.5, color: 'var(--color-neutral-400)', lineHeight: 1.55 }}>
                {aConfirmer.length}{' '}
                {plural(aConfirmer.length, 'ancienne réclamation n’est pas proposée', 'anciennes réclamations ne sont pas proposées')} ici :
                confirmez-{plural(aConfirmer.length, 'la', 'les')} d’abord dans Réclamations (accueil, après l’export).
              </p>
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
                  Vous allez enregistrer : {resume}
                  {refsText && `, facture N° ${refsText}`}.
                </div>
                <ul style={{ margin: '6px 0 0', paddingLeft: 18, fontSize: 12.5, color: 'var(--color-neutral-300)', lineHeight: 1.5 }}>
                  {selectedRegle.map((s) => (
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
                  {selectedDeduit.map((r) => (
                    <li key={r.s.claim.id} style={{ overflowWrap: 'anywhere' }}>
                      {fmtQte(r.s.claim.quantite)} × {r.s.claim.designation} — déduit : {fmtMontant(r.info.montantEur)} € HT (
                      {r.info.source === 'saisi' ? 'prix saisi' : 'prix de la facture'})
                      {r.s.refacture && (
                        <span style={{ color: 'var(--color-warn)' }}>
                          {' '}
                          ⚠ figure aussi sur cette facture : vérifiez qu’il n’est ni reçu ni refacturé
                        </span>
                      )}
                    </li>
                  ))}
                </ul>
                {selectedDeduit.length > 0 && (
                  <div style={{ fontSize: 12.5, color: 'var(--color-neutral-300)', marginTop: 8, lineHeight: 1.5 }}>
                    Vous déduisez vous-même ce montant quand vous réglez cette facture.
                  </div>
                )}
                <div style={{ fontSize: 12.5, color: 'var(--color-warn)', marginTop: 8, lineHeight: 1.5 }}>
                  C’est définitif : une réclamation enregistrée ne peut pas être rouverte.
                </div>
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 10 }}>
                  <Btn variant="primary" disabled={busy} onClick={save}>
                    {busy ? 'Enregistrement…' : `Oui, enregistrer (${totalSelected})`}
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
                  disabled={totalSelected === 0 || busy || loading}
                  onClick={() => {
                    setReport(null)
                    setConfirming(true)
                  }}
                >
                  Enregistrer ({totalSelected})
                </Btn>
                <div style={{ fontSize: 12, color: 'var(--color-neutral-400)', marginTop: 6, lineHeight: 1.45 }}>
                  Définitif : une réclamation enregistrée (réglée ou déduite) ne peut plus être rouverte. Une confirmation vous sera demandée.
                </div>
              </>
            )}
          </footer>
        </aside>
      </div>
      {/* Frère du panneau, jamais enfant : son onKeyDown intercepterait les touches de la fenêtre. */}
      {stockOpen && (
        <StockEntryPanel
          claims={aMettreEnStock}
          catalogue={medicielProducts}
          supplierName={effectiveSupplier}
          baseAJour={!etape3Absente}
          onClose={onStockClose}
        />
      )}
    </>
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
  const { claims, suggestions, allClaims, aDeduire, aMettreEnStock, loaded, error, reload } = useDeliveryClaims({
    supplierName,
    lines,
    blDocuments,
  })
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
  // Passé 60 jours, confirmées : à trancher sur cette facture (voir le panneau).
  const aTrancher = []
  if (aDeduire.length) aTrancher.push(`${aDeduire.length} à déduire`)
  if (aMettreEnStock.length) aTrancher.push(`${aMettreEnStock.length} à mettre en stock`)

  return (
    <BannerShell tone={doubles ? 'warn' : 'accent'} onOpen={onOpen} actionLabel="Vérifier avec cette facture">
      <strong style={{ color: 'var(--color-text)', fontWeight: 600 }}>
        {claims.length} réclamation{plural(claims.length, '', 's')} ouverte{plural(claims.length, '', 's')}
      </strong>{' '}
      chez {supplierName} ({parts.join(', ')})
      {aTrancher.length > 0 ? `, dont ${aTrancher.join(', ')} (${DELAI_DECISION_JOURS} jours et plus)` : ''}. Le fournisseur a-t-il tenu ses
      promesses ?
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
