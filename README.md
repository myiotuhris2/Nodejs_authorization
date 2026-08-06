# Authentication & CSRF Flow — `nodejs_mongoose` Project

This extends `session_cookie_flow.md` / `session_flow_diagrams.md` to cover the parts of the pipeline those docs didn't: **signup**, **route-level auth gating (`is-auth`)**, and **CSRF protection**, which sits in the middleware chain on every request alongside session handling.

---

## Architecture Overview

```mermaid
flowchart TD
    Browser --> BP[bodyParser.urlencoded]
    BP --> STATIC[express.static]
    STATIC --> SESSION[express-session\nreads/creates req.session]
    SESSION --> CSRF[csurf\nvalidates _csrf on state-changing requests]
    CSRF --> FLASH[connect-flash\nreads one-time error messages]
    FLASH --> USERMW["User-loader middleware (app.js)\nreq.session.user → User.findById → req.user"]
    USERMW --> LOCALS["res.locals middleware\nisAuthenticated = req.session.isLoggedIn\ncsrfToken = req.csrfToken()"]
    LOCALS --> ROUTES{Route}
    ROUTES -->|/admin/*| ADMINR["admin routes\nisAuth on every route"]
    ROUTES -->|/cart, /orders, /create-order| SHOPR["shop routes\nisAuth on protected routes only"]
    ROUTES -->|/login, /signup, /logout| AUTHR[auth routes\nno isAuth — must be reachable while logged out]
    ADMINR --> CTRL[Controller]
    SHOPR --> CTRL
    AUTHR --> CTRL
    CTRL --> Mongo[(MongoDB)]
```

> [!NOTE]
> `csurf` and the user-loader both sit **before** the route handlers, on every request — not just auth routes. `is-auth`, by contrast, is applied per-route (`routes/admin.js`, `routes/shop.js`), which is why `/products` is browsable while logged out but `/cart` isn't.

---

## Key Components

| Component | File | Role |
|---|---|---|
| `express-session` | `app.js` | Creates/reads `req.session`, signs the session ID cookie |
| `csurf` | `app.js` | Generates and validates the CSRF token, stored in the session |
| `connect-flash` | `app.js` | One-request-lifetime error messages (`req.flash('error', ...)`) |
| User-loader middleware | `app.js` L47–54 | Rehydrates `req.user` (full Mongoose doc) from `req.session.user._id` on every request |
| `res.locals` middleware | `app.js` L56–60 | Exposes `isAuthenticated` and `csrfToken` to every EJS view |
| `is-auth` | `middleware/is-auth.js` | Route guard — redirects to `/login` if `req.session.isLoggedIn` is falsy |
| `auth.js` (controller) | `controllers/auth.js` | `getLogin`, `getSignup`, `postLogin`, `postSignup`, `postLogout` |
| `bcryptjs` | `controllers/auth.js` | Password hashing (`bcrypt.hash` on signup, `bcrypt.compare` on login) |

---

## 1 — Signup Flow (POST /signup)

```mermaid
sequenceDiagram
    participant Browser
    participant CSRFMW as csurf middleware
    participant AuthController as auth.js → postSignup
    participant MongoUsers as MongoDB (users)

    Browser->>CSRFMW: POST /signup\nbody: email, password, confirmPassword, _csrf
    CSRFMW->>CSRFMW: Validate _csrf against session secret
    CSRFMW->>AuthController: next()

    AuthController->>MongoUsers: User.findOne({ email })
    alt Email already registered
        MongoUsers-->>AuthController: existing user doc
        AuthController->>AuthController: req.flash('error', 'Email already exists!')
        AuthController-->>Browser: res.redirect('/signup')
    else Email is free
        MongoUsers-->>AuthController: null
        AuthController->>AuthController: bcrypt.hash(password, 12)
        AuthController->>MongoUsers: new User({ email, password: hashed, cart: {items:[]} }).save()
        MongoUsers-->>AuthController: saved
        AuthController-->>Browser: res.redirect('/login')
    end
```

> [!NOTE]
> Signup does **not** log the user in automatically — it redirects to `/login`, which requires a second round trip through the login flow below. `confirmPassword` is read from the body but there's no visible server-side check that it matches `password` in `postSignup` — worth confirming that validation lives elsewhere (client-side only) or adding a check here, since right now a typo'd confirmation field wouldn't block signup.

---

## 2 — Login Flow (POST /login)

```mermaid
sequenceDiagram
    participant Browser
    participant CSRFMW as csurf middleware
    participant AuthController as auth.js → postLogin
    participant MongoUsers as MongoDB (users)
    participant MongoSessions as MongoDB (sessions)

    Browser->>CSRFMW: POST /login\nbody: email, password, _csrf
    CSRFMW->>CSRFMW: Validate _csrf against session secret
    CSRFMW->>AuthController: next()

    AuthController->>MongoUsers: User.findOne({ email })
    alt No user with that email
        MongoUsers-->>AuthController: null
        AuthController->>AuthController: req.flash('error', 'Invalid email or password!')
        AuthController-->>Browser: res.redirect('/login')
    else User found
        MongoUsers-->>AuthController: user doc (incl. hashed password)
        AuthController->>AuthController: bcrypt.compare(password, user.password)
        alt Password matches
            AuthController->>AuthController: req.session.isLoggedIn = true\nreq.session.user = user
            AuthController->>MongoSessions: req.session.save(cb)
            MongoSessions-->>AuthController: saved ✓
            AuthController-->>Browser: res.redirect('/')\nSet-Cookie: connect.sid=...
        else Password mismatch
            AuthController->>AuthController: req.flash('error', 'Invalid email or password!')
            AuthController-->>Browser: res.redirect('/login')
        end
    end
```

> [!IMPORTANT]
> The CSRF check happens **before** `postLogin` even runs. A submitted login form with a missing/stale `_csrf` token never reaches the credential check at all — it's rejected earlier in the chain (see the CSRF section below for what that rejection currently looks like).

---

## 3 — Accessing a Protected Route (`is-auth`)

This is the piece the earlier session docs didn't cover — how a request to something like `/cart` or `/admin/products` gets gated, distinct from the user-loader that just *populates* `req.user`.

```mermaid
flowchart TD
    A([Request: GET /cart]) --> B[express-session\nhydrates req.session from cookie]
    B --> C[csurf\nvalidates token — GET requests are read-only, typically skipped by csurf's default method whitelist]
    C --> D["User-loader middleware\nreq.session.user exists? → req.user = Mongoose doc"]
    D --> E{"Route's own is-auth middleware\nreq.session.isLoggedIn truthy?"}
    E -->|No| F[res.redirect('/login')]
    E -->|Yes| G[Controller runs\nreq.user available with live cart data]
    G --> H[res.render(...)]
```

> [!NOTE]
> `is-auth` and the user-loader middleware check **different things** and can disagree: the user-loader only checks `req.session.user` exists to decide whether to populate `req.user`; `is-auth` checks `req.session.isLoggedIn` to decide whether to allow the request through at all. In this codebase they're set together in `postLogin`, so they stay in sync — but it's worth knowing they're two separate reads of session state, not one shared check.

---

## 4 — Logout Flow (POST /logout)

```mermaid
sequenceDiagram
    participant Browser
    participant CSRFMW as csurf middleware
    participant AuthController as auth.js → postLogout
    participant MongoSessions as MongoDB (sessions)

    Browser->>CSRFMW: POST /logout\nCookie: connect.sid=...\nbody: _csrf
    CSRFMW->>CSRFMW: Validate _csrf against session secret
    CSRFMW->>AuthController: next()
    AuthController->>MongoSessions: req.session.destroy(cb)
    MongoSessions-->>AuthController: session document deleted
    AuthController-->>Browser: res.redirect('/')
```

> [!WARNING]
> `postLogout` doesn't call `res.clearCookie('connect.sid')`. The session **document** is deleted from MongoDB, but the browser still holds the old `connect.sid` cookie value. On the next request, `express-session` looks that ID up, finds nothing in the store, and silently falls back to a fresh anonymous session — functionally correct (the user is logged out), but the stale cookie lingers in the browser rather than being explicitly expired. Adding `res.clearCookie('connect.sid')` alongside `destroy()` would make this cleaner and is a common hardening step.

---

## 5 — Full Lifecycle (Signup → Login → Protected Access → Logout)

```mermaid
stateDiagram-v2
    [*] --> Anonymous

    Anonymous --> SigningUp : GET /signup
    SigningUp --> Anonymous : postSignup success\n(redirects to /login, not auto-logged-in)

    Anonymous --> LoggingIn : POST /login
    LoggingIn --> Authenticated : Credentials valid\nSession saved, Set-Cookie sent
    LoggingIn --> Anonymous : Credentials invalid\nFlash error, redirect /login

    Authenticated --> Authenticated : Protected request\n(is-auth passes → controller runs)
    Authenticated --> Anonymous : POST /logout\nsession.destroy()\n(cookie itself not explicitly cleared)
```

---

## 6 — CSRF Protection

### What CSRF is, in this app's terms

Cross-Site Request Forgery exploits the fact that browsers attach cookies **automatically** to every request to a domain, regardless of which site the request originated from. If a logged-in user's browser is tricked into submitting a form — hosted on an attacker's page — that points at, say, `POST /cart-delete-item` on this app, the browser will happily attach the real `connect.sid` session cookie. Without a CSRF check, the server would see a validly-authenticated request and act on it, even though the actual user never clicked anything on this app's own pages.

The fix: require a second, unpredictable value — the CSRF token — that only a page actually served *by this app* would know to embed in its form. An attacker's page can forge the cookie-carrying request, but can't guess the token.

### How `csurf` is wired up here

```js
// app.js
const csrfProtection = csrf();   // no `cookie` option → secret is stored in req.session
app.use(csrfProtection);
...
app.use((req, res, next) => {
    res.locals.csrfToken = req.csrfToken();   // exposed to every EJS view
    next();
});
```

Because `csrf()` is called with **no options**, `csurf` defaults to session-mode: it stores its secret inside `req.session` (piggybacking on the same MongoDB-backed session store `express-session` already set up), rather than in its own separate cookie.

```mermaid
sequenceDiagram
    participant Browser
    participant Session as express-session
    participant CSRFMW as csurf middleware
    participant View as EJS view (res.locals)
    participant Route as Any POST route (login/signup/logout/cart/etc.)

    Note over Browser,Session: --- Rendering a form (GET) ---
    Browser->>Session: GET /login (or any page with a form)
    Session->>Session: Ensure req.session exists\n(creates one if missing)
    Session->>CSRFMW: next()
    CSRFMW->>Session: Read (or generate) csrfSecret in req.session
    CSRFMW->>View: req.csrfToken()\nderived from secret + random salt
    View->>View: res.locals.csrfToken = token
    View-->>Browser: Rendered HTML with\n<input type="hidden" name="_csrf" value="...">

    Note over Browser,Route: --- Submitting the form (POST) ---
    Browser->>Session: POST /login\nbody includes _csrf field\nCookie: connect.sid=...
    Session->>Session: Hydrate req.session (same csrfSecret as above)
    Session->>CSRFMW: next()
    CSRFMW->>CSRFMW: Recompute expected token from session secret\nCompare against body._csrf
    alt Token valid
        CSRFMW->>Route: next()
        Route-->>Browser: Normal response
    else Token missing/invalid/expired
        CSRFMW-->>Browser: throws EBADCSRFTOKEN error
    end
```

### Where the token is embedded

Every state-changing form in the app carries it as a hidden field:

| Form | File |
|---|---|
| Login | `views/auth/login.ejs` |
| Signup | `views/auth/signup.ejs` |
| Logout | `views/includes/navigation.ejs` (×2 — desktop/mobile nav) |
| Add to cart | `views/includes/add-to-cart.ejs` |
| Cart item delete | `views/shop/cart.ejs` (×2) |
| Admin add/edit product | `views/admin/products.ejs`, `views/admin/edit-product.ejs` |

```html
<input type="hidden" name="_csrf" value="<%= csrfToken %>">
```

> [!WARNING]
> There's no dedicated CSRF error handler registered in `app.js` — `controllers/error.js` only exports `get404`, and no 4-argument `(err, req, res, next)` error middleware is registered anywhere. When `csurf` rejects a bad/missing token, the thrown `EBADCSRFTOKEN` error falls through to **Express's built-in default error handler**, which returns a raw stack-trace HTML page rather than something like a flashed "session expired, please retry" message. Worth adding an explicit error handler for this — the fix is small:
> ```js
> app.use((err, req, res, next) => {
>   if (err.code === 'EBADCSRFTOKEN') {
>     req.flash('error', 'Your session has expired. Please try again.');
>     return res.redirect('back');
>   }
>   next(err);
> });
> ```

---

## 7 — Configuration Reference

| Option | Value | Effect |
|---|---|---|
| `csrf()` | called with no options | Secret stored in `req.session` (not a separate cookie) |
| `_csrf` field name | `_csrf` | `csurf`'s default body-field name it checks on POST/PUT/DELETE/PATCH |
| GET/HEAD/OPTIONS | not validated | `csurf` only checks state-changing HTTP methods by default |
| `bcrypt.hash(password, 12)` | cost factor 12 | Salt rounds for password hashing on signup |
| `req.session.isLoggedIn` | boolean | Single source of truth `is-auth` reads to gate routes |
| `connect-flash` | `req.flash('error', msg)` | One-time message surfaced on the very next render, then cleared |

---

## Things worth flagging while reviewing this flow

> [!WARNING]
> **Live database credentials are hardcoded in `app.js`** (both the `MongoDBStore` `uri` and the `mongoose.connect(...)` call use the same plaintext connection string, including username and password). If this repo is ever pushed to a public GitHub remote, that's a live credential leak. Worth moving to an environment variable (`process.env.MONGO_URI`) with a `.env` file that's git-ignored, even for a learning project — it's a good habit to build now rather than retrofit later.
