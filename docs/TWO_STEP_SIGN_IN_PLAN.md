# Plan: optional second step for owner sign-in

Status: proposal, not built. Nothing here is switched on.

## What the owner gets

An owner can turn on a second step in **Settings → Security**. After the password,
the app asks for the 6-digit code from an authenticator app (Google Authenticator,
Microsoft Authenticator and others; they work without internet and cost nothing).
A stolen or guessed password is then not enough to open the shop's money records.

It is optional and for owners only. Staff accounts stay as they are.

## How it works

**Turning it on**
1. The owner enters their password again.
2. The app shows a QR code, and the same secret as text for typing by hand.
3. The owner types the current code. Nothing is switched on until one code works.
4. The app shows 10 recovery codes once, with Print and Copy. The owner confirms
   they are saved.
5. Every other signed-in device is signed out, except the one in use.

**Signing in**
- Password or Google first, then the code. A wrong password never reaches the
  code screen, so the screen does not reveal which accounts use a second step.
- "Don't ask again on this till for 30 days" is offered, and is off by default.
  Removing the device in Settings, or changing the password, cancels it.
- A recovery code works in place of the 6-digit code, once.

**Day to day.** Staying signed in, offline billing, the offline unlock and the
owner PIN do not change. The code is asked only at a fresh sign-in, which already
needs internet.

**Turning it off** needs the password and a code (or a recovery code).

## When the phone is lost

1. Use a recovery code, then set up the new phone.
2. No codes left, but still signed in somewhere: not enough by itself. Otherwise
   anyone at an unlocked till could remove the protection.
3. Neither: a support script that we run by hand after checking who is asking. It
   switches the second step off, signs every device out and writes an audit entry.

An emailed password reset does **not** remove the second step. If it did, the
protection would only be as strong as the mailbox.

## What changes in the code

| Part | Change |
| --- | --- |
| Database | `OwnerSecondStep` (user, encrypted secret, turned-on time, last used code step) and `RecoveryCode` (hashed code, used time). `Device` gains `secondStepUntil`. Needs one migration in both schema files. |
| Secret at rest | AES-256-GCM, as `paymentCredentials.crypto.js` does for payment keys, with its own key `SECOND_STEP_ENCRYPTION_KEY`. Without that key set, the feature is not offered. |
| Codes | RFC 6238 (SHA-1, 6 digits, 30 seconds, one step either side for clock drift), about 30 lines on Node's `crypto`. No new dependency. A code is accepted once. |
| Sign-in | Checked just before `issueAuthResponse`, in `login`, `googleLogin` and `completeNativeGoogleLogin`. The reply is `SECOND_STEP_REQUIRED` with a 5-minute signed token. `DEVICE_LIMIT_EXCEEDED` is raised later, inside `issueAuthResponse`, so the device-replacement screen also comes after the code. |
| Guessing | Wrong codes use the existing `SignInThrottle` counter under their own key: 5 tries, then a 15-minute pause. |
| Backups | The new tables are left out of shop backups, listed in the backup model policy. |
| Audit | Turned on, turned off, recovery code used, new codes made, support reset. |
| Screens | Set-up dialog and code screen in English and Hindi. The QR code uses the encoder already in `lib/qr`. `settings.security.twoFactorHelp` is replaced. |

## Tests that decide it is done

- The published RFC 6238 examples; an old, reused or far-off code is refused.
- No sign-in path (password, Google, native app, device replacement, a repeated
  registration) gives a session without the code once it is on.
- A recovery code works once. Making new ones cancels the old.
- A password reset leaves the second step on.
- A till that is already signed in keeps billing offline.
- The secret and the recovery codes appear in no log, backup or API reply after
  set-up.

## Order of work

1. Database, codes, sign-in check and tests, with no screen to turn it on.
2. Set-up and code screens in both languages.
3. Support script and a one-page guide for lost phones.

## Decisions for the owner of the product

- **Google sign-in:** ask for the code there too? Recommended yes. The app links a
  Google account by email address, so the mailbox alone would otherwise open the shop.
- **"Don't ask for 30 days" on a till:** recommended yes, off by default. Without
  it, owners who sign in often are likely to turn the whole thing off.
- **Password length with the second step on:** keep one rule for everyone.
  NIST SP 800-63B-4 allows 8 characters when a second step is used, but two
  different rules are harder to explain than they are worth.
