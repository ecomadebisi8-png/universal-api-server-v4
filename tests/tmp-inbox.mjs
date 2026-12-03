/* inbox feature smoke, staged: setup | fire | read */
const B = 'https://universal-api-server-v3.ecomadebisi8-94e.workers.dev'
const run = 'i' + Date.now().toString(36)
const J = async (m, p, h = {}, b) => {
  const r = await fetch(B + p, { method: m, headers: { 'Content-Type': 'application/json', ...h }, body: b ? JSON.stringify(b) : undefined })
  return { s: r.status, d: await r.json().catch(() => null) }
}

if (process.argv[2] === 'setup') {
  const reg = await J('POST', '/api/v1/auth/register', {}, { email: `${run}@ex.com`, password: 'InboxPass1!' })
  const t = reg.d?.access_token
  const wh = await J('POST', '/api/v1/webhooks', { Authorization: `Bearer ${t}` }, { url: `${B}/api/v1/webhooks/inbox`, events: ['item.created'], description: 'inbox smoke' })
  const fs = await import('node:fs')
  fs.writeFileSync('tests/tmp-inbox-ctx.json', JSON.stringify({ token: t, wh: wh.d?.webhook?.id, secret: wh.d?.webhook?.secret }))
  console.log('token:', !!t, 'webhook:', wh.s, wh.d?.webhook?.id, 'secret shown:', !!wh.d?.webhook?.secret)
} else if (process.argv[2] === 'fire') {
  const fs = await import('node:fs')
  const ctx = JSON.parse(fs.readFileSync('tests/tmp-inbox-ctx.json', 'utf8'))
  const test = await J('POST', `/api/v1/webhooks/${ctx.wh}/test`, { Authorization: `Bearer ${ctx.token}` })
  console.log('signed test →', test.s, JSON.stringify(test.d))
  const item = await J('POST', '/api/v1/db/items', { Authorization: `Bearer ${ctx.token}` }, { name: 'inbox-' + run })
  console.log('real event (item.created) →', item.s, item.d?.id)
} else if (process.argv[2] === 'read') {
  const fs = await import('node:fs')
  const ctx = JSON.parse(fs.readFileSync('tests/tmp-inbox-ctx.json', 'utf8'))
  const inbox = await J('GET', '/api/v1/webhooks/inbox', { Authorization: `Bearer ${ctx.token}` })
  console.log('inbox rows:', inbox.d?.count)
  for (const d of inbox.d?.deliveries ?? []) {
    console.log(` - ${d.event_type} verified=${d.verified ? 'YES' : 'NO: ' + (d.receive_note ?? '?')} sig=${(d.signature ?? 'none').slice(0, 20)}`)
  }
}