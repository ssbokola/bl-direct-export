import { useEffect } from 'react'

/**
 * Ouvre la palette de commandes sur ⌘K / Ctrl+K, depuis n'importe où dans l'app.
 * `enabled` (true par défaut) : à false, le raccourci est coupé. Le plan de
 * travail le coupe pendant que le panneau des réclamations est ouvert : sinon,
 * avec le focus sur <body>, la palette s'ouvrirait DERRIÈRE le panneau et
 * surgirait d'un coup à sa fermeture.
 */
export function usePaletteShortcut(setOpen, enabled = true) {
  useEffect(() => {
    if (!enabled) return undefined
    const onKey = (e) => {
      if ((e.metaKey || e.ctrlKey) && (e.key || '').toLowerCase() === 'k') {
        e.preventDefault()
        setOpen((o) => !o)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [setOpen, enabled])
}
