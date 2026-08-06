# Email, Password Reset & Write-Route Protection — `nodejs_mongoose` Project

This extends `session_cookie_flow.md` / `session_flow_diagrams.md` and the `README.md` (Auth & CSRF flow) with the three pieces those didn't cover: **outbound email via SendGrid**, the **password reset flow** (crypto tokens, two-step verification), and a consolidated look at **how every state-changing (POST) route in the app is actually protected**.

---

## What's new since the last README

| Change | Detail |
|---|---|
| Signup now sends a confirmation email | `postSignup` didn't touch email at all in the previous review — it now fires a "You are successfully signed up!" email via SendGrid after the user document saves |
| Password reset is fully implemented | `routes/auth.js` now has `GET/POST /reset` and `GET /reset/:token` + `POST /new-password` — not present in the earlier docs |
| `resetToken` / `resetTokenExpiration` added to the `User` schema | `models/user.js` |
| A second hardcoded live credential | The SendGrid API key sits in plaintext in `controllers/auth.js`, alongside the MongoDB URI already flagged in `app.js` — see [Things worth flagging](#things-worth-flagging) |

---

## Architecture Overview

```mermaid
flowchart TD
    Browser --> BP[bodyParser.urlencoded]
    BP --> STATIC[express.static]
    STATIC --> SESSION[express-session]
    SESSION --> CSRF[csurf\nvalidates _csrf on POST/PUT/DELETE/PATCH]
    CSRF --> FLASH[connect-flash]
    FLASH --> USERMW[User-loader middleware]
    USERMW --> LOCALS[res.locals: isAuthenticated, csrfToken]
    LOCALS --> ROUTES{Route}
    ROUTES -->|/login, /signup, /logout| AUTHR[auth routes — no isAuth]
    ROUTES -->|/reset, /reset/:token, /new-password| RESETR[reset routes — no isAuth]
    ROUTES -->|/cart, /orders, /create-order| SHOPR[shop routes — isAuth on protected ones]
    ROUTES -->|/admin/*| ADMINR[admin routes — isAuth on every route]
    AUTHR --> AC[auth.js controller]
    RESETR --> AC
    SHOPR --> CTRL[Controller]
    ADMINR --> CTRL
    AC -->|welcome email, reset link| SG[(SendGrid API)]
    AC --> Mongo[(MongoDB)]
    CTRL --> Mongo
```

> [!NOTE]
> The reset routes sit in the same bucket as `/login` and `/signup` — no `isAuth` — for the same reason: a user requesting a password reset is, by definition, not logged in yet. They're still CSRF-checked, just not auth-gated. This is covered in full in [POST / write-route protection](#post--write-route-protection) below.

---

## Key Components

| Component | File | Role |
|---|---|---|
| `nodemailer` | `controllers/auth.js` | Generic email-sending abstraction |
| `nodemailer-sendgrid-transport` | `controllers/auth.js` | Adapts `nodemailer` to call the SendGrid API instead of raw SMTP |
| `transporter` | `controllers/auth.js` (module scope) | Single shared SendGrid-backed transport, created once at file load |
| `crypto` (Node built-in) | `controllers/auth.js` | Generates the random reset token (`crypto.randomBytes`) |
| `user.resetToken` / `user.resetTokenExpiration` | `models/user.js` | Persisted on the user document; token is cleared after a successful reset |
| `postReset` / `getNewPassword` / `postNewPassword` | `controllers/auth.js` | The three-step reset handshake |

---

## 1 — Email Sending Infrastructure

```js
// controllers/auth.js — module scope, runs once when the file is first required
const transporter = nodemailer.createTransport(sendgridTransport({
  auth: {
    api_key: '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'
  }
}))
```

`nodemailer-sendgrid-transport` wraps this into something `nodemailer.createTransport` understands, so the rest of the file just calls `transporter.sendMail({...})` the same way it would for any SMTP provider — the SendGrid-specific part is fully contained in this one setup block.

There are exactly two places `transporter.sendMail` gets called:

| Trigger | Where | Email |
|---|---|---|
| Successful signup | `postSignup`, after `user.save()` resolves | "Successful signup!" confirmation |
| Password reset requested | `postReset`, after the token is saved to the user doc | Reset link containing the raw token |

```mermaid
sequenceDiagram
    participant Browser
    participant AuthController as auth.js
    participant MongoUsers as MongoDB (users)
    participant SendGrid as SendGrid API

    Note over Browser,SendGrid: --- Signup ---
    Browser->>AuthController: POST /signup (valid, new email)
    AuthController->>MongoUsers: new User({...}).save()
    MongoUsers-->>AuthController: saved
    AuthController-->>Browser: res.redirect('/login')
    AuthController->>SendGrid: sendMail({ to: email, subject: 'Successful signup!' })
    Note over AuthController,SendGrid: Fires AFTER the redirect already went out —\nfire-and-forget, response doesn't wait on this

    Note over Browser,SendGrid: --- Password reset request ---
    Browser->>AuthController: POST /reset (email)
    AuthController->>MongoUsers: user.resetToken = token\nuser.resetTokenExpiration = now+1hr\nuser.save()
    MongoUsers-->>AuthController: saved
    AuthController-->>Browser: res.redirect('/')
    AuthController->>SendGrid: sendMail({ to: email, html: '...link with token...' })
```

> [!IMPORTANT]
> Both emails are sent **after** the response has already been redirected — the user's browser moves on before SendGrid even confirms the send. That's a reasonable fire-and-forget pattern for a non-critical confirmation email, but it does mean a SendGrid outage or bad API key fails completely silently from the user's perspective (see [Things worth flagging](#things-worth-flagging) for what actually happens to that error today).

---

## 2 — Password Reset Flow

This is a two-stage handshake: **request** a reset (get emailed a link), then **use** that link to set a new password. Both stages independently verify the token against MongoDB — the token itself is the only thing proving the request is legitimate, since the user isn't authenticated at any point in this flow.

### 2a — Requesting a reset (`POST /reset`)

```mermaid
sequenceDiagram
    participant Browser
    participant CSRFMW as csurf
    participant AuthController as auth.js → postReset
    participant MongoUsers as MongoDB (users)
    participant SendGrid

    Browser->>CSRFMW: POST /reset\nbody: email, _csrf
    CSRFMW->>AuthController: next()
    AuthController->>AuthController: crypto.randomBytes(32) → token.toString('hex')
    AuthController->>MongoUsers: User.findOne({ email })
    alt No user with that email
        MongoUsers-->>AuthController: null
        AuthController->>AuthController: req.flash('error', 'No user found')
        Note over AuthController: return req.redirect('/reset') — bug, see flags below
    else User found
        MongoUsers-->>AuthController: user doc
        AuthController->>AuthController: user.resetToken = token\nuser.resetTokenExpiration = Date.now() + 3600000
        AuthController->>MongoUsers: user.save()
        MongoUsers-->>AuthController: saved
        AuthController-->>Browser: res.redirect('/')
        AuthController->>SendGrid: sendMail — link: /reset/{token}
    end
```

> [!NOTE]
> The success path doesn't tell the browser whether the email existed or not — it always redirects to `/`. That's actually good practice: it avoids leaking which emails are registered to anyone probing the reset form. The *error* path (no user found) breaks this a little by flashing a distinguishing message — worth knowing if that's an intentional trade-off or not.

### 2b — Using the reset link (`GET /reset/:token` → `POST /new-password`)

```mermaid
sequenceDiagram
    participant Browser
    participant AuthController as auth.js
    participant MongoUsers as MongoDB (users)

    Note over Browser,MongoUsers: --- Clicking the emailed link ---
    Browser->>AuthController: GET /reset/{token}
    AuthController->>MongoUsers: User.findOne({\n  resetToken: token,\n  resetTokenExpiration: { $gt: Date.now() }\n})
    MongoUsers-->>AuthController: user doc (or null if expired/invalid)
    AuthController-->>Browser: render new-password.ejs\nhidden fields: userId, passwordToken

    Note over Browser,MongoUsers: --- Submitting the new password ---
    Browser->>AuthController: POST /new-password\nbody: password, passwordToken, userId, _csrf
    AuthController->>MongoUsers: User.findOne({\n  resetToken: passwordToken,\n  resetTokenExpiration: { $gt: Date.now() },\n  _id: userId\n})
    MongoUsers-->>AuthController: user doc (re-validated — token could've expired\nin the gap between GET and POST)
    AuthController->>AuthController: bcrypt.hash(password, 12)
    AuthController->>AuthController: user.resetToken = undefined\nuser.resetTokenExpiration = undefined
    AuthController->>MongoUsers: user.save()
    MongoUsers-->>AuthController: saved
    AuthController-->>Browser: res.redirect('/login')
```

> [!IMPORTANT]
> The token gets validated **twice** — once on the `GET` that renders the form, and again on the `POST` that actually changes the password — rather than trusting the first check. This matters because there can be real time between the two: someone could open the reset link, get distracted, and submit the form an hour later after the token's already expired. Re-checking `resetTokenExpiration: { $gt: Date.now() }` on the `POST` closes that gap. It also means the token can't be reused — it's cleared (`= undefined`) the moment it's successfully consumed.

### 2c — Full reset lifecycle

```mermaid
stateDiagram-v2
    [*] --> Anonymous

    Anonymous --> ResetRequested : POST /reset (valid email)\ntoken generated, saved, emailed
    ResetRequested --> Anonymous : Token expires (1hr) — link is now dead

    ResetRequested --> ResettingPassword : GET /reset/:token\n(token still valid — form rendered)
    ResettingPassword --> Anonymous : POST /new-password succeeds\ntoken cleared, redirect to /login
    ResettingPassword --> Anonymous : POST /new-password — token expired\nin the gap between GET and POST
```

---

## 3 — POST / write-route protection

Every state-changing route in this app is guarded by up to **two independent layers**, and it's worth being explicit about which routes get which, since they don't always overlap the way you might assume.

- **Layer 1 — CSRF (`csurf`)**: applied globally in `app.js` to every request. By default it only actually *validates* POST/PUT/DELETE/PATCH — GET is exempt. Every route below gets this layer.
- **Layer 2 — `isAuth`**: applied per-route, only where the handler needs to know *who* is making the request. Routes reachable by a logged-out user (login, signup, reset) deliberately skip this — that's the whole point of them.

```mermaid
flowchart TD
    A([Incoming POST request]) --> B[csurf\nvalid _csrf in body?]
    B -->|No| C[throws EBADCSRFTOKEN\nfalls through to Express's default error handler]
    B -->|Yes| D{Route requires isAuth?}
    D -->|No — login/signup/logout/reset/new-password| E[Controller runs\nno req.user required]
    D -->|Yes — cart/orders/admin/*| F{req.session.isLoggedIn?}
    F -->|No| G[res.redirect('/login')]
    F -->|Yes| H[Controller runs\nreq.user available]
```

### Every POST route in the app, classified

| Route | CSRF | isAuth | Why |
|---|---|---|---|
| `POST /login` | ✅ | ❌ | must be reachable while logged out |
| `POST /signup` | ✅ | ❌ | must be reachable while logged out |
| `POST /logout` | ✅ | ❌ | destroying a session that isn't there is harmless |
| `POST /reset` | ✅ | ❌ | the entire point is to help a logged-out user |
| `POST /new-password` | ✅ | ❌ | user still isn't logged in at this point |
| `POST /cart` | ✅ | ✅ | needs a known user to attribute the cart to |
| `POST /cart-delete-item` | ✅ | ✅ | same |
| `POST /create-order` | ✅ | ✅ | same |
| `POST /admin/add-product` | ✅ | ✅ | admin-only |
| `POST /admin/edit-product` | ✅ | ✅ | admin-only |
| `POST /admin/delete-product` | ✅ | ✅ | admin-only |

> [!NOTE]
> `csurf`'s secret lives in `req.session` (session-mode, no separate cookie — see the previous README's CSRF section for the full mechanics). That means every one of these routes, auth-gated or not, depends on `express-session` having already hydrated `req.session` earlier in the middleware chain — which it has, since `session()` is registered before `csrfProtection` in `app.js`.

> [!WARNING]
> Neither `POST /login` nor `POST /reset` have any rate limiting. CSRF stops a *forged* request from a different origin, but does nothing to slow down repeated legitimate-looking POSTs from the same browser — someone could script through password or token guesses against either endpoint as fast as the server allows. Not something either of the earlier docs flagged since neither route existed to guess against yet; worth considering something like `express-rate-limit` on both now.

---

## 4 — Configuration Reference

| Option | Value | Effect |
|---|---|---|
| SendGrid `api_key` | hardcoded in `controllers/auth.js` | Authenticates the app to SendGrid's API — see flags below |
| `crypto.randomBytes(32)` | 32 bytes → 64 hex chars | Reset token — long enough that brute-forcing it directly isn't practical |
| `resetTokenExpiration` | `Date.now() + 3600000` | Token is valid for 1 hour from generation |
| Password reset link base URL | `http://localhost:3000` hardcoded | Only works in local dev — see flags below |
| `bcrypt.hash(password, 12)` | cost factor 12 | Same hashing used for both signup and password reset |
| Email `from` address | `everdeenkatniss067@gmail.com`, hardcoded | Same address used for both the welcome and reset emails |

---

## Things worth flagging

> [!WARNING]
> **A second live credential is hardcoded**, this time in `controllers/auth.js` — the SendGrid API key. This is on top of the MongoDB URI already flagged in the previous README. Same fix applies: pull it into an environment variable (e.g. `process.env.SENDGRID_API_KEY`) via a git-ignored `.env` file.

> [!WARNING]
> **`postReset` calls `req.redirect(...)` instead of `res.redirect(...)` in both its early-exit branches** (the `crypto.randomBytes` error callback, and the "no user found" branch). `req` doesn't have a `.redirect` method — this throws a `TypeError` inside a promise chain / callback with nothing catching it, so instead of showing the intended flash message, the request most likely just hangs with no response ever sent (Express 4's automatic error handling doesn't catch throws inside async callbacks the way it does synchronous route-handler code). Both should be `res.redirect('/reset')`.

> [!NOTE]
> **The reset link is hardcoded to `http://localhost:3000`.** Fine for local development, but this needs to come from an environment variable or request host before this goes anywhere else — right now every password-reset email sent from a deployed instance would still point recipients back to `localhost`.

> [!NOTE]
> **`postSignup`'s error handling has a redundant `.catch()`**:
> ```js
> .then(result => {...})
> .catch(err => { console.log(err) })
> .catch(err => { console.log(err) })
> ```
> The first `.catch` already handles any rejection and resolves normally afterward, so the second one can never fire — it's dead code, not a functional bug, just worth cleaning up.

> [!NOTE]
> **Still no server-side check that `confirmPassword` matches `password`** in `postSignup` — flagged in the previous README, unchanged here. `confirmPassword` is read from the body but never compared against anything.

> [!NOTE]
> **Still no CSRF error handler** registered in `app.js` — also unchanged from the previous review. With two more forms now submitting `_csrf` (`reset.ejs`, `new-password.ejs`), a stale or missing token on either surfaces the same raw Express default-error-handler stack trace rather than a flashed message. The fix suggested previously still applies as-is:
> ```js
> app.use((err, req, res, next) => {
>   if (err.code === 'EBADCSRFTOKEN') {
>     req.flash('error', 'Your session has expired. Please try again.');
>     return res.redirect('back');
>   }
>   next(err);
> });
> ```
