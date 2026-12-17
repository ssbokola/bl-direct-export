import { useCallback, useEffect, useState } from 'react'
import BlSession from './components/BlSession.jsx'
import { ArchiveScreen } from './components/ExportScreen.jsx'
import { HomeScreen } from './components/HomeScreen.jsx'
import ImportScreen from './components/ImportScreen.jsx'
import { OrderEstimate } from './components/OrderEstimate.jsx'
import { Reclamations } from './components/Reclamations.jsx'
import { makeEmptyDocument } from './blDocument.js'
import { SupplierReliability } from './components/SupplierReliability.jsx'
import { fmtF } from './blConstants.js'
import { addHistoryEntry, loadHistory } from './utils/history.js'
import { buildWorkspaceLines } from './workspaceAdapters.js'
import { useSupabaseHealth } from './useSupabaseHealth.js'
import { SupabaseStatusBanner } from './uxAdditions.jsx'

function makeInitialImportData() {
  return {
    excelFile: null,
    orderFile: null,
    medicielProducts: [],
    orderLines: null,
    bcOrderNumber: '',
    bcOrderDate: '',
    source: '',
    blDocuments: [makeEmptyDocument(1)],
  }
}

/**
 * L'assemblage racine : accueil (sans BL en cours), import (Step1Import,
 * inchangé), puis une session de BL (BlSession, qui porte tout le plan de
 * travail y compris son propre onglet "accueil" — voir BlSession.jsx).
 *
 * Remise à zéro entre deux BL : `workData` repasse à `null` et `sessionId`
 * est incrémenté à chaque nouvel import complété ET à chaque fin d'export
 * — `key={sessionId}` sur <BlSession> force alors un remontage complet, donc
 * une réinitialisation complète de useBlWorkspace, sans état résiduel du BL
 * précédent (le bug corrigé le 06/09/2026, ici assuré structurellement par
 * React plutôt que par un resetBl() à maintenir à la main).
 */
export default function App() {
  const [screen, setScreen] = useState('landing') // 'landing' | 'import' | 'bl' | 'archive' | 'suppliers' | 'estimate' | 'reclamations'
  const [importData, setImportData] = useState(makeInitialImportData)
  const [workData, setWorkData] = useState(null)
  const [sessionId, setSessionId] = useState(0)
  const [history, setHistory] = useState(loadHistory)
  const [viewing, setViewing] = useState(null)
  const [compare, setCompare] = useState([])
  const supabaseStatus = useSupabaseHealth()
  const [bannerDismissed, setBannerDismissed] = useState(false)

  // `patch` : un objet à fusionner, ou une fonction (données courantes) => objet.
  // La forme fonction évite qu'une lecture OCR longue (30 s et plus) qui se
  // termine écrase, avec une copie périmée de `blDocuments`, ce qui a changé
  // entre-temps (BL ajouté, n° de facture corrigé à la main…).
  const updateImportData = useCallback(
    (patch) => setImportData((d) => ({ ...d, ...(typeof patch === 'function' ? patch(d) : patch) })),
    [],
  )

  // Abandonner un BL (déjà confirmé par la session) : tout repart de zéro.
  const goToImport = useCallback(() => {
    setImportData(makeInitialImportData())
    setWorkData(null)
    setScreen('import')
  }, [])

  // Depuis l'accueil, on revient à l'import tel qu'on l'avait laissé : les
  // fichiers déjà lus et les corrections ne sont pas à refaire.
  const openImport = useCallback(() => setScreen('import'), [])

  // Fermer l'onglet ou recharger la page effacerait un BL lu ou en cours : le
  // navigateur demande alors confirmation.
  const workInProgress = workData !== null || importData.blDocuments.some((d) => d.blProducts?.length > 0)
  useEffect(() => {
    if (!workInProgress) return undefined
    const warn = (e) => {
      e.preventDefault()
      e.returnValue = ''
    }
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [workInProgress])

  const beginMatching = useCallback(async () => {
    const lines = await buildWorkspaceLines(importData.blDocuments, importData.medicielProducts, importData.orderLines)
    // Une seule livraison, un seul fournisseur (hypothèse actée pour le
    // multi-BL) — supplierName/supplierSource restent scalaires, dérivés du
    // premier document et de la source globale.
    setWorkData({
      lines,
      medicielProducts: importData.medicielProducts,
      orderLines: importData.orderLines,
      supplierName: importData.blDocuments[0]?.supplierName || 'Fournisseur non renseigné',
      supplierSource: importData.source,
      blDocuments: importData.blDocuments.map(({ id, invoiceNumber, orderNumber, blNumber }) => ({
        id,
        invoiceNumber,
        orderNumber,
        blNumber,
      })),
    })
    setSessionId((id) => id + 1)
    setScreen('bl')
  }, [importData])

  const toggleCompare = useCallback((id) => {
    setCompare((c) => {
      if (c.includes(id)) return c.filter((x) => x !== id)
      return c.length >= 2 ? [c[1], id] : c.concat(id)
    })
  }, [])

  const finishSession = useCallback((summary) => {
    setHistory((h) => addHistoryEntry(h, summary))
    setWorkData(null)
    setImportData(makeInitialImportData())
    setScreen('landing')
  }, [])

  // La consultation d'un BL archivé, depuis l'accueil comme depuis une session
  // en cours (qui l'affiche elle-même, sans se démonter — voir BlSession).
  const renderArchive = (id, onClose) => {
    const bl = history.find((h) => h.id === id)
    if (!bl) return null
    const marge = bl.pv > 0 ? ((bl.pv - bl.pa) / bl.pv) * 100 : 0
    return (
      <ArchiveScreen
        bl={bl}
        filename={`FACTURE-YOP-${bl.facture || 'SANS-REF'}.xlsx`}
        recap={[
          { label: 'Fournisseur', value: bl.supplier },
          { label: 'N° facture', value: bl.facture || '—' },
          { label: 'Exporté le', value: bl.date },
          { label: 'Lignes exportées', value: String(bl.lignes - bl.exclues) },
          { label: 'Lignes exclues', value: String(bl.exclues) },
          { label: 'Montant BL', value: `${bl.eur.toLocaleString('fr-FR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} €` },
          { label: 'Total achat', value: `${fmtF(bl.pa)} F` },
          { label: 'Total vente', value: `${fmtF(bl.pv)} F` },
          { label: 'Marge', value: `${marge.toFixed(1)} %` },
          { label: 'Taux · coeff', value: `${fmtF(bl.taux)} · ×${bl.coeff.toFixed(2).replace('.', ',')}` },
        ]}
        onClose={onClose}
      />
    )
  }

  // Un bandeau global (voir SupabaseStatusBanner) doit rester visible quel
  // que soit l'écran affiché — d'où cette variable plutôt que les retours
  // anticipés d'avant, qui empêchaient d'envelopper le résultat dans un
  // fragment commun. Mêmes conditions, même ordre de priorité qu'avant,
  // y compris la retombée sur l'écran suivant si `bl` n'est pas trouvé.
  let content = null

  if (screen === 'archive' && viewing) {
    content = renderArchive(viewing, () => { setScreen('landing'); setViewing(null) })
  }

  if (!content && screen === 'suppliers') {
    content = <SupplierReliability onClose={() => setScreen('landing')} supabaseStatus={supabaseStatus} />
  }

  if (!content && screen === 'estimate') {
    content = <OrderEstimate onClose={() => setScreen('landing')} supabaseStatus={supabaseStatus} />
  }

  if (!content && screen === 'reclamations') {
    content = <Reclamations onClose={() => setScreen('landing')} supabaseStatus={supabaseStatus} />
  }

  if (!content && screen === 'import') {
    content = (
      <ImportScreen
        onHome={() => setScreen('landing')}
        data={importData}
        onUpdate={updateImportData}
        onNext={beginMatching}
      />
    )
  }

  if (!content && screen === 'bl' && workData) {
    content = (
      <BlSession
        key={sessionId}
        lines={workData.lines}
        medicielProducts={workData.medicielProducts}
        orderLines={workData.orderLines}
        supplierName={workData.supplierName}
        supplierSource={workData.supplierSource}
        blDocuments={workData.blDocuments}
        history={history}
        compare={compare}
        onToggleCompare={toggleCompare}
        onClearCompare={() => setCompare([])}
        renderArchive={renderArchive}
        onExitToImport={goToImport}
        onFullExit={finishSession}
      />
    )
  }

  if (!content) {
    content = (
      <HomeScreen
        current={null}
        onResume={openImport}
        onStart={openImport}
        history={history}
        compare={compare}
        onToggleCompare={toggleCompare}
        onClearCompare={() => setCompare([])}
        onOpenArchive={(id) => { setViewing(id); setScreen('archive') }}
        onOpenSuppliers={() => setScreen('suppliers')}
        onOpenEstimate={() => setScreen('estimate')}
        onOpenReclamations={() => setScreen('reclamations')}
        supabaseStatus={supabaseStatus}
      />
    )
  }

  return (
    <>
      <SupabaseStatusBanner
        shown={supabaseStatus === 'unreachable' && !bannerDismissed}
        onDismiss={() => setBannerDismissed(true)}
      />
      {content}
    </>
  )
}
