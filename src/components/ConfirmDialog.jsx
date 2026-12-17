import { useEffect, useRef } from 'react'
import { PrimaryButton, SecondaryButton } from './HomeScreen'

/**
 * Demande avant de perdre un travail. Fenêtre modale native (`<dialog>`) : le
 * clavier reste dedans, Échap la ferme et le focus revient d'où il venait.
 *
 * Le choix sûr est volontairement le PREMIER bouton : c'est lui qui reçoit le
 * focus à l'ouverture, donc un Entrée de trop ne fait rien perdre.
 *
 * `onClose` : la fenêtre se referme sans rien faire (Échap ou choix sûr).
 * `onSafe` (facultatif) : ce que le choix sûr fait en plus de fermer.
 * `onDanger` : le choix qui perd quelque chose.
 */
export function ConfirmDialog({ title, safeLabel, dangerLabel, onClose, onSafe, onDanger, children }) {
  const ref = useRef(null)

  useEffect(() => {
    const dialog = ref.current
    if (dialog && !dialog.open) dialog.showModal()
  }, [])

  return (
    <dialog
      ref={ref}
      onClose={onClose}
      aria-labelledby="confirm-title"
      aria-describedby="confirm-text"
      style={{
        width: 'min(440px, calc(100vw - 32px))',
        padding: 20,
        border: '1px solid var(--color-divider-strong)',
        borderRadius: 'var(--radius-lg)',
        background: 'var(--color-surface)',
        color: 'var(--color-text)',
        boxShadow: 'var(--shadow-lg)',
      }}
    >
      <h2 id="confirm-title" style={{ margin: '0 0 8px', fontSize: 18, fontWeight: 500 }}>
        {title}
      </h2>
      <p id="confirm-text" style={{ margin: '0 0 18px', fontSize: 13.5, lineHeight: 1.5, color: 'var(--color-neutral-200)' }}>
        {children}
      </p>
      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 10, flexWrap: 'wrap' }}>
        <PrimaryButton
          onClick={() => {
            ref.current.close()
            onSafe?.()
          }}
        >
          {safeLabel}
        </PrimaryButton>
        <SecondaryButton
          onClick={(e) => {
            // Le second clic d'un double-clic parti d'un bouton situé dessous
            // ne vaut pas confirmation (Entrée et Espace donnent detail = 0).
            if (e.detail > 1) return
            onDanger()
          }}
        >
          {dangerLabel}
        </SecondaryButton>
      </div>
    </dialog>
  )
}
