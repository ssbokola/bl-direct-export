import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { fmtEur, fmtEurUnit, fmtF } from '../blConstants.js'
import { supabase } from '../utils/supabaseClient.js'
import { fetchPurchaseHistory } from '../utils/priceHistory.js'
import { ESTIMATE_LAST_PURCHASES, buildPurchaseHistory, estimateOrder, summarizeEstimate } from '../utils/orderEstimate.js'
import { PARITE_FIXE, isValidTaux, loadTaux } from '../utils/settings.js'
import { PrimaryButton, SecondaryButton } from './HomeScreen.jsx'

const kicker = {
  fontSize: 10,
  letterSpacing: '.1em',
  textTransform: 'uppercase',
  color: 'var(--color-neutral-500)',
}

const panel = {
  border: '1px solid var(--color-divider)',
  background: 'var(--color-surface)',
  padding: 14,
  fontSize: 13,
  color: 'var(--color-neutral-400)',
}

const fieldInput = {
  width: 120,
  padding: '7px 10px',
  border: '1px solid var(--color-divider)',
  background: 'var(--color-bg)',
  color: 'var(--color-text)',
  fontFamily: 'inherit',
  fontSize: 14,
  textAlign: 'right',
}

const GRID = 'minmax(0,1.7fr) 52px 112px 70px 100px 100px'

const toNumber = (text) => parseFloat(String(text).replace(',', '.'))

/**
 * « Estimer une commande » — avant de passer une commande, le prix d'achat
 * approximatif qu'elle coûtera, d'après ce que les derniers BL ont coûté
 * (voir orderEstimate.js). Rien n'est écrit dans Supabase : lecture seule.
 */
export function OrderEstimate({ onClose, supabaseStatus }) {
  const [history, setHistory] = useState(null)
  const [historyError, setHistoryError] = useState(null)
  const [orderFile, setOrderFile] = useState(null)
  const [orderLines, setOrderLines] = useState(null)
  const [orderError, setOrderError] = useState(null)
  const [orderLoading, setOrderLoading] = useState(false)
  const [dragOver, setDragOver] = useState(false)
  const [tauxText, setTauxText] = useState(() => String(loadTaux()))
  const [fraisText, setFraisText] = useState('0')
  const [onlyUnknown, setOnlyUnknown] = useState(false)
  const inputRef = useRef(null)

  const configured = Boolean(supabase)
  const unreachable = supabaseStatus === 'unreachable'

  useEffect(() => {
    // Même garde que « Fiabilité fournisseurs » : pas de requête quand le
    // projet est en pause, et un .catch() pour qu'un échec réseau ne laisse
    // pas l'écran bloqué sur « Chargement… ».
    if (!configured || unreachable) return
    fetchPurchaseHistory()
      .then((rows) => setHistory(rows))
      .catch((err) => setHistoryError(err.message))
  }, [configured, unreachable])

  const index = useMemo(() => (history ? buildPurchaseHistory(history) : null), [history])
  const lines = useMemo(() => (index && orderLines ? estimateOrder(orderLines, index) : null), [index, orderLines])

  const taux = toNumber(tauxText)
  const tauxValid = isValidTaux(taux)
  const fraisPct = Math.min(100, Math.max(0, toNumber(fraisText) || 0))
  const summary = useMemo(
    () => (lines ? summarizeEstimate(lines, { taux: tauxValid ? taux : 0, fraisPct }) : null),
    [lines, taux, tauxValid, fraisPct],
  )

  const handleOrderFile = useCallback(async (file) => {
    if (!file) return
    setOrderError(null)
    setOrderLoading(true)
    try {
      // orderParser.js embarque pdfjs-dist et xlsx : chargé à la demande.
      const { parseOrderFile } = await import('../utils/orderParser.js')
      const result = await parseOrderFile(file)
      setOrderFile(file)
      setOrderLines(result.lines)
    } catch (err) {
      setOrderError(err.message)
      setOrderFile(null)
      setOrderLines(null)
    }
    setOrderLoading(false)
  }, [])

  const exportExcel = useCallback(async () => {
    if (!lines || !summary) return
    const { downloadBlob, generateEstimateXlsxBlob } = await import('../utils/csvGenerator.js')
    const blob = generateEstimateXlsxBlob(lines, summary, {
      orderFile: orderFile ? orderFile.name : '',
      date: new Date().toLocaleDateString('fr-FR'),
      taux,
      fraisPct,
      lastPurchases: ESTIMATE_LAST_PURCHASES,
    })
    downloadBlob(blob, `ESTIMATION-COMMANDE-${new Date().toISOString().slice(0, 10)}.xlsx`)
  }, [lines, summary, orderFile, taux, fraisPct])

  const coverage = summary && summary.totalLines > 0 ? Math.round((100 * summary.pricedLines) / summary.totalLines) : 0
  const shown = lines ? (onlyUnknown ? lines.filter((l) => l.priceEur === null) : lines) : []
  const ready = configured && !unreachable && !historyError && history !== null

  return (
    <div style={{ height: '100vh', overflowY: 'auto', background: 'var(--color-bg)', color: 'var(--color-text)' }}>
      <div style={{ maxWidth: 920, padding: '36px 40px 60px' }}>
        <header style={{ display: 'flex', alignItems: 'center', gap: 14, marginBottom: 28 }}>
          <img src="/kemet-logo.svg" alt="Kemet Services" style={{ height: 34, width: 'auto', flex: 'none' }} />
          <div style={{ flex: 1 }}>
            <div style={kicker}>Commande</div>
            <div style={{ fontFamily: 'var(--font-heading)', fontSize: 15 }}>Estimer une commande</div>
          </div>
          <SecondaryButton onClick={onClose}>← Accueil</SecondaryButton>
        </header>

        <h3 style={{ margin: '0 0 6px', fontSize: 22, fontWeight: 500 }}>Combien va coûter cette commande ?</h3>
        <p style={{ fontSize: 14, color: 'var(--color-neutral-400)', maxWidth: '62ch', marginBottom: 22 }}>
          Déposez le bon de commande (Excel ou PDF). L'appli en estime le prix d'achat d'après la moyenne des{' '}
          {ESTIMATE_LAST_PURCHASES} derniers achats de chaque produit, tels qu'enregistrés à chaque BL.
        </p>

        {!configured && <div style={panel}>Mémoire d'équipe non configurée — voir .env (VITE_SUPABASE_URL).</div>}

        {configured && unreachable && (
          <div style={{ ...panel, border: '1px solid color-mix(in srgb, var(--color-warn) 40%, transparent)', background: 'var(--sticky-banner)', color: 'var(--color-warn)' }}>
            Service indisponible — le projet Supabase semble en pause : l'historique des achats est inaccessible.
          </div>
        )}

        {configured && !unreachable && historyError && (
          <div style={{ ...panel, border: '1px solid color-mix(in srgb, var(--color-error) 40%, transparent)', background: 'var(--color-error-bg)', color: 'var(--color-error)' }}>
            {historyError}
          </div>
        )}

        {configured && !unreachable && !historyError && history === null && (
          <div style={{ fontSize: 13, color: 'var(--color-neutral-500)' }}>Chargement de l'historique des achats…</div>
        )}

        {ready && index.list.length === 0 && (
          <div style={panel}>
            Aucun achat enregistré pour l'instant — traitez d'abord un BL jusqu'à l'export pour alimenter l'historique.
          </div>
        )}

        {ready && index.list.length > 0 && (
          <>
            <div className="num" style={{ fontSize: 12, color: 'var(--color-neutral-500)', marginBottom: 14 }}>
              Historique : {index.list.length} produit{index.list.length > 1 ? 's' : ''} avec un prix d'achat connu.
            </div>

            <div
              onDragOver={(e) => { e.preventDefault(); setDragOver(true) }}
              onDragLeave={() => setDragOver(false)}
              onDrop={(e) => {
                e.preventDefault()
                setDragOver(false)
                handleOrderFile(e.dataTransfer?.files?.[0])
              }}
              onClick={() => !orderLoading && inputRef.current?.click()}
              style={{
                padding: '18px 16px',
                border: `1px ${orderFile ? 'solid' : 'dashed'} ${dragOver ? 'var(--color-accent)' : 'var(--color-divider)'}`,
                background: dragOver ? 'color-mix(in srgb, var(--color-accent) 8%, transparent)' : 'var(--color-surface)',
                cursor: orderLoading ? 'default' : 'pointer',
                marginBottom: 14,
              }}
            >
              <input
                ref={inputRef}
                type="file"
                accept=".xlsx,.xls,.pdf"
                style={{ display: 'none' }}
                onChange={(e) => {
                  const picked = e.target.files?.[0]
                  e.target.value = '' // permet de re-choisir le même fichier après correction
                  handleOrderFile(picked)
                }}
              />
              {orderLoading ? (
                <div className="animate-pulse-soft" style={{ fontSize: 13, color: 'var(--color-accent)' }}>Lecture du bon de commande…</div>
              ) : orderFile ? (
                <div style={{ fontSize: 13 }}>
                  <span className="ell">{orderFile.name}</span>
                  <span className="num" style={{ color: 'var(--color-neutral-500)', marginLeft: 10 }}>
                    {orderLines.length} ligne{orderLines.length > 1 ? 's' : ''} · cliquez pour en choisir un autre
                  </span>
                </div>
              ) : (
                <div style={{ fontSize: 13, color: 'var(--color-neutral-300)' }}>
                  Glissez le bon de commande ou cliquez <span style={{ color: 'var(--color-neutral-500)' }}>(.xlsx, .xls, .pdf)</span>
                </div>
              )}
            </div>

            {orderError && (
              <div style={{ ...panel, marginBottom: 14, border: '1px solid color-mix(in srgb, var(--color-error) 40%, transparent)', background: 'var(--color-error-bg)', color: 'var(--color-error)' }}>
                {orderError}
              </div>
            )}

            <div style={{ display: 'flex', gap: 28, flexWrap: 'wrap', alignItems: 'flex-end', marginBottom: 22 }}>
              <label style={{ display: 'block' }}>
                <div style={{ ...kicker, marginBottom: 5 }}>Taux · 1 € en FCFA</div>
                <input
                  type="number"
                  step="0.01"
                  value={tauxText}
                  onChange={(e) => setTauxText(e.target.value)}
                  className="num"
                  style={{ ...fieldInput, border: `1px solid ${tauxValid ? 'var(--color-divider)' : 'var(--color-warn)'}` }}
                />
              </label>
              <label style={{ display: 'block' }}>
                <div style={{ ...kicker, marginBottom: 5 }}>Frais estimés · % (facultatif)</div>
                <input
                  type="number"
                  min="0"
                  max="100"
                  step="1"
                  value={fraisText}
                  onChange={(e) => setFraisText(e.target.value)}
                  className="num"
                  style={fieldInput}
                />
              </label>
              {!tauxValid && (
                <div style={{ fontSize: 12, color: 'var(--color-warn)', maxWidth: '34ch' }}>
                  Taux invalide : au minimum la parité fixe ({String(PARITE_FIXE).replace('.', ',')}).
                </div>
              )}
            </div>

            {lines && summary && (
              <>
                <div style={{ ...panel, color: 'var(--color-text)', marginBottom: 14 }}>
                  <div style={kicker}>Prix d'achat estimé</div>
                  <div style={{ display: 'flex', alignItems: 'baseline', gap: 18, flexWrap: 'wrap', marginTop: 6 }}>
                    <span className="num" style={{ fontSize: 28, fontWeight: 600 }}>
                      {tauxValid ? `${fmtF(summary.totalFcfa)} F` : '—'}
                    </span>
                    <span className="num" style={{ fontSize: 15, color: 'var(--color-neutral-300)' }}>{fmtEur(summary.totalEur)}</span>
                  </div>
                  {fraisPct > 0 && tauxValid && (
                    <div className="num" style={{ fontSize: 13, marginTop: 8, color: 'var(--color-neutral-300)' }}>
                      + frais estimés {fraisPct} % : {fmtF(summary.fraisFcfa)} F → <strong style={{ color: 'var(--color-text)' }}>{fmtF(summary.totalWithFraisFcfa)} F</strong> au total
                    </div>
                  )}
                  <div
                    style={{
                      fontSize: 12.5,
                      marginTop: 10,
                      color: coverage < 80 ? 'var(--color-warn)' : 'var(--color-neutral-400)',
                      lineHeight: 1.5,
                    }}
                  >
                    {summary.pricedLines} ligne{summary.pricedLines > 1 ? 's' : ''} sur {summary.totalLines} chiffrée{summary.pricedLines > 1 ? 's' : ''} ({coverage} %)
                    {summary.unknownLines > 0 && (
                      <> — les {summary.unknownLines} autre{summary.unknownLines > 1 ? 's' : ''} n'ont encore aucun achat enregistré : <strong>le total est partiel</strong>.</>
                    )}
                  </div>
                </div>

                <div style={{ display: 'flex', alignItems: 'center', gap: 16, marginBottom: 12, flexWrap: 'wrap' }}>
                  <PrimaryButton onClick={exportExcel}>Télécharger en Excel</PrimaryButton>
                  {summary.unknownLines > 0 && (
                    <label style={{ fontSize: 12.5, color: 'var(--color-neutral-400)', cursor: 'pointer' }}>
                      <input type="checkbox" checked={onlyUnknown} onChange={(e) => setOnlyUnknown(e.target.checked)} style={{ marginRight: 6 }} />
                      Voir seulement les lignes sans historique
                    </label>
                  )}
                </div>

                <div style={{ border: '1px solid var(--color-divider)', background: 'var(--color-surface)' }}>
                  <div
                    style={{
                      display: 'grid',
                      gridTemplateColumns: GRID,
                      gap: 12,
                      padding: '9px 16px',
                      fontSize: 10,
                      letterSpacing: '.09em',
                      textTransform: 'uppercase',
                      color: 'var(--color-neutral-500)',
                      background: 'var(--sticky-head)',
                      boxShadow: 'inset 0 -1px 0 var(--color-divider)',
                    }}
                  >
                    <div>Produit commandé</div>
                    <div style={{ textAlign: 'right' }}>Qté</div>
                    <div style={{ textAlign: 'right' }}>Prix € (moyenne)</div>
                    <div style={{ textAlign: 'right' }}>Achats</div>
                    <div style={{ textAlign: 'right' }}>Total €</div>
                    <div style={{ textAlign: 'right' }}>Total F</div>
                  </div>

                  {shown.map((l, i) => {
                    const unknown = l.priceEur === null
                    return (
                      <div
                        key={`${i}-${l.designation}`}
                        style={{
                          display: 'grid',
                          gridTemplateColumns: GRID,
                          gap: 12,
                          alignItems: 'center',
                          padding: '8px 16px',
                          fontSize: 12.5,
                          boxShadow: 'inset 0 -1px 0 var(--color-divider)',
                          color: unknown ? 'var(--color-neutral-500)' : 'var(--color-text)',
                        }}
                      >
                        <div className="ell" style={{ minWidth: 0 }}>{l.designation}</div>
                        <div className="num" style={{ textAlign: 'right' }}>{l.qty}</div>
                        {unknown ? (
                          <div style={{ gridColumn: '3 / span 4', textAlign: 'right', fontSize: 11.5 }}>Sans historique — aucun achat enregistré</div>
                        ) : (
                          <>
                            <div className="num" style={{ textAlign: 'right' }}>{fmtEurUnit(l.priceEur)}</div>
                            <div className="num" style={{ textAlign: 'right', color: 'var(--color-neutral-400)' }} title={`Dernier achat : ${String(l.lastDate).slice(0, 10)}`}>
                              {l.nPurchases}
                            </div>
                            <div className="num" style={{ textAlign: 'right' }}>{fmtEur(l.totalEur)}</div>
                            <div className="num" style={{ textAlign: 'right', color: 'var(--color-neutral-300)' }}>
                              {tauxValid ? fmtF(l.totalEur * taux) : '—'}
                            </div>
                          </>
                        )}
                      </div>
                    )
                  })}
                </div>
              </>
            )}
          </>
        )}
      </div>
    </div>
  )
}
