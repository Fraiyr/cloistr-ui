/**
 * Generic modal component for Cloistr
 *
 * Provides accessible modal dialogs with various sizes and variants.
 */

import { useContext, useEffect, useCallback, useId, useRef, useState, ReactNode, MouseEvent } from 'react';
import { createPortal } from 'react-dom';
import { DialogAround, useDialog } from '../lib/dialog.js';

export type ModalSize = 'sm' | 'md' | 'lg' | 'xl' | 'full';

export interface ModalProps {
  /** Whether the modal is open */
  isOpen: boolean;
  /** Callback when modal should close */
  onClose: () => void;
  /** Modal title */
  title?: string;
  /** Modal content */
  children: ReactNode;
  /** Size variant */
  size?: ModalSize;
  /** Whether clicking backdrop closes the modal */
  closeOnBackdrop?: boolean;
  /** Whether pressing Escape closes the modal */
  closeOnEscape?: boolean;
  /** Whether to show the close button */
  showCloseButton?: boolean;
  /** Footer content (buttons, etc.) */
  footer?: ReactNode;
  /** Custom className for the modal */
  className?: string;
}

const SIZE_CLASSES: Record<ModalSize, string> = {
  sm: 'cloistr-modal-sm',
  md: 'cloistr-modal-md',
  lg: 'cloistr-modal-lg',
  xl: 'cloistr-modal-xl',
  full: 'cloistr-modal-full',
};

let scrollLocks = 0;

/**
 * Generic modal component
 *
 * @example
 * ```tsx
 * function MyComponent() {
 *   const [isOpen, setIsOpen] = useState(false);
 *
 *   return (
 *     <>
 *       <button onClick={() => setIsOpen(true)}>Open Modal</button>
 *       <Modal
 *         isOpen={isOpen}
 *         onClose={() => setIsOpen(false)}
 *         title="Confirm Action"
 *         footer={
 *           <>
 *             <button onClick={() => setIsOpen(false)}>Cancel</button>
 *             <button onClick={handleConfirm}>Confirm</button>
 *           </>
 *         }
 *       >
 *         <p>Are you sure you want to proceed?</p>
 *       </Modal>
 *     </>
 *   );
 * }
 * ```
 */
export function Modal({
  isOpen: wanted,
  onClose,
  title,
  children,
  size = 'md',
  closeOnBackdrop = true,
  closeOnEscape = true,
  showCloseButton = true,
  footer,
  className = '',
}: ModalProps) {
  const modalRef = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const isOpen = useContext(DialogAround) && wanted;
  useDialog(modalRef, isOpen, closeOnEscape ? onClose : null);
  // After useDialog's effect: a dialog inside this one comes after it.
  const [inPlace, setInPlace] = useState(false);
  useEffect(() => setInPlace(isOpen), [isOpen]);

  // Handle backdrop click
  const handleBackdropClick = useCallback(
    (event: MouseEvent<HTMLDivElement>) => {
      if (closeOnBackdrop && event.target === event.currentTarget) {
        onClose();
      }
    },
    [closeOnBackdrop, onClose]
  );

  // The page behind does not scroll while any Modal is open.
  useEffect(() => {
    if (!isOpen) return;
    if (scrollLocks++ === 0) document.body.style.overflow = 'hidden';
    return () => {
      if (--scrollLocks === 0) document.body.style.overflow = '';
    };
  }, [isOpen]);

  if (!isOpen) return null;

  const modalContent = (
    <div
      className="cloistr-modal-backdrop"
      onClick={handleBackdropClick}
      aria-modal="true"
      role="dialog"
      aria-labelledby={title ? titleId : undefined}
    >
      <div
        ref={modalRef}
        className={`cloistr-modal ${SIZE_CLASSES[size]} ${className}`}
        tabIndex={-1}
      >
        {(title || showCloseButton) && (
          <div className="cloistr-modal-header">
            {title && <h2 id={titleId}>{title}</h2>}
            {showCloseButton && (
              <button
                className="cloistr-modal-close"
                onClick={onClose}
                aria-label="Close modal"
              >
                &times;
              </button>
            )}
          </div>
        )}

        <div className="cloistr-modal-content">{children}</div>

        {footer && <div className="cloistr-modal-footer">{footer}</div>}
      </div>
    </div>
  );

  // Render into portal
  return createPortal(<DialogAround.Provider value={inPlace}>{modalContent}</DialogAround.Provider>, document.body);
}

export interface ConfirmModalProps {
  /** Whether the modal is open */
  isOpen: boolean;
  /** Callback when modal should close */
  onClose: () => void;
  /** Callback when user confirms */
  onConfirm: () => void;
  /** Modal title */
  title?: string;
  /** Confirmation message */
  message: string;
  /** Confirm button text */
  confirmText?: string;
  /** Cancel button text */
  cancelText?: string;
  /** Whether confirm action is destructive (red button) */
  destructive?: boolean;
  /** Whether confirm is in progress */
  loading?: boolean;
}

/**
 * Pre-built confirmation modal
 *
 * @example
 * ```tsx
 * <ConfirmModal
 *   isOpen={showDelete}
 *   onClose={() => setShowDelete(false)}
 *   onConfirm={handleDelete}
 *   title="Delete Item"
 *   message="Are you sure you want to delete this item? This action cannot be undone."
 *   confirmText="Delete"
 *   destructive
 * />
 * ```
 */
export function ConfirmModal({
  isOpen,
  onClose,
  onConfirm,
  title = 'Confirm',
  message,
  confirmText = 'Confirm',
  cancelText = 'Cancel',
  destructive = false,
  loading = false,
}: ConfirmModalProps) {
  const handleConfirm = useCallback(() => {
    onConfirm();
  }, [onConfirm]);

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title={title}
      size="sm"
      footer={
        <div className="cloistr-modal-actions">
          <button
            className="cloistr-btn cloistr-btn-secondary"
            onClick={onClose}
            disabled={loading}
          >
            {cancelText}
          </button>
          <button
            className={`cloistr-btn ${destructive ? 'cloistr-btn-danger' : 'cloistr-btn-primary'}`}
            onClick={handleConfirm}
            disabled={loading}
          >
            {loading ? 'Loading...' : confirmText}
          </button>
        </div>
      }
    >
      <p className="cloistr-confirm-message">{message}</p>
    </Modal>
  );
}
