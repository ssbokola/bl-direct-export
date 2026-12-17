import { useState, useCallback, useRef, useMemo } from 'react'
import { buildSearchIndex, searchMediciel } from '../utils/matching.js'
import { makeEmptyDocument, nextDocumentId } from '../blDocument.js'
import { ConfirmDialog } from './ConfirmDialog.jsx'

const SOURCES = [
  { key: 'direct-export', label: 'Direct Export', hint: 'PDF natif du fournisseur' },
  { key: 'officine-france', label: 'Officine France', hint: 'BL/facture, scan ou photo accepté' },
]

const IMAGE_EXT = /\.(jpe?g|png|webp)$/i
const MAX_PHOTOS = 8

const fmtEur2 = (n) => (n || 0).toLocaleString('fr-FR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })

// Prix unitaire en euros : 4 décimales, comme sur les factures ("3,8198").
const roundPrice = (value) => Math.round((parseFloat(value) || 0) * 10000) / 10000

// Valeur numérique → contenu du champ « Total facture » (virgule française).
const toTotalField = (value) => (value ? String(value).replace('.', ',') : '')

// Au-delà, l'écart entre les lignes lues et le total imprimé est une vraie
// erreur de lecture. En dessous, c'est de l'arrondi (lignes arrondies au
// centime une à une) ou la ligne « PRR » de 0,01 € que l'OCR ne reprend pas.
const TOTAL_TOLERANCE_EUR = 0.05

function formatSize(bytes) {
  if (!bytes) return ''
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} Ko`
  return `${(bytes / 1024 / 1024).toFixed(1).replace('.', ',')} Mo`
}

/** Un signalement calculé à partir des données déjà connues — jamais un
 * score de confiance OCR par ligne : ocrEngine.js n'en calcule pas
 * aujourd'hui (voir blConstants.js), l'inventer ici serait mentir. */
function signalement(p) {
  // Les deux motifs se cumulent : une livraison partielle ne doit pas masquer
  // « Lecture incertaine » (en premier, la colonne pouvant tronquer la fin).
  const motifs = [
    p.etat === 'A VERIFIER' && 'Lecture incertaine — à vérifier',
    p.qtyOrdered !== p.qtyDelivered && `Livré ${p.qtyDelivered} sur ${p.qtyOrdered} commandés`,
  ].filter(Boolean)
  return motifs.length ? { text: motifs.join(' · '), tone: 'var(--color-warn)' } : null
}

// `onFiles` (+ `multiple`) : la carte accepte plusieurs fichiers d'un coup (les
// photos d'un même BL, une par page) ; sans lui, un seul fichier via `onFile`.
// `hint` remplace l'affichage brut de `accept` dans la zone de dépôt.
function FileCard({ title, kind, kindTone, loading, loadingLabel, file, count, countLabel, error, accept, hint, multiple, onFile, onFiles, onRemove, children }) {
  const [dragOver, setDragOver] = useState(false)
  const inputRef = useRef()
  const loaded = Boolean(file) && !error && !loading

  return (
    <div
      className="blueprint"
      style={{
        position: 'relative',
        border: '1px solid var(--color-divider)',
        background: 'var(--color-surface)',
        padding: 18,
      }}
    >
      <span className="corner tl" />
      <span className="corner tr" />
      <span className="corner bl" />
      <span className="corner br" />

      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 12 }}>
        <div style={{ fontSize: 10.5, letterSpacing: '.06em', textTransform: 'uppercase', color: 'var(--color-neutral-400)' }}>
          {title}
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          {loaded && (
            <span
              style={{
                fontSize: 11,
                fontWeight: 600,
                color: 'var(--color-accent-100)',
                background: 'var(--color-accent-800)',
                padding: '2px 9px',
              }}
            >
              Lu
            </span>
          )}
          {onRemove && (
            <button
              onClick={onRemove}
              title="Retirer ce BL"
              style={{
                width: 20,
                height: 20,
                flex: 'none',
                border: '1px solid var(--color-divider)',
                background: 'transparent',
                color: 'var(--color-neutral-400)',
                fontFamily: 'inherit',
                fontSize: 12,
                lineHeight: 1,
                cursor: 'pointer',
              }}
            >
              ×
            </button>
          )}
        </div>
      </div>

      <div
        onDragOver={(e) => { e.preventDefault(); setDragOver(true) }}
        onDragLeave={() => setDragOver(false)}
        onDrop={(e) => {
          e.preventDefault()
          setDragOver(false)
          const dropped = [...(e.dataTransfer?.files || [])]
          if (!dropped.length) return
          if (onFiles) onFiles(dropped)
          else onFile(dropped[0])
        }}
        onClick={() => !loading && inputRef.current?.click()}
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 12,
          padding: 12,
          border: `1px ${loaded ? 'solid' : 'dashed'} ${dragOver ? 'var(--color-accent)' : 'var(--color-divider)'}`,
          background: dragOver ? 'color-mix(in srgb, var(--color-accent) 8%, transparent)' : 'var(--color-neutral-900)',
          cursor: loading ? 'default' : 'pointer',
        }}
      >
        <input
          ref={inputRef}
          type="file"
          accept={accept}
          multiple={Boolean(onFiles && multiple)}
          style={{ display: 'none' }}
          onChange={(e) => {
            const picked = [...e.target.files]
            e.target.value = '' // permet de re-choisir le même fichier après une correction
            if (!picked.length) return
            if (onFiles) onFiles(picked)
            else onFile(picked[0])
          }}
          disabled={loading}
        />
        <div
          style={{
            width: 34,
            height: 42,
            flex: 'none',
            display: 'grid',
            placeItems: 'center',
            border: '1px solid var(--color-neutral-700)',
            background: 'var(--color-bg)',
            fontFamily: 'var(--font-body)',
            fontSize: 9.5,
            fontWeight: 600,
            color: kindTone,
          }}
        >
          {kind}
        </div>
        <div style={{ minWidth: 0, flex: 1 }}>
          {loading ? (
            <div className="animate-pulse-soft" style={{ fontSize: 13, color: 'var(--color-accent)', fontWeight: 500 }}>
              {loadingLabel}
            </div>
          ) : file ? (
            <>
              <div className="ell" style={{ fontSize: 13 }}>{file.name}</div>
              <div className="num" style={{ fontSize: 11, color: 'var(--color-neutral-400)', marginTop: 2 }}>
                {formatSize(file.size)}{count > 0 ? ` · ${count.toLocaleString('fr-FR')} ${countLabel}` : ''}
              </div>
            </>
          ) : (
            <>
              <div style={{ fontSize: 13, color: 'var(--color-neutral-300)' }}>Glissez le fichier ou cliquez</div>
              <div style={{ fontSize: 11, color: 'var(--color-neutral-500)', marginTop: 2 }}>{hint || accept}</div>
            </>
          )}
        </div>
      </div>

      {error && (
        <div
          style={{
            marginTop: 10,
            padding: 10,
            background: 'var(--color-error-bg)',
            border: '1px solid color-mix(in srgb, var(--color-error) 40%, transparent)',
            fontSize: 12.5,
            color: 'var(--color-error)',
          }}
        >
          {error}
        </div>
      )}

      {children}
    </div>
  )
}

function ManualProductForm({ onAdd, onCancel, medicielProducts }) {
  const [form, setForm] = useState({ cip: '', designation: '', qtyDelivered: 1, priceEur: '' })
  const [suggestions, setSuggestions] = useState([])
  const [showSuggestions, setShowSuggestions] = useState(false)

  const fuse = useMemo(
    () => medicielProducts?.length ? buildSearchIndex(medicielProducts) : null,
    [medicielProducts]
  )

  const handleDesignation = (value) => {
    setForm(f => ({ ...f, designation: value }))
    if (fuse && value.length >= 2) {
      setSuggestions(searchMediciel(fuse, value, 6))
      setShowSuggestions(true)
    } else {
      setSuggestions([])
      setShowSuggestions(false)
    }
  }

  const submit = (e) => {
    e.preventDefault()
    const priceEur = roundPrice(form.priceEur)
    const qty = parseInt(form.qtyDelivered) || 1
    if (!form.designation.trim() || priceEur <= 0) return
    onAdd({
      cip: form.cip || `MANUAL-${Date.now()}`,
      designation: form.designation.trim(),
      rawDesignation: form.designation.trim(),
      etat: 'MANUAL',
      qtyOrdered: qty,
      qtyDelivered: qty,
      priceEur,
      totalEur: priceEur * qty,
      totalCfa: 0,
    })
  }

  const cell = {
    padding: '7px 9px',
    fontSize: 12.5,
    border: '1px solid var(--color-divider)',
    background: 'var(--color-bg)',
    color: 'var(--color-text)',
    fontFamily: 'var(--font-body)',
  }

  return (
    <form
      onSubmit={submit}
      style={{ marginTop: 10, padding: 14, border: '1px solid var(--color-divider)', background: 'var(--color-neutral-900)' }}
    >
      <div style={{ fontSize: 10.5, letterSpacing: '.05em', textTransform: 'uppercase', color: 'var(--color-neutral-400)', marginBottom: 8 }}>
        Ajouter une ligne oubliée par la lecture
      </div>
      <div style={{ display: 'grid', gridTemplateColumns: '120px minmax(0,1fr) 70px 90px', gap: 8 }}>
        <input
          type="text"
          value={form.cip}
          onChange={e => setForm(f => ({ ...f, cip: e.target.value }))}
          placeholder="CIP (option.)"
          className="num"
          style={cell}
        />
        <div style={{ position: 'relative' }}>
          <input
            type="text"
            required
            autoComplete="off"
            value={form.designation}
            onChange={e => handleDesignation(e.target.value)}
            onFocus={() => suggestions.length > 0 && setShowSuggestions(true)}
            onBlur={() => setTimeout(() => setShowSuggestions(false), 150)}
            placeholder="Désignation — tapez pour chercher dans Médiciel"
            style={{ ...cell, width: '100%' }}
          />
          {showSuggestions && suggestions.length > 0 && (
            <div
              style={{
                position: 'absolute',
                zIndex: 20,
                marginTop: 2,
                width: '100%',
                border: '1px solid var(--color-divider)',
                background: 'var(--color-surface)',
                boxShadow: 'var(--shadow-md)',
                maxHeight: 208,
                overflowY: 'auto',
              }}
            >
              {suggestions.map((s, i) => (
                <button
                  key={i}
                  type="button"
                  onMouseDown={() => { setForm(f => ({ ...f, designation: s.item.produit })); setShowSuggestions(false) }}
                  style={{
                    display: 'block',
                    width: '100%',
                    textAlign: 'left',
                    padding: '7px 9px',
                    border: 0,
                    borderBottom: '1px solid var(--color-divider)',
                    background: 'transparent',
                    color: 'var(--color-text)',
                    fontFamily: 'inherit',
                    cursor: 'pointer',
                  }}
                >
                  <div className="ell" style={{ fontSize: 12.5 }}>{s.item.produit}</div>
                  <div className="num" style={{ fontSize: 10.5, color: 'var(--color-neutral-400)' }}>Code {s.item.code}</div>
                </button>
              ))}
            </div>
          )}
        </div>
        <input
          type="number"
          min="1"
          required
          value={form.qtyDelivered}
          onChange={e => setForm(f => ({ ...f, qtyDelivered: e.target.value }))}
          placeholder="Qté"
          className="num"
          style={{ ...cell, textAlign: 'right' }}
        />
        <input
          type="number"
          min="0"
          step="0.0001"
          required
          value={form.priceEur}
          onChange={e => setForm(f => ({ ...f, priceEur: e.target.value }))}
          placeholder="PU €"
          className="num"
          style={{ ...cell, textAlign: 'right' }}
        />
      </div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 10 }}>
        <button
          type="submit"
          style={{
            padding: '7px 16px',
            border: '1px solid var(--color-accent)',
            background: 'transparent',
            color: 'var(--color-accent)',
            fontFamily: 'inherit',
            fontSize: 12.5,
            fontWeight: 600,
            cursor: 'pointer',
          }}
        >
          Ajouter
        </button>
        <button
          type="button"
          onClick={onCancel}
          style={{
            padding: '7px 16px',
            border: '1px solid var(--color-divider)',
            background: 'transparent',
            color: 'var(--color-neutral-300)',
            fontFamily: 'inherit',
            fontSize: 12.5,
            cursor: 'pointer',
          }}
        >
          Annuler
        </button>
      </div>
    </form>
  )
}

const LINES_GRID = '28px minmax(0,1.3fr) 106px 48px 66px 98px 90px minmax(0,220px) 26px'

const kicker = {
  fontSize: 10.5,
  letterSpacing: '.06em',
  textTransform: 'uppercase',
  color: 'var(--color-neutral-400)',
}

/**
 * Une carte de BL — tout ce qui, avant le multi-BL, vivait une seule fois
 * dans Step1Import (lecture du PDF, champs détectés, contrôle du total,
 * lignes lues + ajout manuel) est ici scopé à UN document de `blDocuments`.
 * Son état d'affichage (chargement OCR, erreur, formulaire d'ajout) est local
 * au composant : chaque carte scanne/se corrige indépendamment des autres, y
 * compris en parallèle. Ce qui a été lu ou saisi vit dans `doc`, qui survit à
 * un aller-retour par l'accueil.
 */
function BlDocumentCard({ doc, index, total, source, medicielProducts, onUpdate, onRemove, canRemove }) {
  const [loading, setLoading] = useState(false)
  const [ocrProgress, setOcrProgress] = useState(null)
  const [error, setError] = useState(null)
  const [showManualForm, setShowManualForm] = useState(false)
  // Le total imprimé sur le BL, quand l'OCR a su le lire, pré-remplit le
  // contrôle du total ; une saisie à la main (doc.typedTotal) le remplace.
  const invoiceTotal = doc.typedTotal ?? toTotalField(doc.printedTotalHt)
  const totalIsRead = doc.typedTotal == null && Boolean(doc.printedTotalHt)

  // Un seul PDF, ou une ou plusieurs photos (une par page) — jamais un mélange.
  const handleBlFiles = useCallback(async (files) => {
    if (!files?.length) return
    const allPdf = files.every((f) => /\.pdf$/i.test(f.name))
    const allImages = files.every((f) => IMAGE_EXT.test(f.name))
    const photoAllowed = source === 'officine-france'

    let refusal = null
    if (!allPdf && !allImages) {
      refusal = files.some((f) => /\.(heic|heif)$/i.test(f.name))
        ? "Photo HEIC non prise en charge : convertissez-la d'abord en JPEG (ou envoyez-la par WhatsApp/mail, qui la convertit)."
        : photoAllowed
          ? 'Format non pris en charge : un PDF, ou des photos JPEG / PNG, sont attendus.'
          : 'Veuillez sélectionner un fichier PDF.'
    } else if (allPdf && files.length > 1) {
      refusal = 'Un seul PDF à la fois.'
    } else if (allImages && !photoAllowed) {
      refusal = "Les photos se lisent avec la source Officine France (reconnaissance optique) — Direct Export attend le PDF d'origine."
    } else if (allImages && files.length > MAX_PHOTOS) {
      refusal = `${MAX_PHOTOS} photos au plus par BL.`
    }
    if (refusal) {
      setError(refusal)
      return
    }

    const asPhotos = allImages
    setError(null)
    setLoading(true)
    setOcrProgress(null)

    try {
      const onProgress = source === 'officine-france' ? (p) => setOcrProgress(p) : undefined
      // Chargés à la demande — pdfjs-dist (les deux) et surtout tesseract.js
      // (Officine France seule) n'ont pas à peser sur le chargement initial
      // d'une session qui n'en aura peut-être jamais besoin.
      const result = asPhotos
        ? await (await import('../utils/officineParser.js')).parseOfficineImages(files, onProgress)
        : await (source === 'officine-france'
            ? (await import('../utils/officineParser.js')).parseOfficinePdf
            : (await import('../utils/pdfParser.js')).parseBLPdf)(files[0], onProgress)
      if (!result.products.length) {
        setError(asPhotos
          ? 'Aucun produit lu sur les photos. Cadrez la page entière, bien à plat et bien éclairée, ou utilisez le PDF.'
          : 'Aucun produit trouvé dans le PDF. Vérifiez le format.')
        setLoading(false)
        setOcrProgress(null)
        return
      }
      const printedTotal = result.printedTotalHt ?? null
      onUpdate({
        typedTotal: null,
        // Pour des photos, `pdfFile` n'est qu'un descripteur d'affichage (nom, taille).
        pdfFile: asPhotos
          ? {
              name: files.length > 1 ? `${files.length} photos — ${files.map((f) => f.name).join(', ')}` : files[0].name,
              size: files.reduce((sum, f) => sum + f.size, 0),
            }
          : files[0],
        printedTotalHt: printedTotal,
        blProducts: result.products,
        invoiceNumber: result.invoiceNumber,
        orderNumber: result.orderNumber,
        blNumber: result.blNumber,
        ...(source === 'officine-france' && result.supplierName ? { supplierName: result.supplierName } : {}),
        // Direct Export n'a pas de vrai nom aujourd'hui (juste la chaîne
        // "Direct Export") — une devinette best-effort pré-remplit le champ
        // manuel plutôt que de le laisser vide, sans jamais écraser une
        // saisie déjà faite.
        ...(source === 'direct-export' && !doc.supplierName && result.supplierNameGuess
          ? { supplierName: result.supplierNameGuess }
          : {}),
      })
    } catch (err) {
      setError(`${asPhotos ? 'Erreur de lecture des photos' : 'Erreur de lecture PDF'} : ${err.message}`)
    }
    setLoading(false)
    setOcrProgress(null)
  }, [source, doc.supplierName, onUpdate])

  const handleAddManual = useCallback((product) => {
    onUpdate({ blProducts: [...(doc.blProducts || []), product] })
    setShowManualForm(false)
  }, [doc.blProducts, onUpdate])

  const handleRemoveProduct = useCallback((idx) => {
    onUpdate({ blProducts: (doc.blProducts || []).filter((_, i) => i !== idx) })
  }, [doc.blProducts, onUpdate])

  // Éditable au blur, pas à chaque frappe — un champ contrôlé par une valeur
  // numérique arrondie casse la saisie d'une décimale (le "." disparaît au
  // re-rendu).
  const handleEditProduct = useCallback((idx, field, value) => {
    onUpdate({ blProducts: (doc.blProducts || []).map((p, i) => (i === idx ? { ...p, [field]: value } : p)) })
  }, [doc.blProducts, onUpdate])

  const pdfOk = doc.blProducts?.length > 0 && !error

  const detected = [
    ['N° facture', doc.invoiceNumber || '—'],
    ['N° commande', doc.orderNumber || '—'],
    ['N° BL', doc.blNumber || '—'],
  ]

  const linesTotal = useMemo(
    () => (doc.blProducts || []).reduce((a, p) => a + p.qtyDelivered * p.priceEur, 0),
    [doc.blProducts],
  )
  const invoiceTotalNum = parseFloat(invoiceTotal.replace(',', '.'))
  const hasInvoiceTotal = Number.isFinite(invoiceTotalNum) && invoiceTotalNum > 0
  const ecart = hasInvoiceTotal ? linesTotal - invoiceTotalNum : 0
  const ecartSevere = hasInvoiceTotal && Math.abs(ecart) > TOTAL_TOLERANCE_EUR

  const signalCount = (doc.blProducts || []).filter((p) => signalement(p)).length
  const isOfficine = source === 'officine-france'
  const docKind = isOfficine ? 'PDF ou photos' : 'PDF'
  const pdfTitle = total > 1 ? `BL fournisseur — ${docKind} (BL ${index + 1})` : `BL fournisseur — ${docKind}`

  return (
    <div>
      <FileCard
        title={pdfTitle}
        kind={isOfficine ? 'BL' : 'PDF'}
        kindTone="var(--color-error)"
        accept={isOfficine ? '.pdf,.jpg,.jpeg,.png,.webp' : '.pdf'}
        hint={isOfficine ? 'PDF scanné, ou photos .jpg/.png — une par page, plusieurs d’un coup' : undefined}
        multiple={isOfficine}
        loading={loading}
        loadingLabel={ocrProgress?.message || 'Lecture du BL…'}
        file={doc.pdfFile}
        count={doc.blProducts?.length || 0}
        countLabel="lignes détectées"
        error={error}
        onFiles={handleBlFiles}
        onRemove={canRemove ? onRemove : undefined}
      >
        {ocrProgress && loading && (
          <div style={{ marginTop: 10 }}>
            <div style={{ height: 5, background: 'var(--color-neutral-800)', overflow: 'hidden' }}>
              <div style={{ height: '100%', background: 'var(--color-warn)', width: `${ocrProgress.pct || 0}%`, transition: 'width .5s' }} />
            </div>
            <p style={{ fontSize: 11, color: 'var(--color-neutral-400)', marginTop: 6 }}>
              Reconnaissance optique — comptez 30 à 60 secondes par page.
            </p>
          </div>
        )}
        {pdfOk && (
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 1, background: 'var(--color-divider)', border: '1px solid var(--color-divider)', marginTop: 12 }}>
            <div style={{ background: 'var(--color-neutral-900)', padding: '8px 10px' }}>
              <div style={{ fontSize: 10, letterSpacing: '.05em', textTransform: 'uppercase', color: 'var(--color-neutral-500)' }}>
                Fournisseur
              </div>
              {source === 'direct-export' ? (
                <input
                  type="text"
                  value={doc.supplierName || ''}
                  onChange={(e) => onUpdate({ supplierName: e.target.value })}
                  placeholder="à saisir — pas toujours lisible"
                  style={{
                    width: '100%',
                    marginTop: 2,
                    padding: 0,
                    border: 0,
                    borderBottom: '1px dashed var(--color-neutral-600)',
                    background: 'transparent',
                    color: 'var(--color-text)',
                    fontFamily: 'inherit',
                    fontSize: 13,
                  }}
                />
              ) : (
                <div className="ell" style={{ fontSize: 13, marginTop: 2 }}>{doc.supplierName || 'Officine France'}</div>
              )}
            </div>
            {detected.map(([label, value]) => (
              <div key={label} style={{ background: 'var(--color-neutral-900)', padding: '8px 10px' }}>
                <div style={{ fontSize: 10, letterSpacing: '.05em', textTransform: 'uppercase', color: 'var(--color-neutral-500)' }}>
                  {label === 'N° facture' && isOfficine ? 'N° facture · modifiable' : label}
                </div>
                {label === 'N° facture' && isOfficine ? (
                  // Lu par reconnaissance optique : un chiffre de ce n° se trompe
                  // facilement sur une photo, et il nomme les fichiers d'export
                  // et l'historique — corrigeable ici plutôt que figé.
                  <input
                    type="text"
                    value={doc.invoiceNumber || ''}
                    onChange={(e) => onUpdate({ invoiceNumber: e.target.value.replace(/\s/g, '') })}
                    title="Lu par reconnaissance optique — à comparer avec le BL"
                    className="num"
                    style={{
                      width: '100%',
                      marginTop: 2,
                      padding: 0,
                      border: 0,
                      borderBottom: '1px dashed var(--color-neutral-600)',
                      background: 'transparent',
                      color: 'var(--color-text)',
                      fontFamily: 'inherit',
                      fontSize: 13,
                    }}
                  />
                ) : (
                  <div className="num ell" style={{ fontSize: 13, marginTop: 2 }}>
                    {value}
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </FileCard>

      {pdfOk && (
        <>
          {/* Contrôle du total du BL — révèle une ligne manquée ou un prix mal
              lu qu'une relecture ligne à ligne pourrait ne pas voir. */}
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 24,
              marginTop: 16,
              padding: '12px 16px',
              border: '1px solid var(--color-divider)',
              borderLeft: `3px solid ${ecartSevere ? 'var(--color-error)' : 'var(--color-divider)'}`,
              background: 'var(--color-surface)',
              flexWrap: 'wrap',
            }}
          >
            <div style={{ flex: 'none' }}>
              <div style={kicker}>Contrôle · total du BL</div>
              <div className="num" style={{ fontSize: 13, marginTop: 3 }}>
                {fmtEur2(linesTotal)} € <span style={{ color: 'var(--color-neutral-500)', fontWeight: 400 }}>lus sur {doc.blProducts.length} ligne{doc.blProducts.length > 1 ? 's' : ''}</span>
              </div>
            </div>
            <div style={{ flex: 'none' }}>
              <label style={{ display: 'block', fontSize: 10, letterSpacing: '.05em', textTransform: 'uppercase', color: 'var(--color-neutral-500)', marginBottom: 3 }}>
                {totalIsRead ? 'Total facture — lu sur le BL' : 'Total facture — saisi à la main'}
              </label>
              <input
                type="text"
                inputMode="decimal"
                value={invoiceTotal}
                onChange={(e) => onUpdate({ typedTotal: e.target.value })}
                placeholder="ex. 889,73"
                className="num"
                style={{
                  width: 120,
                  padding: '5px 8px',
                  border: '1px solid var(--color-divider)',
                  background: 'var(--color-bg)',
                  color: 'var(--color-text)',
                  fontFamily: 'inherit',
                  fontSize: 13,
                  textAlign: 'right',
                }}
              />
            </div>
            {hasInvoiceTotal && (
              <div style={{ flex: 'none' }}>
                <div style={kicker}>Écart</div>
                <div className="num" style={{ fontSize: 15, fontWeight: 600, marginTop: 3, color: ecartSevere ? 'var(--color-error)' : 'var(--color-accent)' }}>
                  {ecart > 0 ? '+' : ''}{fmtEur2(ecart)} €
                </div>
              </div>
            )}
            {ecartSevere && (
              <div style={{ flex: 1, minWidth: 220, fontSize: 12, color: 'var(--color-error)', lineHeight: 1.5 }}>
                Une ligne manquée ou un prix mal lu fausserait tous les prix en aval — vérifiez avant de lancer le matching.
              </div>
            )}
          </div>

          <div style={{ border: '1px solid var(--color-divider)', background: 'var(--color-surface)', marginTop: 16 }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, padding: '10px 16px', background: 'var(--sticky-head)', borderBottom: '1px solid var(--color-divider)', flexWrap: 'wrap' }}>
              <div style={{ fontFamily: 'var(--font-heading)', fontSize: 13.5, fontWeight: 600 }}>
                Lignes lues sur le BL · {doc.blProducts.length}
              </div>
              <div style={{ fontSize: 11.5, color: 'var(--color-neutral-400)' }}>
                {signalCount > 0
                  ? `${signalCount} ligne${signalCount > 1 ? 's' : ''} signalée${signalCount > 1 ? 's' : ''} — corrigez ici, avant l'appariement`
                  : "Une quantité ou un prix mal lus se corrigent ici, avant l'appariement"}
              </div>
              <button
                onClick={() => setShowManualForm(v => !v)}
                style={{
                  padding: '6px 12px',
                  border: '1px solid var(--color-divider)',
                  background: 'transparent',
                  color: 'var(--color-neutral-300)',
                  fontFamily: 'inherit',
                  fontSize: 11.5,
                  cursor: 'pointer',
                }}
              >
                {showManualForm ? 'Fermer' : '+ Ajouter une ligne'}
              </button>
            </div>

            {showManualForm && (
              <div style={{ padding: '0 16px' }}>
                <ManualProductForm
                  onAdd={handleAddManual}
                  onCancel={() => setShowManualForm(false)}
                  medicielProducts={medicielProducts}
                />
              </div>
            )}

            <div
              style={{
                display: 'grid',
                gridTemplateColumns: LINES_GRID,
                gap: 10,
                padding: '7px 16px',
                fontSize: 10,
                letterSpacing: '.06em',
                textTransform: 'uppercase',
                color: 'var(--color-neutral-500)',
                borderBottom: '1px solid var(--color-divider)',
              }}
            >
              <div>#</div>
              <div>Désignation lue</div>
              <div>CIP</div>
              <div style={{ textAlign: 'right' }}>Cmd</div>
              <div style={{ textAlign: 'right' }}>Qté</div>
              <div style={{ textAlign: 'right' }}>PU €</div>
              <div style={{ textAlign: 'right' }}>Total €</div>
              <div>Signalement</div>
              <div />
            </div>

            <div style={{ maxHeight: 380, overflowY: 'auto' }}>
              {doc.blProducts.map((p, idx) => {
                const signal = signalement(p)
                return (
                  <div
                    key={idx}
                    style={{
                      display: 'grid',
                      gridTemplateColumns: LINES_GRID,
                      gap: 10,
                      alignItems: 'center',
                      padding: '6px 16px',
                      fontSize: 12.5,
                      borderBottom: '1px solid var(--color-divider)',
                      background: signal ? `color-mix(in srgb, ${signal.tone} 7%, transparent)` : 'transparent',
                      boxShadow: signal ? `inset 2px 0 0 ${signal.tone}` : 'none',
                    }}
                  >
                    <div className="num" style={{ color: 'var(--color-neutral-500)' }}>{String(idx + 1).padStart(2, '0')}</div>
                    <div className="ell">{p.designation}</div>
                    <div
                      className="num ell"
                      style={{ fontSize: 11, color: 'var(--color-neutral-400)' }}
                      title={p.cipUnverified ? "Clé de contrôle invalide : ce code est probablement mal lu — il ne sera pas mémorisé pour les prochains BL." : undefined}
                    >
                      {String(p.cip).startsWith('MANUAL') ? 'Saisie manuelle' : p.cip}{p.cipUnverified ? ' ?' : ''}
                    </div>
                    <div className="num" style={{ textAlign: 'right', color: 'var(--color-neutral-400)' }}>{p.qtyOrdered}</div>
                    <div style={{ textAlign: 'right' }}>
                      <input
                        type="number"
                        min="0"
                        key={`qty-${idx}`}
                        defaultValue={p.qtyDelivered}
                        onBlur={(e) => handleEditProduct(idx, 'qtyDelivered', parseInt(e.target.value, 10) || 0)}
                        title="Corriger la quantité si mal lue"
                        className="num"
                        style={{
                          width: '100%',
                          padding: '3px 6px',
                          textAlign: 'right',
                          background: 'var(--color-neutral-900)',
                          border: '1px solid var(--color-divider)',
                          color: 'var(--color-text)',
                          fontFamily: 'inherit',
                          fontSize: 12.5,
                        }}
                      />
                    </div>
                    <div style={{ textAlign: 'right' }}>
                      <input
                        type="number"
                        min="0"
                        step="0.0001"
                        // la valeur dans la clé : le champ réaffiche le prix réellement
                        // retenu (arrondi à 4 décimales) après une correction
                        key={`price-${idx}-${p.priceEur}`}
                        defaultValue={Number(p.priceEur || 0).toFixed(4)}
                        onBlur={(e) => handleEditProduct(idx, 'priceEur', roundPrice(e.target.value))}
                        title="Corriger le prix d'achat si mal lu"
                        className="num"
                        style={{
                          width: '100%',
                          padding: '3px 6px',
                          textAlign: 'right',
                          background: 'var(--color-neutral-900)',
                          border: '1px solid var(--color-divider)',
                          color: 'var(--color-text)',
                          fontFamily: 'inherit',
                          fontSize: 12.5,
                        }}
                      />
                    </div>
                    <div className="num" style={{ textAlign: 'right', color: 'var(--color-neutral-300)' }}>
                      {fmtEur2(p.qtyDelivered * p.priceEur)}
                    </div>
                    <div className="ell" title={signal?.text} style={{ fontSize: 11.5, color: signal ? signal.tone : 'var(--color-neutral-600)' }}>
                      {signal ? signal.text : '—'}
                    </div>
                    <div>
                      {p.etat === 'MANUAL' && (
                        <button
                          onClick={() => handleRemoveProduct(idx)}
                          title="Supprimer"
                          style={{
                            width: 22,
                            height: 22,
                            border: '1px solid var(--color-divider)',
                            background: 'transparent',
                            color: 'var(--color-neutral-400)',
                            fontFamily: 'inherit',
                            fontSize: 13,
                            lineHeight: 1,
                            cursor: 'pointer',
                          }}
                        >
                          ×
                        </button>
                      )}
                    </div>
                  </div>
                )
              })}
            </div>
          </div>
        </>
      )}
    </div>
  )
}

export default function Step1Import({ data, onUpdate, onNext }) {
  const [excelLoading, setExcelLoading] = useState(false)
  const [orderLoading, setOrderLoading] = useState(false)
  const [errors, setErrors] = useState({})
  const source = data.source
  const blDocuments = data.blDocuments

  // Changer de source vide les BL chargés : recliquer sur la source déjà
  // choisie ne fait rien, et en changer alors que des lignes sont lues (un scan
  // et ses corrections) se demande d'abord.
  const [pendingSource, setPendingSource] = useState(null)

  const applySource = useCallback((newSource) => {
    onUpdate({
      source: newSource,
      blDocuments: [makeEmptyDocument(nextDocumentId(blDocuments))],
    })
    setPendingSource(null)
  }, [blDocuments, onUpdate])

  const handleSourceChange = useCallback((newSource) => {
    if (newSource === source) return
    if (blDocuments.some((d) => d.blProducts?.length > 0)) setPendingSource(newSource)
    else applySource(newSource)
  }, [source, blDocuments, applySource])

  // Formes fonctionnelles (voir App.updateImportData) : un scan qui se termine
  // 30 s plus tard ne doit pas écraser, avec la liste de documents qu'il avait
  // en main au départ, un BL ajouté ou un n° de facture corrigé entre-temps.
  const updateDocument = useCallback((docId, patch) => {
    onUpdate((d) => ({ blDocuments: d.blDocuments.map((doc) => (doc.id === docId ? { ...doc, ...patch } : doc)) }))
  }, [onUpdate])

  const handleAddDocument = useCallback(() => {
    const id = nextDocumentId(blDocuments)
    onUpdate((d) => ({ blDocuments: [...d.blDocuments, makeEmptyDocument(id)] }))
  }, [blDocuments, onUpdate])

  const handleRemoveDocument = useCallback((docId) => {
    onUpdate((d) => (d.blDocuments.length <= 1 ? {} : { blDocuments: d.blDocuments.filter((doc) => doc.id !== docId) }))
  }, [onUpdate])

  const handleOrder = useCallback(async (file) => {
    if (!file) return
    setErrors(e => ({ ...e, order: null }))
    setOrderLoading(true)
    try {
      // orderParser.js embarque pdfjs-dist ET xlsx (les deux formats de BC) —
      // le BC est facultatif, pas la peine de charger ça sans qu'on en dépose un.
      const { parseOrderFile } = await import('../utils/orderParser.js')
      const result = await parseOrderFile(file)
      onUpdate({ orderFile: file, orderLines: result.lines, bcOrderNumber: result.orderNumber, bcOrderDate: result.orderDate })
    } catch (err) {
      setErrors(e => ({ ...e, order: err.message }))
    }
    setOrderLoading(false)
  }, [onUpdate])

  const handleExcel = useCallback(async (file) => {
    if (!file) return
    if (!file.name.match(/\.xlsx?$/i)) {
      setErrors(e => ({ ...e, excel: 'Veuillez sélectionner un fichier Excel (.xlsx).' }))
      return
    }
    setErrors(e => ({ ...e, excel: null }))
    setExcelLoading(true)
    try {
      const { parseMedicielExcel } = await import('../utils/excelParser.js')
      const products = await parseMedicielExcel(file)
      if (!products.length) {
        setErrors(e => ({ ...e, excel: 'Aucun produit trouvé. Vérifiez que les en-têtes sont à la ligne 8.' }))
        setExcelLoading(false)
        return
      }
      onUpdate({ excelFile: file, medicielProducts: products })
    } catch (err) {
      setErrors(e => ({ ...e, excel: `Erreur de lecture Excel : ${err.message}` }))
    }
    setExcelLoading(false)
  }, [onUpdate])

  const pdfOk = blDocuments.length > 0 && blDocuments.every((d) => d.blProducts?.length > 0)
  const excelOk = data.medicielProducts?.length > 0 && !errors.excel
  const canProceed = pdfOk && excelOk

  return (
    <div>
      {pendingSource && (
        <ConfirmDialog
          title="Changer de source ?"
          safeLabel="Garder mes fichiers"
          dangerLabel="Changer de source"
          onClose={() => setPendingSource(null)}
          onDanger={() => applySource(pendingSource)}
        >
          Les bons de livraison déjà chargés et leurs corrections seront effacés.
        </ConfirmDialog>
      )}

      <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 16, flexWrap: 'wrap' }}>
        <span style={{ fontSize: 12.5, color: 'var(--color-neutral-300)' }}>Source du bon de livraison :</span>
        <div style={{ display: 'flex', gap: 1, padding: 1, background: 'var(--color-neutral-900)', border: '1px solid var(--color-divider)' }}>
          {SOURCES.map(s => {
            const on = source === s.key
            return (
              <button
                key={s.key}
                onClick={() => handleSourceChange(s.key)}
                title={s.hint}
                style={{
                  padding: '7px 14px',
                  border: 0,
                  background: on ? 'var(--color-accent-800)' : 'transparent',
                  color: on ? 'var(--color-accent-100)' : 'var(--color-neutral-400)',
                  fontFamily: 'inherit',
                  fontSize: 12.5,
                  fontWeight: 500,
                  cursor: 'pointer',
                }}
              >
                {s.label}
              </button>
            )
          })}
        </div>
        {source && (
          <span style={{ fontSize: 11.5, color: 'var(--color-neutral-500)' }}>
            {SOURCES.find(s => s.key === source)?.hint}
          </span>
        )}
      </div>

      {!source ? (
        <div style={{ border: '1px solid var(--color-divider)', background: 'var(--color-surface)', padding: '48px 24px', textAlign: 'center' }}>
          <div style={{ fontFamily: 'var(--font-heading)', fontSize: 17, fontWeight: 600 }}>Choisissez d'abord la source</div>
          <div style={{ fontSize: 13, color: 'var(--color-neutral-400)', marginTop: 6 }}>
            La lecture d'un PDF natif et celle d'un scan ne suivent pas le même chemin.
          </div>
        </div>
      ) : (
        <>
          <div style={{ ...kicker, marginBottom: 8 }}>
            Bons de livraison{blDocuments.length > 1 ? ` · ${blDocuments.length}` : ''}
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 20 }}>
            {blDocuments.map((doc, i) => (
              <BlDocumentCard
                // La source dans la clé : changer de source repart de zéro, y
                // compris l'état local de la carte (erreur périmée, lecture en
                // cours qui atterrirait dans l'autre source) — les ids de
                // document repartent à 1 à chaque changement de source.
                key={`${source}-${doc.id}`}
                doc={doc}
                index={i}
                total={blDocuments.length}
                source={source}
                medicielProducts={data.medicielProducts}
                onUpdate={(patch) => updateDocument(doc.id, patch)}
                onRemove={() => handleRemoveDocument(doc.id)}
                canRemove={blDocuments.length > 1}
              />
            ))}
          </div>

          <button
            onClick={handleAddDocument}
            style={{
              display: 'block',
              width: '100%',
              marginTop: 12,
              padding: '10px 16px',
              border: '1px dashed var(--color-divider)',
              background: 'transparent',
              color: 'var(--color-neutral-400)',
              fontFamily: 'inherit',
              fontSize: 12.5,
              cursor: 'pointer',
              textAlign: 'center',
            }}
          >
            + Ajouter un BL — même livraison, mêmes frais partagés
          </button>

          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 16, marginTop: 16 }}>
            <FileCard
              title="Base Médiciel — XLSX"
              kind="XLS"
              kindTone="var(--color-accent)"
              accept=".xlsx,.xls"
              loading={excelLoading}
              loadingLabel="Lecture de la base…"
              file={data.excelFile}
              count={data.medicielProducts?.length || 0}
              countLabel="références"
              error={errors.excel}
              onFile={handleExcel}
            >
              <div style={{ marginTop: 12, padding: 10, background: 'var(--color-neutral-900)', border: '1px solid var(--color-divider)', fontSize: 12.5, color: 'var(--color-neutral-300)', lineHeight: 1.5 }}>
                Export <strong style={{ color: 'var(--color-text)' }}>État du stock</strong> de Médiciel, en-têtes à la ligne 8.
                Les produits déjà appariés lors des BL précédents seront reconnus automatiquement.
              </div>
            </FileCard>

            <FileCard
              title="Bon de commande — optionnel"
              kind="BC"
              kindTone="var(--color-warn)"
              accept=".pdf,.xlsx,.xls"
              loading={orderLoading}
              loadingLabel="Lecture du bon de commande…"
              file={data.orderFile}
              count={data.orderLines?.length || 0}
              countLabel="lignes commandées"
              error={errors.order}
              onFile={handleOrder}
            >
              <div style={{ marginTop: 12, padding: 10, background: 'var(--color-neutral-900)', border: '1px solid var(--color-divider)', fontSize: 12.5, color: 'var(--color-neutral-300)', lineHeight: 1.5 }}>
                {data.orderLines?.length
                  ? `Commande ${data.bcOrderNumber ? `N° ${data.bcOrderNumber} ` : ''}${data.bcOrderDate ? `du ${data.bcOrderDate}` : ''} — sert à faire ressortir les ruptures (commandé mais pas livré) sur cette livraison.`
                  : "Le document envoyé au fournisseur avant cette livraison. Sans lui, l'appli ne sait pas distinguer une rupture d'une simple substitution."}
              </div>
            </FileCard>
          </div>

          <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: 18 }}>
            <button
              onClick={onNext}
              disabled={!canProceed}
              style={{
                padding: '11px 24px',
                border: `1px solid ${canProceed ? 'var(--color-accent)' : 'var(--color-divider)'}`,
                background: canProceed ? 'var(--color-accent-800)' : 'transparent',
                color: canProceed ? 'var(--color-accent-100)' : 'var(--color-neutral-600)',
                fontFamily: 'inherit',
                fontSize: 13.5,
                fontWeight: 600,
                cursor: canProceed ? 'pointer' : 'not-allowed',
              }}
            >
              {canProceed ? 'Lancer le matching →' : blDocuments.length > 1 ? 'Chargez tous les BL et la base Médiciel' : 'Chargez les deux fichiers'}
            </button>
          </div>
        </>
      )}
    </div>
  )
}
