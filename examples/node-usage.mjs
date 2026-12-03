/* ============================================================
   Example: use the Universal API Server from Node in ~20 lines.
   Run:  node examples/node-usage.mjs
   Needs the JS SDK: npm i uas-kestrel-12e461  (or point the
   import at ~/uas-kestrel-12e461/dist/index.js)
   ============================================================ */
import { UAS } from 'uas-kestrel-12e461'

const uas = new UAS({ baseURL: process.env.UAS_BASE_URL })

const login = await uas.auth.login({
  email: process.env.UAS_EMAIL ?? 'me@example.com',
  password: process.env.UAS_PASSWORD ?? 'StrongPass123!',
})
console.log('logged in as:', (await uas.auth.me()).email)

const item = await uas.items.create({ name: 'example-note', from: 'node-example' })
console.log('created item:', item.item?.id ?? item.id)

const reply = await uas.ai.chat({
  messages: [{ role: 'user', content: 'Say hi in five words' }],
  stream: false,
})
console.log('AI says:', reply.response)

await uas.items.remove(item.item?.id ?? item.id)
console.log('cleaned up — done')