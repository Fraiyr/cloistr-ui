# Changelog

## 0.62.0

- Fix: `AppShell` has no `<main>` of its own any more. It went around everything in the shell, so an app with its own had two inside each other (Stash, Docs, Sheets, Slides), and where the header and footer are in the shell they were part of it (Mail, Space). Styles and `data-testid="workspace"` are unchanged. **Before raising the version:** an app that relies on the shell's must put `<main>` around its page, without the header and footer. That is Mail, and Space, whose page area is a `div` for this reason.
- Feature: `Header` starts with "Skip to content", seen when Tab reaches it. It goes to the page's `<main>`, or to what follows the header if there is none. An app with a skip link of its own (Space) should drop it.
- Fix: the waiting and "could not sign you in" screens that the providers show in place of the app are in a `<main>`. An app that shows `AuthRestoreGate` itself puts it in its own (Tasks).
- Fix: `Modal` no longer takes the cursor out of a field when the page renders again. It did whenever `onClose` was a new function, as an inline one always is.
- Fix: with several dialogs open, Escape closes the top one only, the Sign In dialog included. `closeOnEscape={false}` keeps it from those below as well.
- Fix: of two dialogs that open in the same render, one inside the other, the inner one is on top. The outer one covered it.
- Fix: a field with `autoFocus` in a `Modal` keeps the focus; Tab skips what is disabled or hidden; each title has an id of its own (it was `modal-title` in all); the page stays locked until the last one closes.
- Feature: a user menu for an account without a Nostr key: `auth={{ authenticated, name, onLogout, onSettings }}` on `Header`, `name` being a name or e-mail address. Signing out calls `onLogout` and asks the signer nothing. `onSettings` opens an app's own settings, with a key too.
- Fix: the close button of a pop-up message shows a cross. It showed the text `\u00D7`, in every app.
- Fix: the menu bar of `AppShell` holds menu items. A test that looks for "File" as a `button` must look for a `menuitem`.
- Fix: the account button's name holds the two letters it shows, for voice control: "Account menu for bob@example.org (90)". The letters are left out where the name has them already.
- Fix: no light corners below the footer of a `Modal` in the light theme.

## 0.61.0

- Fix: an account with two-factor sign-in can sign in. After the password the dialog asks for the code from the authenticator app, or for a recovery code. It said "Login response missing token", on every page. Spaces in a pasted code are removed, a wrong code is said plainly, and one of the wrong length cannot be sent, because the signer counts wrong codes toward a lockout. "Try again" after a failed connect asks for a new code. No change for apps.
- Feature: `rememberExtension` on `SharedAuthProvider`, off by default: a sign-in with a browser extension survives a page load. The page shows who is signed in and does not ask the extension. What the app tries to sign or decrypt by itself fails with `NEEDS_CLICK`, and a bar offers "Continue with your extension"; within a few seconds after a click or key press anywhere on the page, a call reaches it directly. An extension that is on another account by then is refused, and nobody else is signed in. What an app must check first is written at the option. Needs `@cloistr/auth` 2.1.
  - `extensionAsleep` in `useSharedSession()`: true until the extension has answered. Show nothing private before, and load again what failed when it turns false.

## 0.60.0

- Feature: the Sign In dialog can say "By creating an account you agree to the Terms and the Privacy page.", beside "Create an account" and on the form itself. Off by default. A site switches it on in `/config.js` with `signupTerms: true` and both `services.terms` and `services.privacy`; if either address is missing or is not http(s), nothing is shown. Both links open in a new tab. The footer uses the same two addresses.
- Fix: "I already have a Nostr key" on the account form is a text button. It was a bright white box in dark mode.
- Fix: switching to an extension's account is refused when the extension is on another one by then. The page took the other account's signatures under the first one's name.
- Fix: when an extension is on another account than the one signed in (`EXTENSION_OTHER_KEY`, `@cloistr/auth` 1.4.4 and 2.0.4), the recovery screen says so. It said "Signing was declined".

## 0.59.3

- Fix: a page left open no longer goes on as the first person when somebody else has signed in on the signer's own page. That page does not write the shared cookies, so they still named the first one. Coming back to an open page now asks the signer whose session it has, at most every 5 s; if it is another person's, the page signs out and says "You are signed in as X", with "Reload". Not for an extension or the person's own signer.
- Fix: another app that repeats a sign-out the signer never confirmed asks about that person by name. It asked without one, which could end the session of somebody who had signed in since. A hash of the person's key and the time is kept for that in a cookie the apps share, until the signer confirms, somebody signs in to the signer, or a day has passed. If nobody is named, it does not ask; a sign-in clears the mark. New dependency: `@noble/hashes`, which `@cloistr/auth` brings already.
- Fix: the menu button on small screens is 44 px in both directions, as the other header buttons and the footer links have been since 0.55.
- Fix: the "not confirmed" notice also appears when signing out leads to another Cloistr address.

## 0.59.2

- Fix: our apps give the signer their name and address when they connect. They were "Unnamed app" in the person's list of connected apps. An app that connects by itself can do the same with `appName` and `appUrl`.
- Fix: when the signer answers "this sign-in has ended, sign in again", the page asks the person to sign in and then finishes what they were doing, or goes on without asking if they have signed in again meanwhile. It showed the error.
- Performance: signing in on a page load is one round trip to the signer shorter: its session and its key list are asked for at the same time when the shared session names someone. A signed-out browser still asks only for the session.

## 0.59.1

- Fix: `BackendAuthProvider` (Mail) tries the signer three times on a page load, as `SharedAuthProvider` does. If it still cannot be reached, the page says "Could not sign you in automatically. We could not finish signing you in. You have not been signed out." with "Try again" and "Continue signed out". It showed the person as signed out after one failure, such as a 503 during a signer update.
- Fix: signing out on a page left open no longer signs out someone who has signed in since. When the browser is signed in with a key that is not known as this person's, only the page and its own token go, and the request names the keys the page knows as this person's, at most 20 (`?account=<pubkey>&account=<pubkey>`), as every sign-out does now. A signer that knows it refuses if the session is of none of their accounts, and a notice says that another account is still signed in. If it says that it ended this account's, the browser was signed in with another key of the same person, and the other tabs and apps sign out too. If it does not answer, the page says so, and asks again on the next page load. **Needs a signer that knows `account`:** an older one ignores it and ends whoever's session it is.
  - An app that calls `endSignerSession` itself should pass the pubkey it shows (hex, not an npub: with anything else the signer is not asked) as the second argument and the person's keys (`authState.keys`) as the third. A sign-out while another of those is active reaches every tab at once, as before.
  - If the browser stays signed in with an extension or a bunker under another key, a notice says that other apps are still signed in with another account.
- Feature: `useBeforeIdentityChange` hands the save a `signal`, aborted once the signer may be the new person's. That is so in the second run, **and in the first once the 2 s are over**: a save that takes longer goes on after the switch. An app that encrypts or signs in its save must look at `signal.aborted` right before, and save the work as it is if it is set.
- Fix: signing in again right after signing out could lose the new session: the page looked signed in, and a reload or another app showed signed out. A sign-in now waits for a sign-out under way, at most 8 s, with "Finishing your sign-out". Also for one in another tab.
- Fix: "Try again" on the "not confirmed" notice leaves someone who has signed in since alone.

## 0.59.0

- Feature: `useBeforeIdentityChange(save)`: save unfinished work before the page becomes another person's. An account switch, in the header or made in another tab, waits for `save({ from, to })`, at most 2 s. It runs once more as the page changes hands, for what was typed in between, so it must be safe to run twice. In that second run the signer already belongs to the new person: save the work as it is, and neither encrypt nor sign. Keep the work under `from`, best in `sessionStorage`. It does not run on a sign-out.
- Feature: `remountOnIdentityChange` on `SharedAuthProvider` and `BackendAuthProvider`, off by default: when one person replaces another, the app's content starts anew, so nothing of the first person stays on the page. Not on a first sign-in, nor when the same person signs in again. **Before turning it on:** save editors with `useBeforeIdentityChange`; close sockets and calls when their component goes; clear on `useIdentityChange` what lives outside React (module caches, stores, IndexedDB) or above the provider (a `QueryClientProvider`); and show a normal "no access" page, since the address stays and may be the first person's document.
- Fix: `StaySignedInManager` names the account it shows when it ends its sign-ins, so a page left open cannot end those of someone who has signed in since. It needs a signer that knows the `X-Cloistr-Account` header, and works as before with one that does not. An app with its own page: `loadStaySignedIn` returns the list and the account, to pass to `revokeAllStaySignedIn`.
- Fix: a sign-out in another app also ends a sign-in that took more than one attempt, after a sign-out stamped by a clock that ran ahead.
- Feature: when signing in on a page load takes more than 10 s, "Signing you in securely" says so and offers "Try again" (a reload) and "Continue signed out". Continuing shows the app and does not end the session. If the signer still answers, the page stays signed out and says "You are signed in as X", with "Reload".
- Fix: the same when the app is shown after 30 s without an answer and the person has typed, clicked or pasted something there. If they have not, a late answer still signs them in. Only what the person does counts, not a click or an event made by a script; so in a test, `click()` or `dispatchEvent` does not count either.
- Change: `BackendAuthProvider`: a sign-in names the address it is for (`u` and `method` tags, as in NIP-98): the full address it is posted to. A server that does not know the tags ignores them.
- Feature: `gate={false}` on `SharedAuthProvider`: the app is never replaced by "Signing you in securely" and decides itself, from `restoreSettled` in `useSharedSession()`. Default unchanged. What such an app must check first is written at the option.
- Fix: `isResolving` and `restoreSettled` no longer say that the page-load sign-in is over while it still runs, after the app re-rendered or a sign-in was tried and given up meanwhile.
- Fix: `BackendAuthProvider` keeps its 30 s limit on the page-load sign-in when the page re-renders meanwhile.
- Fix: a sign-in that worked is not given up when the page that held the Sign In dialog goes as it connects.

## 0.58.4

- Fix: every opening of the Sign In dialog starts on its first screen (or `initialScreen`) with empty fields, however it was closed. After a password sign-in and a sign-out on the same page it showed "Connecting your identity..." for good, and after a sign-in with a signer link the old link was still in the field for the next person. It also starts anew when someone else signs in or out in another tab while it is open.
- Fix: the dialog no longer shows an error left over from an earlier sign-in.
- Fix: `--cloistr-success-text` is slightly darker in light mode, to be readable on `--cloistr-bg-hover` too (was 4.35:1).

## 0.58.3

- Fix: `BackendAuthProvider`: when someone else signs in to Cloistr, a token that another tab had renewed for the first person is deleted too. It stayed in storage and opened their account on the next visit.
- Fix: sign-ins and sign-outs count in the order they happen, also after a sign-out stamped by a page whose clock ran ahead. For up to a minute a new sign-in could be refused or ended by the sign-out before it.
- Fix: `BackendAuthProvider.apiCall` no longer sends a refused request again with the token of someone else who has signed in to the same app in another tab. The call fails instead.
- Fix: readable text in light mode for the active tile and theme button in the Apps menu, the selected account and pin in the user menu, links in the Sign In dialog, and text and icons in a status colour (error messages, toasts, destructive menu items). They used the pale brand or status colour (as low as 2.16:1; now at least 4.5:1). Dark mode keeps its purple.
- Feature: `--cloistr-info-text`, the info colour for text, beside the success, warning and error ones, and `--cloistr-primary-text-strong`, brand-coloured text that is readable on `--cloistr-bg-hover` too.

## 0.58.2

- Change: a stored bunker address no longer includes its `secret=` parameter, in the shared cookie or in localStorage; an older stored value is cleaned when an app opens. Signing in and reconnecting work as before. An app that saves the address itself should pass it through the new `withoutBunkerSecret(address)`.
- Fix: a bunker link the signer refuses says so ("Your signer refused this link. It may be used or expired; make a new one.") and leaves the dialog open.
- Fix: Sign out takes effect at once. The user menu waited for the signer's answer, up to 5 s, before it signed out of the app. Now it first records the sign-out, clears the shared session and signs out of the app, then waits for the signer. The "not confirmed" notice still appears, also when the app changes page in the meantime.
- Fix: a sign-in with a bunker link survives a reload, in the app where it was made. The app's client key is kept in that app's own localStorage, never in a cookie, and used only while the shared session is still that sign-in. Signing out deletes it. Needs `@cloistr/auth` 1.4.2 or 2.0.1.
- Fix: a Cloistr app open in another tab or window signs out when the person signs out, or someone else signs in, anywhere else: at once where the browser reports cookie changes (Chrome, Edge), otherwise within 5 s or when the tab is next looked at. The page is not reloaded, the signer is not asked again, and `sessionStorage` is left alone, so an unsent draft stays. Before it lets go for another key, the page asks the signer whether both keys are this person's own. A new sign-in made in another tab of the same app is left alone.
- Fix: `BackendAuthProvider` drops its saved token on opening when the person signed out in another app after it was saved. It also saves the shared session with the method really used; it always said extension.
- Feature: `onSignedOutElsewhere(savedAt, signOutHere)` gives an app with its own token the same two behaviours.
- Feature: `retrySignOut(signerUrl)` is exported: it asks the signer again about a sign-out it never confirmed, and leaves whoever is signed in now alone. Use it, not `endSignerSession`, for a retry.

## 0.58.1

- Fix: a restore that began before a sign-out can no longer bring that person back, in the shared session or on the page (found in Space). Every save now says where it comes from, and nothing is ever written and then undone.
  - `saveSharedSession(session, origin?)` returns whether it wrote. `{ restore: beginRestore() }`: refused if anyone signed out since `beginRestore()` was called, in this tab or another, or if the cookies no longer hold what it read then. `{ signIn: beginSignIn() }`: refused only if that sign-in was given up (`abandon()`) or someone signed out after it began.
  - **An app with its own sign-in screen must pass its sign-in.** A save with no origin counts as a restore that began when the page loaded, so signing out and in again on the same page is not saved for other apps. If the app saves the session itself, pass `{ signIn: attempt }` to `saveSharedSession` or `syncToSharedSession`. If it connects through `useNostrAuth()` inside `SharedAuthProvider`, call `claimConnection(attempt, { method })` before connecting. The Sign In dialog and `BackendAuthProvider` do this themselves.
  - `SharedAuthProvider` and `BackendAuthProvider` also let go of a connection that was overtaken: by a sign-out, by a sign-in as someone else, or by Cancel before the approval arrived. The page goes back to the connection it had, or to signed out.
  - The page-load restore no longer goes through `connectViaNostrConnect`, so `authState.isConnecting` stays false while it runs. `isResolving` is true instead, now also during `retrySignerConnect()`. A retry the signer accepts but never answers gives up after 30 s and sets `signerUnreachable`.
  - The shared session merely disappearing is not a sign-out: an app may clear it when it finds no signer session. Nothing is written back, and other pages stay signed in.
  - Disconnecting clears the shared session only if it is still the one this page wrote.
  - A sign-out is stamped in the new `signed_out_at` cookie, written by every sign-out and never cleared. A stamp more than 60 s ahead of this clock, or not a positive number, is ignored, so a forged one cannot lock the browser out.
  - `withSignerRetry()` rejects with the new `SignedOutError` (code `SIGNED_OUT`, terminal) when a sign-out happens while it runs, and makes no further attempt. New `watchForSignOut()` gives an app the same check for its own state.
  - New `signedOutAt()`: when someone last signed out in this browser. **An app that keeps its own saved login must drop it on opening if a sign-out came after it was saved**; otherwise opening the app undoes a sign-out made elsewhere.
- Fix: signing in to a second account while the first was connected on the page saves the second one for other apps.
- Fix: a refused browser-extension prompt no longer closes the Sign In dialog as if it had worked. The reason is shown.
- Fix: Cancel or closing the dialog during a passkey, Lightning or password sign-in stops it there; a late answer no longer reopens it.
- Fix: `BackendAuthProvider.loginWithBunker` saves the signer's own key. It saved the user from an older render, empty on a first sign-in, so no shared session was written and other apps were not signed in.

## 0.58.0

- Feature: an install with no Space sets `services: { space: '' }` in its runtime config. The app menu then has no Space tile, and the shared bell's link to Space's notifications is not drawn; an app's own `NotificationProvider` still draws its bell. An empty value (or only spaces) hides any service's tile the same way. Unset keeps the default. Before, an empty value was ignored and the tile and bell pointed at `space.<base domain>`.
- Feature: `isServiceDisabled(id)` in the runtime-config helpers.

## 0.57.1

- Fix: the account menu keeps the user's address after a reload instead of showing the raw key (reported from Tasks: "cbba4bcf...5c"). The last address the domain confirmed for a key is remembered in the browser (`localStorage`, per key) and shown from the first paint. When the lookup after a reload finds nothing, the remembered address is checked again on its own: it stays while its domain can't be reached, and is dropped once the domain answers and no longer maps it to that key. Signing out from the account menu forgets that key's remembered address, so a shared computer keeps no list of who signed in.

## 0.57.0

- Feature: every app's shared header has the notification bell when someone is signed in. With no `NotificationProvider`, the bell links to Space's notifications page on the same site (`https://space.cloistr.xyz/notifications`, or the staging or self-hosted Space), with no badge, labelled "Notifications". Apps need to pass nothing. A provider still wins: Space keeps its unread-mention count and in-app link.
- Feature: `NotificationState.unreadCount` is optional. Leave it out for a bell with no badge, labelled "Notifications". `NotificationBell` takes an optional `fallback`, used when no provider is mounted.
- Change: the bell is signed-in only. Before, a provider's bell showed while signed out too.
- Change: the app menu calls Stash "Stash", as the app and the front page do. It said "Files". The service id stays `files`.

## 0.56.1

- Fix: the Sign In dialog's connecting step no longer shows the nostrconnect link with its one-time secret ("Nostrconnect URI: nostrconnect://…&secret=…", "Copy URI"). The link is behind "Advanced: use another signer app", masked there too (`secret=••••••`); "Copy link" still copies the real link for another signer app. If the clipboard refuses, it says so (not "Copied"), opens Advanced and offers "Show the full link" to copy by hand.
- Fix: when that step fails or times out, the dialog says "Signing in didn't finish." under the error, with Try again, instead of "Connecting your identity…". Try again re-runs the step: the same sign-in, or, after creating an account, signing in with it. Success is judged from the attempt's own session, so a failure no longer closes the dialog unseen. One Try again runs at a time, and a result from an older or cancelled attempt is ignored. A connect that starts after Cancel (for example a Try again still checking the password) is cancelled and no longer brings back the connecting or consent screen. Closing the dialog (X, Escape, a click outside) ends a sign-in under way the same way, and from the connecting step returns to the first screen. Cancel forgets the retry (it held the password).
- Fix: a pasted bunker:// link is masked in its field (it carries a secret).

## 0.56.0

- Change: the Sign In dialog says what each choice is. Title "Sign In" is now "Sign in or create an account". "Sign in with Cloistr" is "Sign in"; "New here? Create an account" is "Create an account", a real secondary button; "Other login methods" is "Other ways to sign in"; "Browser Extension (NIP-07)" is "Browser extension"; "Bunker URL (NIP-46)" is "Remote signer"; "Lightning" is "Lightning wallet". Each has a muted line under it saying what it is. The sign-up screen is "Create your account", and "I already have a key" is "I already have a Nostr key", which now says that Cloistr's signer will keep a pasted key and sign with it.
- Feature: `LoginModal` takes an optional `initialScreen: 'signup'`, which opens every time on "Create your account" (for the signer's /register). Without it, nothing changes.

## 0.55.0

- Fix: every control in the shared header, footer and Sign In dialog has a hit area of at least 44x44 px, the minimum tap target. Measured at 390 px before: logo link 26 px tall, Apps 36, Sign In 39, user menu 38, theme toggle 29, footer Privacy / Terms / Source 16, dialog close 14x24, "Other login methods" 24, the Apps panel's theme buttons 26. Icons and text are unchanged. The header ends at 72 px in every app: 72 px stays 72, a signed-in header goes from 71, a login screen's header from 69, and a header that already held a 44 px control (such as the notification bell) shrinks from 77. The footer (65 px) and dialog header (57 px) keep their height. Their padding shrank by what the controls grew.
- Fix: buttons (`.cloistr-btn`) and the header, footer and dialog's links and icon buttons have a visible keyboard focus ring: 2 px of `--cloistr-primary-text`, 2 px off the control. Before, the browser drew its default ring, which on the purple buttons was white and could not be seen on the light theme. The ring has 5.7:1 contrast on the light background and 5.2:1 on the dark.
- Change: the Sign In dialog no longer shows "Don't have a Nostr identity? Get started at signer.cloistr.xyz". It led to the same form as "New here? Create an account" on another site, and on the signer itself to the page you were on. "New here? Create an account" is the one sign-up path. Every sign-in option is unchanged.

## 0.54.0

- Fix: the notification bell has a 44x44 px hit area, the minimum tap target. It was about 31 px. The icon is unchanged, and the unread badge stays on its corner. The header's height does not change: its other controls are already 44 px.

## 0.53.1

- Fix: two tabs of a `BackendAuthProvider` app no longer refresh their token at the same moment. One refreshes and the others use its result (`navigator.locks`; browsers without it behave as before). A refresh gives up after 30 seconds and is retried.
- Fix: `apiCall` no longer signs the user out on a lasting 403. The call fails with the server's own message. A 401, or a 403 with `action: "login_required"`, still signs out.

## 0.53.0

- Feature: the notification bell can open the notifications page. `NotificationState` gains two optional fields:
  - `href`: the bell becomes a link to it.
  - `onOpen`: called when the bell is clicked, so a single-page app can show its notifications without a reload. With `href` as well, a plain click calls `onOpen` instead of following the link; a click meant for a new tab or window still opens the link there.
  - With neither, the bell renders exactly as before.

## 0.52.2

- Fix: signing out no longer depends on the signer. The user menu waited for the signer's answer with no limit, so a signer that hung left the user signed in.
  - It now waits 5 seconds at most, then signs out of the app whatever the answer. The request carries on, also if the page closes.
  - If the signer did not confirm, a notice says that other apps or devices may still be signed in, with "Try again" and "Dismiss". It used to look like a plain success. `BackendAuthProvider`'s `logout()` does the same.
  - After an unconfirmed sign-out no app in this browser restores the signer session by itself. A new `cloistr_signed_out` cookie beside the shared session cookies records it. It goes only when the signer confirms, or when a password, passkey or Lightning sign-in replaces the signer's session. An extension or bunker sign-in leaves it and asks the signer again, as does every page load.
  - `logout()` also disconnects the signer, and no longer sends the app's own token to the signer.
  - Signing out through the user menu now clears the shared session cookies in every app.
  - Signing out and in again without a page load works in `BackendAuthProvider` apps.
- New exports: `endSignerSession`, for apps with their own sign-out button; `isSignedOut` and `signerSessionReplaced`, for the signer's own page. Code that signs in to the signer without `LoginModal` must call `signerSessionReplaced()` when it succeeds, or the next page load signs the user out again.

## 0.52.1

- Fix: a backend outage no longer signs people out. `BackendAuthProvider` cleared the token and the shared Cloistr session on any failed refresh, so a short outage of one app signed people out of every app. The page-load token check and `apiCall` did the same.
  - Only 401 and 403 sign out. On anything else (5xx, 429, no connection, a body that is not a token) the token and session are kept and retried after 5 seconds, doubling to 5 minutes, with jitter.
  - A token that expires meanwhile stops counting as signed in (`isAuthenticated()` is false, no auth headers), but the session is kept. If the server then refuses the expired token, only that token is dropped, and the app signs in again through the signer when one is connected. A browser extension is never asked without the user.
  - Opening an app with no token, or an expired one, no longer clears the shared session.
  - One timer covers refreshes and retries, and it stops on sign-out and unmount. Answers that arrive after a sign-out, or for a token another tab has replaced, are ignored. Simultaneous refreshes share one request.
  - `apiCall` retries with the renewed token. It used to resend the old one.
  - A token loaded within `refreshBeforeExpiryMinutes` of its expiry is now refreshed. It used to run out.

## 0.52.0

- Fix: shared header and footer links follow the site they are on. On staging and self-hosted sites, the logo, every app-switcher tile, and the footer's Privacy and Terms went to production. Production URLs are unchanged.
  - Header no longer hands ServiceMenu the production catalog. ServiceMenu builds the one shared catalog for the page's base domain (`getBaseDomain()`: config, else the page's own cloistr.xyz or staging.cloistr.xyz hostname). The config's `services` overrides still win.
  - `buildServiceUrl` / `createServicesForDomain` take each service's host from its production URL, not its id. They now give `me.`, `stash.`, `mail.` and the bare domain for Identity, Files, Email and Home, where they used to give hosts that do not exist (`identity.`, `files.`, `email.`, `home.`).
  - Header's `logoHref` defaults to this site's Home (`services.home` override, else the base domain).
  - Footer's Privacy and Terms: `services.privacy` / `services.terms` from config win. cloistr.xyz and staging.cloistr.xyz link to their own `/privacy` and `/terms`. A self-hosted site gets no Privacy or Terms link unless it configures one, because Cloistr's policy does not govern another operator's site and a guessed page may not exist. With no base domain known, the footer leaves them out rather than throw; the missing key is still reported on the page.
  - Config `services` overrides must be absolute `http:` or `https:` URLs. Any other value (`javascript:` in any case or with leading spaces, `data:`, relative, non-string) is ignored as if unset, so the default link applies. On a self-hosted site that means no Privacy or Terms link.
  - `ServiceMenu`'s `services` prop is now optional. New exports: `resolveServices`, `resolveServiceUrl`, `serviceHostLabel`.

## 0.51.0

- **Breaking: runtime config fails closed.** Production fallbacks are removed. Every app must serve `/config.js` (`window.__CLOISTR_CONFIG__`). Before this, a staging or self-hosted page whose config failed to load, or left a key out, talked silently to production (`signer.cloistr.xyz`).
  - `signerUrl` must be configured. Without it, `getSignerUrl()` throws `RuntimeConfigError` and the page shows a `role="alert"` banner naming the missing key, outside any React tree.
  - `baseDomain` and `environment` come from the config, or from the page's own hostname on cloistr.xyz and staging.cloistr.xyz. On any other host they must be configured too.
  - The NIP-05 identity lookup tolerates a missing `baseDomain`: it skips the user identity rather than take the header down.
  - `BackendAuthProvider` reads `signerUrl` when it renders, not at import, so importing the package without a config no longer throws.
  - Peer range for `@cloistr/auth` now includes `^2.0.0`.
  - Apps' unit tests need a runtime config: `@cloistr/collab-common/testing/setup` installs one.

## 0.50.9

- New text-safe status colours: `--cloistr-success-text`, `--cloistr-warning-text`, `--cloistr-error-text`, same shape as `--cloistr-primary-text`. Each reaches 4.5:1 (WCAG AA) on `--cloistr-bg` and `--cloistr-bg-elevated` in dark and both light theme blocks, pinned by a contrast test. The base status tokens stay as fills; as text they fail light-mode AA (`#10b981` on `#f5f5f5` is 2.33:1). Apps should switch status-coloured text to the `-text` tokens.

## 0.50.8

- Fix: `wrapSignerWithReauth` now forwards `sendRequest` when the wrapped signer has one, through the same recovery path as every other call. It was dropped since 0.47.0, so custom NIP-46 methods (Space's `cloistr_ecdh_tag`, which finds thread key hand-offs) silently never ran and Threads showed "No threads yet" for every shared-sign-in user.

## 0.48.0

- "Stay signed in" (needs cloistr-signer's stay-signed-in release; on a signer without it nothing changes). The sign-in form offers the durations the signer allows (this session only by default, 1 day, 30 days, until I sign out) and, where offered, "only this browser can keep me signed in" (split mode). After sign-in it says what was actually granted, including when that is shorter than asked.
- Split mode: the browser's half of the seal is an HttpOnly cookie the signer sets on its own unseal path; no script reads or stores it. On a locked key the client unseals first, then the one silent retry, then the prompt.
- `StaySignedInManager`: lists where the user stays signed in and revokes them all.
- `SharedAuthProvider` keeps a sliding "until I sign out" session alive in an open tab (`/users/me`, at most hourly).
- New exports: `fetchStaySignedInOptions`, `stayFieldsForLogin`, `describeGrant`, `unsealSession`, `listStaySignedIn`, `revokeAllStaySignedIn`, `touchSession`, `useSessionKeepAlive`, `STAY_LABELS`.

## 0.47.1

- Fix: deploy recovery now also covers sessions opened through the sign-in form. 0.47.0 attached it only to sessions restored on page load, so a user who signed in and kept working got a bare timeout after the next signer deploy. The provider now adopts a form-opened NIP-46 session once it confirms the key is in the user's Cloistr signer account (a session with the user's own bunker is never adopted, even for a key also imported into Cloistr: an identity with a `bunkerUrl`, or a bunker address remembered by `@cloistr/auth`, is left alone).

## 0.47.0

- Signer session recovery after a signer deploy (operator ruling 2026-10-12). When the signer is healthy but no replica holds the user's key (409 `key_locked`, or an unanswered NIP-46 request while the signer API answers), apps retry once silently and only then show "Your signer session needs you to sign in again". After signing in, the original request completes; the app stays mounted and open work is kept. An unreachable signer is unchanged: the "try again" screen, never a credential prompt.
- New exports: `SignerReauthPrompt`, `wrapSignerWithReauth`, `probeSignerApi`, `decideAfterSignerFailure`, `connectWithLockedKeyRecovery`, `SIGNER_SESSION_ENDED`.
- A relay outage never prompts: the prompt appears only when the signer answers `key_locked` or the session has ended (401). A silent retry that times out keeps the "try again" screen. A session displaced by a newer one (the signer keeps one live grant per key) recovers silently on its next request.
- `SharedAuthProvider` apps get this with no code change. Proved live against two real signer restarts (20/20 browser checks).

## 0.46.0

- Identity-change event: `useIdentityChange(callback)` fires on every pubkey or signer change (sign-in, key switch, cross-tab sync, SSO restore, pin restore). Pure detection logic in `shouldFireIdentityChange()` for testability.
- Write gate: `useWriteGate(loadFn)` blocks writes until an identity-keyed load succeeds. Resets and re-runs on identity change, surfaces loading/loaded/failed status. Pure state machine in `createWriteGateState()`/`writeGateTransition()`.

## 0.45.0

- Environment-aware cookie names: staging environments use `cloistr_staging_` prefixed cookie names so browsers on `*.staging.cloistr.xyz` never read or write production session cookies that leak in via the parent `.cloistr.xyz` domain scope. Production cookie names are unchanged.
- Add `getEnvironment()` to runtime config, reads from `window.__CLOISTR_CONFIG__.environment` with hostname fallback.

## 0.44.2

- Fix import cycle between `ServiceMenu` and `lib/services` that caused "Cannot access 'defaultServices' before initialization" when `ServiceMenu` was the first module loaded. **0.44.0 and 0.44.1 blank any app importing ServiceMenu first; do not use.**

## 0.44.1

- `LoginModal` shows the actual signer hostname from runtime config / prop instead of hardcoded "signer.cloistr.xyz".

## 0.44.0

- Add `ServiceMenu` app-switcher component.
- **Broken**: circular import causes TDZ crash — use 0.44.2 instead.
