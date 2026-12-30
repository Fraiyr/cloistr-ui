# Upgrading an app to @cloistr/ui 0.58.2

Every app also takes `@cloistr/auth` **1.4.2** (or 2.0.1 if it is already on 2.x). `^1.4.1` allows it, but the lockfile must move: `npm install @cloistr/ui@^0.58.2 @cloistr/auth@^1.4.2`. Without it, a bunker link from our own signer does not work, and a bunker sign-in is lost on reload.

Line numbers are from each repo's default branch on 2026-12-29.

## What changes for every app

- Sign out shows at once; the signer is told afterwards. Do not wait for it in your own sign-out either.
- A page that is open while the person signs out, or someone else signs in, in another Cloistr app signs out by itself, without a reload. Keep unsent drafts in `sessionStorage`; the library does not touch it. **Pages and Stash take 0.58.2 only together with keeping an editor's unsaved text**; the other apps need not wait for them.
- `authState.isConnecting` stays false while a page restores its session. Use `isResolving` or `restoreSettled` from `useSharedSession()`.
- `connectNip07()` and `connectNip46()` from `useNostrAuth()` do not throw when the person refuses. The reason is in `authState.error`.

## Own sign-in button or screen

A sign-in the app starts itself must say so. Otherwise, after signing out and in again on the same page, the other apps are not signed in.

```ts
import { beginSignIn, claimConnection } from '@cloistr/ui';

const attempt = beginSignIn();
const claim = claimConnection(attempt, { method: 'nip07' }); // bunker: { method: 'nip46', bunkerUrl }
await connectNip07();
// Then, when authState shows the outcome:
//   connected        -> attempt.done()
//   error, or Cancel -> claim.release(); attempt.abandon()
```

Follow the outcome from a component that stays on the page, such as the app root. A button that disappears while the extension is asking never sees it. Where possible use the shared `LoginModal`, which does all of this.

## Own saved login (its own token)

```ts
import { onSignedOutElsewhere } from '@cloistr/ui';

useEffect(() => {
  if (!token) return;
  // savedAt: Date.now() stored next to the token when the person signed in.
  // Keep it when the token is only renewed.
  return onSignedOutElsewhere(() => savedAt, dropTokenAndShowSignedOut);
}, [token]);
```

It also covers a sign-out made while the app was closed. Do not call the signer again there. A token with no stored time: treat it as saved now, once.

An app that stores a bunker address itself must store `withoutBunkerSecret(address)`.

## Per app

| App | Change |
|---|---|
| Stash | `web/src/components/NIP46Dialog.tsx:99` (extension) and `:121` (bunker): use the shared `LoginModal`, or claim the connection as above. The `try/catch` there never sees a refusal. |
| Pages | `src/components/ContinueWithExtension.tsx:32`: claim the connection; follow the outcome from the app root. |
| Admin | `src/components/SignIn.tsx:55` (extension): claim the connection. `:24` (connect link): `claimConnection(attempt, { method: 'nip46', untilApproved: true })`, then `session.approved.then(claim.approved, claim.release)`; its Cancel also calls `attempt.abandon()`. Or use `LoginModal`. |
| Contacts | `src/main.tsx`: replace `AuthProvider` from `@cloistr/auth` with `SharedAuthProvider` from `@cloistr/ui`. |
| Space | `src/components/auth/AuthProvider.tsx:295`, `:342`, `:554` are restores: take `beginRestore()` where `watchForSignOut()` is called (`:242`, `:537`) and pass `{ restore: token }` to `saveSharedSession`. `SessionTimeoutWarning.tsx:44`, `:87` sign out without telling the signer: call `endSignerSession`. Remove `loginNip07` and `loginNip46` (`:412`, `:441`), which no screen uses. |
| Tasks | `frontend/src/components/AuthContext.js:160`: own token, use `onSignedOutElsewhere`. Remove `loginWithExtension` and `loginWithBunker` (`:224`, `:264`), which no screen uses. |
| Vault | `frontend/web/src/contexts/AuthContext.tsx:230`: own token, use `onSignedOutElsewhere`. To repeat an unconfirmed sign-out, call `retrySignOut`, not `endSignerSession`, which would also end a newer sign-in made in another app. |
| Signer | `ui/src/hooks/useSignerAuth.tsx:328`: own token, use `onSignedOutElsewhere`. |
| Mail | Version bump only; `BackendAuthProvider` drops the old token itself. |
| Me, Discovery, Photos | Version bump. Unused sign-in functions can go: Me `src/lib/nostr.tsx:113-118`, Discovery `src/lib/nostr.ts:184`, `:194`, Photos `src/components/AuthProvider.tsx:62`, `:73` with its `LoginModal.tsx`. |
| Calendar, Docs, Sheets, Slides, Whiteboard, Sanctuary, Workspace | Version bump only. |
| Nostrat | Own sign-in, never part of the shared session: no change needed for this release. |
