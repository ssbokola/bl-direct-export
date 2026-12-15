import { useCallback, useEffect, useMemo, useState } from 'react'
import { CommandPalette } from './CommandPalette'
import { usePaletteShortcut } from '../usePaletteShortcut'
import { ExportScreen } from './ExportScreen'
import { HomeScreen } from './HomeScreen'
import { fmtEur, fmtF } from '../blConstants'
import { useBlWorkspace } from '../useBlWorkspace'
import { downloadExport } from '../workspaceAdapters.js'
import { writeBlFacts } from '../utils/supplierStats.js'
import { buildRuptureList, downloadRuptureExcel, downloadRupturePdf } from '../utils/ruptureExport.js'
import { AutoAcceptBanner, ResumeBanner, StepHint } from '../uxAdditions.jsx'
import { useAwayDetection } from '../useAwayDetection.js'
import { scrollToRow } from '../scrollToRow.js'
import { DecisionPanel, ErrorBanner, RowSearch, SideRail, WorkHeader } from './Workspace'
import { WorkRow, WorkTable } from './WorkTable'
import { ReclamationsAtDelivery, ReclamationsBanner } from './ReclamationsAtDelivery'
import { buildSearchIndex, searchMediciel } from '../utils/matching.js'

/**
 * Une session de BL en cours : porte `useBlWorkspace` une seule fois pour
 * tout son cycle de vie, et bascule en interne entre "accueil" (onglet
 * Reprendre, avec les vrais chiffres de `ws`) et "plan de travail" (rail +
 * table), plus l'export plein écran dès que ws.step atteint 5.
 *
 * C'est ce qui permet à "Reprendre" de retrouver le BL exactement où
 * l'utilisateur l'a laissé : cliquer sur "Accueil" depuis le rail ne
 * démonte pas ce composant, il change juste sa vue interne. Le seul moyen
 * de perdre l'état est de VRAIMENT quitter la session — terminer l'export
 * (onFullExit) ou repartir sur l'import (onExitToImport), tous deux gérés
 * par App.jsx qui démonte alors ce composant (ou change sa `key`).
 */
export default function BlSession({
  lines,
  medicielProducts,
  orderLines,
  supplierName,
  supplierSource,
  blDocuments,
  history,
  compare,
  onToggleCompare,
  onClearCompare,
  onOpenArchive,
  onExitToImport,
  onFullExit,
}) {
  const ws = useBlWorkspace(lines)
  const [innerScreen, setInnerScreen] = useState('work')
  const [query, setQuery] = useState('')
  const [paletteOpen, setPaletteOpen] = useState(false)
  const [firstRow, setFirstRow] = useState(0)
  const [downloaded, setDownloaded] = useState({})
  // Réclamations fournisseur (étape 2 du suivi) : le panneau s'ouvre PAR-DESSUS
  // le plan de travail, sans jamais changer d'écran dans App.jsx (ce qui
  // démonterait cette session et perdrait le travail). `claimsTick` change
  // quand le panneau a enregistré quelque chose : le bandeau relit alors ses
  // chiffres (refreshKey), sans être remonté, pour garder le focus clavier.
  const [claimsOpen, setClaimsOpen] = useState(false)
  const [claimsTick, setClaimsTick] = useState(0)
  // ⌘K coupé tant que le panneau des réclamations est ouvert (il est modal) :
  // sinon la palette s'ouvrirait derrière lui, et un Entrée sur le bouton du
  // bandeau à sa fermeture pourrait lancer « Import des fichiers » (session perdue).
  usePaletteShortcut(setPaletteOpen, !claimsOpen)
  const { away, dismiss: dismissAway } = useAwayDetection(ws.step === 2)

  // Navigation ↑↓/Entrée sur la ligne sélectionnée, à l'étape Matching —
  // reprise de l'ancien Step2Matching, perdue de vue pendant la refonte de
  // l'UI. Ignorée quand le clavier sert à autre chose (un champ de saisie).
  useEffect(() => {
    if (ws.step !== 2) return undefined
    const onKey = (e) => {
      // Le panneau des réclamations (et sa fenêtre de mise en stock) est modal :
      // ses touches ne servent pas à la ligne sélectionnée du plan de travail,
      // même si une des fenêtres oubliait d'arrêter la propagation.
      if (claimsOpen) return
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) {
        if (e.key === 'Escape') ws.setExpanded(null)
        return
      }
      // Entrée sur le bouton du bandeau des réclamations : c'est son clic, pas
      // l'ouverture de la recherche de la ligne sélectionnée.
      if (e.key === 'Enter' && e.target instanceof HTMLElement && e.target.closest('[data-claims-open]')) return
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault()
        const pos = ws.visible.findIndex((l) => l.idx === ws.selected)
        const delta = e.key === 'ArrowDown' ? 1 : -1
        const nextPos = Math.max(0, Math.min(ws.visible.length - 1, (pos === -1 ? 0 : pos) + delta))
        ws.setSelected(ws.visible[nextPos]?.idx ?? null)
        ws.setExpanded(null)
      } else if (e.key === 'Enter') {
        if (ws.selected === null) return
        e.preventDefault()
        setQuery('')
        ws.setExpanded((x) => (x === ws.selected ? null : ws.selected))
      } else if (e.key === 'Escape') {
        ws.setExpanded(null)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [ws, claimsOpen])

  const fuse = useMemo(
    () => (medicielProducts?.length ? buildSearchIndex(medicielProducts) : null),
    [medicielProducts],
  )

  const results = useMemo(() => {
    if (!fuse || query.trim().length < 2) return []
    return searchMediciel(fuse, query, 6).map((r) => ({
      label: r.item.produit,
      code: r.item.code,
      stock: r.item.stockTotal,
      pvActuel: r.item.prixVenteTTC || 0,
      tva: r.item.tva || '',
      score: r.score,
    }))
  }, [fuse, query])

  const pending = useMemo(
    () => ({
      all: ws.lines.filter((l) => l.status === 'warning' || l.status === 'error'),
      onPick: (idx) => {
        ws.setSelected(idx)
        ws.setExpanded(idx)
        ws.setFilter('all')
        setQuery('')
      },
    }),
    [ws],
  )

  // La décision courante du panneau : la ligne sélectionnée si elle est
  // encore en attente, sinon la première de la file — mêmes règles que
  // effectiveSelected dans useBlWorkspace, pour la même raison (ne jamais
  // agir sur une ligne qui vient de sortir de la vue).
  const currentPendingIdx = pending.all.find((l) => l.idx === ws.selected)?.idx ?? pending.all[0]?.idx ?? null

  const commands = useMemo(() => {
    const line = ws.lines.find((l) => l.idx === ws.selected)
    const cmds = [
      { label: 'Import des fichiers', hint: 'revenir en arrière', run: onExitToImport },
      { label: 'Matching produits', hint: 'étape 2', run: () => { setInnerScreen('work'); ws.go(2) } },
      { label: 'Conversion des prix', hint: 'étape 3', run: () => { setInnerScreen('work'); ws.go(3) } },
      { label: 'Validation des prix', hint: 'étape 4', run: () => { setInnerScreen('work'); ws.go(4) } },
      { label: 'Export Médiciel', hint: 'étape 5', run: () => { setInnerScreen('work'); ws.go(5) } },
      { label: 'Accueil', hint: 'quitter le plan de travail', run: () => setInnerScreen('home') },
      { label: 'Filtrer : lignes à vérifier', hint: 'matching', run: () => ws.setFilter('warning') },
      { label: 'Filtrer : sans correspondance', hint: 'matching', run: () => ws.setFilter('error') },
      { label: 'Filtrer : tout', hint: 'matching', run: () => ws.setFilter('all') },
    ]
    if (ws.autoCount > 0) {
      cmds.push({
        label: `Accepter les ${ws.autoCount} appariements`,
        hint: 'matching',
        run: ws.acceptAuto,
      })
    }
    if (line) {
      cmds.push({
        label: `Exclure : ${line.label}`,
        hint: 'non référencé en officine',
        run: () => ws.exclude(line.idx, 'Non référencé en officine'),
      })
      if (line.status === 'warning') {
        cmds.push({ label: `Confirmer : ${line.label}`, hint: 'accepter la proposition', run: () => ws.confirm(line.idx) })
      }
      if (line.status === 'excluded') {
        cmds.push({ label: `Rétablir : ${line.label}`, hint: "annuler l'exclusion", run: () => ws.restore(line.idx) })
      }
    }
    cmds.push(
      { label: 'Taux : +5 F', hint: 'conversion', run: () => ws.setTaux((t) => (t ?? ws.tauxLast) + 5) },
      { label: 'Taux : −5 F', hint: 'conversion', run: () => ws.setTaux((t) => Math.max(1, (t ?? ws.tauxLast) - 5)) },
      { label: 'Coefficient : +0,02', hint: 'validation', run: () => ws.setCoefficient((c) => Math.round((c + 0.02) * 100) / 100) },
      { label: 'Coefficient : −0,02', hint: 'validation', run: () => ws.setCoefficient((c) => Math.round((c - 0.02) * 100) / 100) },
    )
    return cmds
  }, [ws, onExitToImport])

  const exportRows = useMemo(
    () =>
      ws.priced.map((p) => ({
        idx: p.idx,
        blDocId: p.blDocId,
        code: p.code,
        produit: p.med,
        cmd: p.qtyOrdered,
        livre: p.qty,
        // Le fichier Médiciel attend un coût complet (PRT), pas le PA seul —
        // comportement inchangé depuis avant la distinction PA/PRT, où "pa"
        // désignait déjà cette valeur.
        pa: p.prt,
        pv: ws.pvOf(p),
        tva: p.tva,
      })),
    [ws],
  )

  // Chaîne jointe pour l'AFFICHAGE seul (recap, méta des ruptures, résumé
  // d'historique local) — jamais réinjectée dans Supabase : buildBlFacts,
  // plus bas, résout la vraie référence par ligne via blDocId.
  const joinRefs = (values) => {
    const uniq = [...new Set(values.filter(Boolean))]
    return uniq.length ? uniq.join(' + ') : 'SANS-REF'
  }
  const combinedBlReference = useMemo(
    () => joinRefs(blDocuments.map((d) => d.invoiceNumber || d.blNumber)),
    [blDocuments],
  )
  const combinedOrderNumber = useMemo(
    () => joinRefs(blDocuments.map((d) => d.orderNumber)),
    [blDocuments],
  )

  // Un fichier XLSX par BL d'origine — les prix/frais sont calculés ensemble
  // (partagés, voir fraisPostes/fraisTotal dans useBlWorkspace.js) mais
  // chaque BL garde son propre fichier, comme s'il avait été traité seul.
  // Une ligne sans blDocId (ajoutée à la main pendant le Matching — voir
  // addManual dans useBlWorkspace.js, jamais rattachée à un document
  // d'origine) part dans le fichier du premier BL plutôt que d'être perdue.
  const exportFiles = useMemo(
    () =>
      blDocuments.map((doc, i) => {
        const rows = exportRows.filter((r) => (r.blDocId ?? blDocuments[0].id) === doc.id)
        const ref = doc.invoiceNumber || doc.blNumber || 'SANS-REF'
        return {
          id: doc.id,
          label: blDocuments.length > 1 ? `BL ${i + 1}` : null,
          filename: `FACTURE-YOP-${ref}.xlsx`,
          fileMeta: `${rows.reduce((a, r) => a + r.livre, 0)} unités · ${fmtF(rows.reduce((a, r) => a + r.pa * r.livre, 0))} F de coût de revient`,
          rows,
          invoiceNumber: doc.invoiceNumber,
          orderNumber: doc.orderNumber,
        }
      }),
    [blDocuments, exportRows],
  )

  // Désignation + quantité manquante, sans prix — pour relancer le
  // fournisseur ou repasser commande ailleurs. Disponible dès la fin du
  // Matching (ws.lines porte déjà hasOrderDoc/enRupture/qtyCommandee), pas
  // besoin d'attendre la conversion des prix. Reste combiné pour toute la
  // livraison — voir ruptureExport.js, une ligne de BC absente n'a par
  // nature aucun blDocId auquel l'attribuer.
  const ruptureRows = useMemo(() => buildRuptureList(ws.lines, orderLines), [ws.lines, orderLines])
  const ruptureMeta = useMemo(
    () => ({ supplierName, blReference: combinedBlReference }),
    [supplierName, combinedBlReference],
  )
  const ruptureFilenameBase = `RUPTURES-${combinedBlReference}`
  const handleDownloadRuptureExcel = useCallback(
    () => downloadRuptureExcel(ruptureRows, ruptureMeta, `${ruptureFilenameBase}.xlsx`),
    [ruptureRows, ruptureMeta, ruptureFilenameBase],
  )
  const handleDownloadRupturePdf = useCallback(
    () => downloadRupturePdf(ruptureRows, ruptureMeta, `${ruptureFilenameBase}.pdf`),
    [ruptureRows, ruptureMeta, ruptureFilenameBase],
  )

  const buildRecap = useCallback(
    () => [
      { label: 'Fournisseur', value: supplierName },
      { label: 'N° commande', value: combinedOrderNumber === 'SANS-REF' ? '—' : combinedOrderNumber },
      { label: 'Lignes exportées', value: String(exportRows.length) },
      { label: 'Montant BL', value: fmtEur(ws.totals.totalEur) },
      { label: 'Total PA', value: `${fmtF(ws.totals.totalPA)} F` },
      { label: 'Total PRT', value: `${fmtF(ws.totals.totalPRT)} F` },
      { label: 'Total vente', value: `${fmtF(ws.totals.totalPV)} F` },
      { label: 'Marge globale', value: `${ws.totals.marge.toFixed(1)} %` },
      { label: 'Taux · coeff', value: `${fmtF(ws.taux)} · ×${ws.coefficient.toFixed(2).replace('.', ',')}` },
    ],
    [supplierName, combinedOrderNumber, exportRows.length, ws.totals, ws.taux, ws.coefficient],
  )

  // Une ligne par produit livré, pas un résumé — voir supplierStats.js. Le
  // même point que la ligne d'historique locale : la fin de l'export, seul
  // moment où prix, rupture et fournisseur sont tous confirmés.
  //
  // bl_reference DOIT être résolu par ligne via blDocId, jamais une chaîne
  // jointe : supplier_reliability (supabase-setup-bl-lines.sql) fait
  // count(distinct bl_reference) as nb_bl — une chaîne jointe compterait une
  // session à 2 BL comme une seule livraison, faussant durablement le
  // rapport fournisseurs.
  const buildBlFacts = useCallback(
    () => {
      const docById = new Map(blDocuments.map((d) => [d.id, d]))
      const fallbackDoc = blDocuments[0]
      return ws.priced.map((p) => {
        const doc = docById.get(p.blDocId) || fallbackDoc
        return {
          bl_reference: doc?.invoiceNumber || doc?.blNumber || 'SANS-REF',
          supplier_name: supplierName,
          supplier_source: supplierSource || null,
          order_number: doc?.orderNumber || null,
          cip: p.cip,
          code_mediciel: p.code,
          designation: p.med || p.label,
          qty_commandee: p.qtyCommandee,
          qty_livree: p.qty,
          has_order_doc: p.hasOrderDoc,
          en_rupture: p.enRupture,
          taux_rupture_pct: p.tauxRupturePct || null,
          prix_achat_eur: p.eur,
          prix_achat_fcfa: p.pa,
          prix_revient_fcfa: p.prt,
          prix_vente_fcfa: ws.pvOf(p),
          taux_change: ws.taux,
        }
      })
    },
    [ws, blDocuments, supplierName, supplierSource],
  )

  // — L'export prend tout l'écran dès qu'on l'atteint, quel que soit l'onglet interne.
  if (ws.step === 5) {
    const excludedLines = ws.lines.filter((l) => l.status === 'excluded')
    return (
      <ExportScreen
        bl={{ taux: ws.taux, coeff: ws.coefficient }}
        rows={exportRows}
        excluded={excludedLines}
        recap={buildRecap()}
        files={exportFiles.map((f) => ({
          ...f,
          downloaded: Boolean(downloaded[f.id]),
          onDownload: async () => {
            await downloadExport(f.rows, f.invoiceNumber, f.orderNumber, f.filename)
            setDownloaded((d) => ({ ...d, [f.id]: true }))
          },
        }))}
        ruptureCount={ruptureRows.length}
        onDownloadRuptureExcel={handleDownloadRuptureExcel}
        onDownloadRupturePdf={handleDownloadRupturePdf}
        onBack={() => ws.go(4)}
        onFinish={() => {
          writeBlFacts(buildBlFacts())
          onFullExit({
            supplier: supplierName,
            facture: combinedBlReference,
            lignes: ws.lines.length,
            exclues: excludedLines.length,
            eur: ws.totals.totalEur,
            pa: ws.totals.totalPRT,
            pv: ws.totals.totalPV,
            taux: ws.taux,
            coeff: ws.coefficient,
          })
        }}
      />
    )
  }

  if (innerScreen === 'home') {
    return (
      <HomeScreen
        current={{
          supplier: supplierName,
          facture: combinedBlReference,
          lignes: ws.lines.length,
          resolved: ws.resolved,
          stepLabel: ws.step === 2 ? 'Matching' : ws.step === 3 ? 'Conversion' : 'Validation',
          eur: ws.totals.totalEur,
        }}
        onResume={() => setInnerScreen('work')}
        onStart={onExitToImport}
        history={history}
        compare={compare}
        onToggleCompare={onToggleCompare}
        onClearCompare={onClearCompare}
        onOpenArchive={onOpenArchive}
      />
    )
  }

  return (
    <div style={{ display: 'grid', gridTemplateColumns: '312px minmax(0,1fr)', height: '100vh' }}>
      <SideRail
        ws={ws}
        onHome={() => setInnerScreen('home')}
        onExitToImport={onExitToImport}
        onOpenPalette={() => setPaletteOpen(true)}
        pending={pending}
      />

      <div style={{ display: 'flex', flexDirection: 'column', minWidth: 0, minHeight: 0 }}>
        <WorkHeader
          ws={ws}
          onExitToImport={onExitToImport}
          ruptureCount={ruptureRows.length}
          onDownloadRuptureExcel={handleDownloadRuptureExcel}
          onDownloadRupturePdf={handleDownloadRupturePdf}
        />

        <WorkTable
          paLive={ws.paLive}
          pvLive={ws.pvLive}
          firstVisible={`ligne ${String(Math.min(firstRow + 1, ws.lines.length)).padStart(3, '0')}`}
          onScroll={(e) => {
            const row = Math.floor(e.target.scrollTop / 42)
            if (row !== firstRow) setFirstRow(row)
          }}
          footer={ws.step === 2 && <AutoAcceptBanner count={ws.autoCount} onAccept={ws.acceptAuto} />}
          rows={ws.visible.map((line) => {
            const priced = ws.priced.find((p) => p.idx === line.idx)
            return (
              <WorkRow
                key={line.idx}
                line={line}
                step={ws.step}
                paLive={ws.paLive}
                pvLive={ws.pvLive}
                isSelected={line.idx === ws.selected && ws.step === 2}
                isExpanded={ws.expanded === line.idx}
                priced={priced}
                pv={priced ? ws.pvOf(priced) : 0}
                overridden={ws.overrides[line.idx] !== undefined}
                onSelect={() => ws.setSelected(line.idx)}
                onPv={(v) => ws.setPv(line.idx, v)}
                onRestore={() => ws.restore(line.idx)}
                onConfirm={() => ws.confirm(line.idx)}
                onToggleSearch={() => {
                  ws.setSelected(line.idx)
                  ws.setExpanded(ws.expanded === line.idx ? null : line.idx)
                  setQuery('')
                }}
              >
                {ws.expanded === line.idx && (
                  <RowSearch
                    query={query}
                    onQuery={setQuery}
                    results={results}
                    onPick={(c) => ws.pick(line.idx, c)}
                    onExclude={(motif) => ws.exclude(line.idx, motif)}
                    onClose={() => ws.setExpanded(null)}
                  />
                )}
              </WorkRow>
            )
          })}
        >
          <StepHint step={ws.step} />
          <ReclamationsBanner
            refreshKey={claimsTick}
            supplierName={supplierName}
            lines={ws.lines}
            blDocuments={blDocuments}
            onOpen={() => setClaimsOpen(true)}
          />
          {ws.step === 2 && (
            <DecisionPanel
              pending={pending.all}
              activeIdx={currentPendingIdx}
              onJump={(idx) => { ws.setSelected(idx); ws.setExpanded(null) }}
              onConfirm={() => ws.confirm(currentPendingIdx)}
              onSearch={() => {
                ws.setSelected(currentPendingIdx)
                ws.setExpanded(currentPendingIdx)
                setQuery('')
                scrollToRow(currentPendingIdx)
              }}
              onExclude={(motif) => ws.exclude(currentPendingIdx, motif)}
            />
          )}
          <ResumeBanner
            shown={away && ws.step === 2 && ws.remaining > 0 && ws.selected !== null}
            lineNumber={ws.selected + 1}
            remaining={ws.remaining}
            onGo={() => { scrollToRow(ws.selected); dismissAway() }}
            onDismiss={dismissAway}
          />
          <ErrorBanner error={ws.error} onAction={() => ws.setError(null)} onDismiss={() => ws.setError(null)} />
          {ws.step === 2 && <AutoAcceptBanner count={ws.autoCount} onAccept={ws.acceptAuto} />}
        </WorkTable>
      </div>

      {paletteOpen && <CommandPalette onClose={() => setPaletteOpen(false)} commands={commands} />}
      {claimsOpen && (
        <ReclamationsAtDelivery
          supplierName={supplierName}
          lines={ws.lines}
          blDocuments={blDocuments}
          medicielProducts={medicielProducts}
          // Taux de la saisie en cours, sinon le dernier taux connu : sert à
          // dire « ≈ 3 150 F » pour les montants à déduire (jamais à écrire en base).
          taux={ws.taux ?? ws.tauxLast ?? null}
          onClose={(saved) => {
            setClaimsOpen(false)
            if (saved) setClaimsTick((t) => t + 1)
          }}
        />
      )}
    </div>
  )
}
