/**
 * Shown when something on the page needs the extension and nobody has clicked:
 * the extension is asked by this button, never by the page itself.
 */
import { useState } from 'react';
import type { RememberedExtension } from '../lib/rememberExtension.js';

export function ExtensionBar({ extension }: { extension: RememberedExtension }) {
  const [dismissed, setDismissed] = useState(false);
  const [asking, setAsking] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // "Not now" holds until a reload: what the page asks for by itself, perhaps
  // every minute, must not bring it back. A click on something that needs the
  // extension asks it directly.
  if (dismissed) return null;

  const ask = async () => {
    setAsking(true);
    setError(null);
    try {
      await extension.wake();
    } catch (e) {
      const code = (e as { code?: unknown } | null)?.code;
      setError(
        code === 'EXTENSION_OTHER_KEY' ? (e as Error).message
          : code === 'EXTENSION_NOT_FOUND' ? 'No extension was found in this browser. Turn it on, or sign out and sign in another way.'
            : 'Your extension did not confirm. Please try again.',
      );
    } finally {
      setAsking(false);
    }
  };

  return (
    <div className="cloistr-signout-notice" role="status">
      <p>{error ?? 'Some of this page needs your extension.'}</p>
      <button type="button" className="cloistr-btn cloistr-btn-primary" onClick={() => void ask()} disabled={asking}>
        Continue with your extension
      </button>
      <button type="button" className="cloistr-btn cloistr-btn-secondary" onClick={() => setDismissed(true)}>
        Not now
      </button>
    </div>
  );
}
