import { createHmac, randomBytes } from 'node:crypto'
import type { Request, Response } from 'express'
import { isDirectLocalRequest, type AuthSession } from './authMiddleware.js'

const DEVICE_COOKIE = 'cw_history_device'
const SEED_PATTERN = /^[a-f\d]{64}$/

function edgeIdentity(req: Request): string[] {
  const assertion = req.headers['cf-access-jwt-assertion']
  if (typeof assertion !== 'string' || assertion.length > 16384) return []
  try {
    const payload = JSON.parse(Buffer.from(assertion.split('.')[1] ?? '', 'base64url').toString('utf8'))
    // This is a cache partition hint. The request must already pass the app's access checks.
    return typeof payload.iss === 'string' && typeof payload.sub === 'string' ? [payload.iss, payload.sub] : []
  } catch {
    return []
  }
}

export function serveHistoryCacheAccess(req: Request, res: Response, auth: AuthSession | null): void {
  res.setHeader('Cache-Control', 'private, no-store')
  let seed = auth?.currentSessionToken(req)
  const direct = isDirectLocalRequest(req) && !req.headers['cf-ray'] && !req.headers['x-forwarded-for']
  if (!seed && (direct || auth?.isRequestAuthorized(req))) {
    seed = req.headers.cookie?.split(';').map(cookie => cookie.trim())
      .find(cookie => cookie.startsWith(DEVICE_COOKIE + '='))?.slice(DEVICE_COOKIE.length + 1)
    if (!seed || !SEED_PATTERN.test(seed)) {
      seed = randomBytes(32).toString('hex')
      res.cookie(DEVICE_COOKIE, seed, {
        httpOnly: true, sameSite: 'strict', path: '/',
        secure: req.secure || req.headers['x-forwarded-proto'] === 'https',
        maxAge: 30 * 24 * 60 * 60 * 1000,
      })
    }
  }
  if (!seed) {
    res.sendStatus(401)
    return
  }
  const key = createHmac('sha256', seed).update(JSON.stringify(['codex-history-cache-v1', req.headers.host, ...edgeIdentity(req)]))
    .digest('base64url')
  res.json({ key })
}
