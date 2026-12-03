/* ============================================================
   Default key routes (v3.4) — mounted under /api/v1/auth/api-keys
   GET  /default        → default key info (no plaintext)
   POST /default/rotate → new key in, old one stops working
   JWT-only (like the rest of the api-keys module).
   ============================================================ */

import { Hono } from 'hono'
import type { Bindings, Variables } from '../types'
import { jwtAuth } from '../middleware/auth'
import { getDefaultKeyRow } from '../lib/db'
import { rotateDefaultKey } from '../lib/default-key'
import { publishEvent } from '../lib/events'

const app = new Hono<{ Bindings: Bindings; Variables: Variables }>()

app.use('*', jwtAuth)

app.get('/default', async (c) => {
  const user = c.get('user')
  if (!user) return c.json({ error: 'Unauthorized' }, 401)
  const row = await getDefaultKeyRow(c.env.DB, user.sub)
  return c.json({
    status: 'ok',
    default_key: row
      ? { id: row.id, name: row.name, key_class: 'owner', note: 'Plaintext is returned by login and rotate only.' }
      : { id: null, name: null, note: 'No default key yet — it is created at signup or by rotating.' },
    hint: 'POST /api/v1/auth/api-keys/default/rotate to re-issue (old plaintext dies)',
  })
})

app.post('/default/rotate', async (c) => {
  const user = c.get('user')
  if (!user) return c.json({ error: 'Unauthorized' }, 401)
  const plain = await rotateDefaultKey(c.env.DB, user.sub, c.env.JWT_SECRET)
  await publishEvent(c.env.DB, user.sub, 'api_key.created', { key_id: 'default', class: 'owner', rotated: true })
  return c.json({
    status: 'rotated',
    name: 'default',
    key: plain,
    permissions: ['read', 'write', 'admin'],
    warning: 'The previous default key is dead. Save this one.',
  })
})

export default app