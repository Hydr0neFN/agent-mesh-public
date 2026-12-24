// The auth gate of the public (Cloudflare) listener, for code that adds routes to it (docs/MOBILE.md).
// STABLE INTERFACE - keep the names and signatures:
//
//   requirePhone(req, { fresh = false }) -> { node, session }
//     Throws HttpError(401 login_required) without a valid passkey session, and with fresh: true
//     HttpError(403 fresh_assertion_required) unless a WebAuthn assertion (login or step-up) happened
//     within the last 5 minutes. `node` is the phone identity ('my-phone' by default), `session` the
//     chat session name ('mobile').
//
//   registerPublicRoute(method, path, handler, { fresh = false })
//     Adds a route to the public listener. The listener authenticates the passkey cookie, applies the CSRF
//     rules (JSON content type, exact Origin, same-origin fetch metadata) to non-GET methods, checks
//     freshness when `fresh`, then calls  handler({ req, res, url, phone, readJson })  where phone is
//     the requirePhone() result and readJson(limit?) parses the body (default 1 MiB).
//     Return { status, body } to have it sent as JSON, or null after writing the response yourself.
//     Built-in routes win; a route registered twice replaces the earlier one. Paths must start with
//     /v1/ or /chat/ and may not contain a query string.
//
//   Re-auth (fresh assertion without signing in again): POST /chat/reauth {} -> { challenge_id, options };
//   POST /chat/reauth { challenge_id, response } (same WebAuthn response shape as /chat/login/verify) stamps
//   the session. Both need the session cookie. After it, `fresh` routes work for 5 minutes.
//   (/chat/stepup/options and /chat/stepup/verify are the same thing as two endpoints.)
//
// Everything unauthenticated is 401 before a handler is reached; the hub's own surface stays 404 there.

export class HttpError extends Error {
  constructor(status, code, message) { super(message ?? code); this.status = status; this.code = code }
}

export const FRESH_MS = 5 * 60_000
export const PHONE_SESSION = 'mobile'

// req.phoneSession is set by the listeners: { node, id, fresh }. Public listener: once the passkey cookie is
// valid. Tailnet listener: when whois says the caller is the phone node (remote_phone_node); there is no
// passkey assertion on that origin (WebAuthn is bound to the public hostname), so fresh is always false.
export function requirePhone(req, { fresh = false } = {}) {
  const s = req?.phoneSession
  if (!s) throw new HttpError(401, 'login_required', 'sign in required')
  if (fresh && !s.fresh) throw new HttpError(403, 'fresh_assertion_required', 'confirm with your passkey (POST /chat/stepup/options, then /chat/stepup/verify)')
  return { node: s.node, session: PHONE_SESSION }
}

const routes = new Map()      // "METHOD /path" -> { handler, fresh }

export function registerPublicRoute(method, path, handler, { fresh = false } = {}) {
  const m = String(method).toUpperCase()
  if (!/^(GET|POST|PUT|PATCH|DELETE)$/.test(m)) throw new Error(`registerPublicRoute: bad method ${method}`)
  if (typeof path !== 'string' || !/^\/(v1|chat)\/[A-Za-z0-9._\/-]*$/.test(path)) throw new Error(`registerPublicRoute: bad path ${path}`)
  if (typeof handler !== 'function') throw new Error('registerPublicRoute: handler must be a function')
  routes.set(`${m} ${path}`, { handler, fresh: fresh === true })
}
export const lookupPublicRoute = route => routes.get(route) ?? null
export const clearPublicRoutes = () => routes.clear()      // tests
