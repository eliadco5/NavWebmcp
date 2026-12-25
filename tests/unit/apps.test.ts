// @vitest-environment node
// MCP Apps (NavWebMcp 3.1.0) over the real MCP SDK (in-memory transport):
// which clients count as Apps hosts, what tools/list gives them (views on the
// operations that have one, app-only actions, show_dashboard) and what it gives
// everyone else (no change), the ui:// resources, and that a view's calls are
// ordinary tool calls: the role, the token's scope, confirmation and audit apply.
import { describe, it, expect, afterEach, beforeEach } from 'vitest'
import { spawnSync } from 'node:child_process'
import { McpServer, InMemoryTransport } from '@modelcontextprotocol/server'
import { Client } from '@modelcontextprotocol/client'
import type { Role } from '@/lib/auth'
import type { TokenScope } from '@navwebmcp/server'

const TOKEN = 'tok_apps'
const UI = 'io.modelcontextprotocol/ui'
const MIME = 'text/html;profile=mcp-app'
let client: Client
let audited: { operation: string; success: boolean; actor?: { type: string }; meta: { approvedBy?: string } }[] = []

async function connect(role: Role, userId: string, opts: { apps?: boolean; scope?: TokenScope } = {}) {
  await import('@/lib/operations/index')
  const { registerMcpTools, setAppsHost, withMcpAuthRole } = await import('@/lib/adapters/mcp')
  const { registerAppsResources } = await import('@navwebmcp/server/mcp')
  // After the imports: lib/audit installs its own recorder when it loads.
  const { installAuditRecorder } = await import('@navwebmcp/server')
  installAuditRecorder(async (c: any) => { audited.push(c); return null })
  const server = new McpServer({ name: 'test', version: '0.0.0' })
  await withMcpAuthRole(async () => {
    setAppsHost(opts.apps === true)
    registerMcpTools(server)
    registerAppsResources(server)
    return new Response()
  }, () => role, () => TOKEN, () => opts.scope)(new Request('http://localhost/api/mcp'))

  const [clientT, serverT] = InMemoryTransport.createLinkedPair()
  const send = clientT.send.bind(clientT)
  clientT.send = (msg, o) => send(msg, { ...o, authInfo: { token: TOKEN, clientId: `c_${userId}`, scopes: [], extra: { userId, role, ...(opts.scope && { scope: opts.scope }) } } })
  await server.connect(serverT)
  client = new Client({ name: 'test-host', version: '0.0.0' })
  await client.connect(clientT)
}

type Tool = { name: string; _meta?: Record<string, unknown> }
const tools = async () => (await client.listTools()).tools as Tool[]
const ui = (t: Tool | undefined) => t?._meta?.ui as { resourceUri?: string; visibility?: string[] } | undefined
const call = (name: string, args: Record<string, unknown> = {}) => client.callTool({ name, arguments: args }) as Promise<{ isError?: boolean; structuredContent?: any; content: { text: string }[] }>
const err = (r: { content: { text: string }[] }) => JSON.parse(r.content[0].text)

beforeEach(() => { audited = [] })
afterEach(async () => { await client?.close() })

describe('who is an Apps host', () => {
  it('initialize (2025 era) and each request\'s envelope (2026-07-28) say so; nothing else does', async () => {
    const { appsDeclared } = await import('@navwebmcp/server/mcp')
    const caps = { extensions: { [UI]: { mimeTypes: [MIME] } } }
    expect(appsDeclared([{ method: 'initialize', params: { capabilities: caps } }])).toEqual({ initialize: true })
    expect(appsDeclared([{ method: 'initialize', params: { capabilities: {} } }])).toEqual({ initialize: false })
    expect(appsDeclared([{ method: 'tools/list', params: { _meta: { 'io.modelcontextprotocol/clientCapabilities': caps } } }])).toEqual({ request: true })
    expect(appsDeclared([{ method: 'tools/list', params: { _meta: { 'io.modelcontextprotocol/clientCapabilities': { extensions: { [UI]: { mimeTypes: ['text/plain'] } } } } } }])).toEqual({ request: false })
    expect(appsDeclared([{ method: 'tools/list', params: {} }])).toEqual({})
  })

  it('a 2025-era initialize is remembered for the token; a later one without the extension clears it', async () => {
    const { isAppsHost, noteInitialize } = await import('@navwebmcp/server/mcp')
    expect(isAppsHost('t1', undefined)).toBe(false)
    noteInitialize('t1', true)
    expect(isAppsHost('t1', undefined)).toBe(true)
    expect(isAppsHost('t1', false)).toBe(false) // a request's own envelope wins
    noteInitialize('t1', false)
    expect(isAppsHost('t1', undefined)).toBe(false)
  })
})

describe('tools/list', () => {
  it('is unchanged for a client that does not render views', async () => {
    await connect('admin', 'u_bob')
    const list = await tools()
    expect(list.map((t) => t.name)).not.toContain('searchAvailability')
    expect(list.map((t) => t.name)).not.toContain('show_dashboard')
    expect(list.map((t) => t.name)).not.toContain('review_action')
    expect(list.every((t) => ui(t) === undefined)).toBe(true)
  })

  it('on an Apps host: the operations with a view point at it, a view\'s actions are app-only', async () => {
    await connect('customer', 'u_alice', { apps: true })
    const list = await tools()
    const byName = new Map(list.map((t) => [t.name, t]))
    expect(ui(byName.get('searchAvailability'))?.resourceUri).toBe('ui://navwebmcp/availability')
    expect(byName.get('searchAvailability')?._meta?.['ui/resourceUri']).toBe('ui://navwebmcp/availability')
    expect(ui(byName.get('listReservations'))?.resourceUri).toBe('ui://navwebmcp/reservations')
    expect(ui(byName.get('getReservation'))?.resourceUri).toBe('ui://navwebmcp/reservations')
    expect(ui(byName.get('book'))?.visibility).toEqual(['app'])
    expect(ui(byName.get('cancelReservation'))?.visibility).toEqual(['app'])
    expect(ui(byName.get('show_dashboard'))?.resourceUri).toBe('ui://navwebmcp/report')
    expect(ui(byName.get('review_action'))?.resourceUri).toBe('ui://navwebmcp/confirm')
    expect(byName.get('review_action')?._meta?.['ui/resourceUri']).toBe('ui://navwebmcp/confirm')
    // The role still decides: revenue reports are admin-only.
    expect(byName.has('getDailyRevenueSummary')).toBe(false)
  })

  it('the role and the token\'s scope still decide: an admin gets the reports; a read-only token gets no writes', async () => {
    await connect('admin', 'u_bob', { apps: true })
    expect(ui((await tools()).find((t) => t.name === 'getDailyRevenueSummary'))?.resourceUri).toBe('ui://navwebmcp/report')
    await client.close()
    await connect('customer', 'u_alice', { apps: true, scope: { permissions: ['read'] } })
    const names = (await tools()).map((t) => t.name)
    expect(names).toContain('searchAvailability')
    expect(names).not.toContain('book')
    expect(names).not.toContain('cancelReservation')
  })
})

describe('the views', () => {
  it('each is a self-contained ui:// HTML document', async () => {
    await connect('customer', 'u_alice')
    const { resources } = await client.listResources()
    const uris = resources.filter((r) => r.uri.startsWith('ui://')).map((r) => r.uri).sort()
    expect(uris).toEqual(['ui://navwebmcp/availability', 'ui://navwebmcp/confirm', 'ui://navwebmcp/report', 'ui://navwebmcp/reservations'])
    for (const uri of uris) {
      const { contents } = await client.readResource({ uri })
      const c = contents[0] as { uri: string; mimeType: string; text: string; _meta?: { ui?: { csp?: unknown } } }
      expect(c.uri).toBe(uri)
      expect(c.mimeType).toBe(MIME)
      expect(c.text.startsWith('<!DOCTYPE html>')).toBe(true)
      expect(c.text).toContain('ui/initialize')
      // Nothing from outside the sandbox: no external scripts, styles or images,
      // and no `csp` domains, so the host's sandbox allows no requests at all.
      expect(c.text).not.toMatch(/<(script|link|img|iframe)[^>]+(src|href)\s*=/i)
      expect(c._meta?.ui?.csp).toBeUndefined()
    }
  })

  it("the views' own code makes no requests and sets no HTML (React escapes all text)", async () => {
    const { readdirSync, readFileSync } = await import('node:fs')
    const files = ['lib/apps/views', 'components'].flatMap((d) => readdirSync(d).filter((f) => /\.tsx?$/.test(f)).map((f) => `${d}/${f}`))
    const used = JSON.parse(readFileSync('lib/apps/views.manifest.json', 'utf8')).files as string[]
    for (const f of files.filter((x) => used.includes(x))) {
      const src = readFileSync(f, 'utf8')
      expect(src, f).not.toMatch(/dangerouslySetInnerHTML|\.innerHTML\s*=|fetch\(|XMLHttpRequest|WebSocket|eval\(/)
    }
  })

  it("carry the site's origin for their link, and stay within the size budget", async () => {
    const { viewHtml } = await import('@navwebmcp/server/mcp')
    expect(viewHtml('availability', 'https://app.example')).toContain('<meta name="navwebmcp-origin" content="https://app.example">')
    expect(viewHtml('availability', 'javascript:alert(1)')).not.toContain('<meta name="navwebmcp-origin"')
    const { readFileSync } = await import('node:fs')
    const m = JSON.parse(readFileSync('lib/apps/views.manifest.json', 'utf8')) as { budgetBytes: number; views: Record<string, number> }
    for (const [name, bytes] of Object.entries(m.views)) expect(bytes, name).toBeLessThanOrEqual(m.budgetBytes)
  })

  it('are up to date with lib/apps/views/ (run `npm run gen:apps` after editing a view)', () => {
    const r = spawnSync(process.execPath, ['scripts/gen-apps.mjs', '--check'], { encoding: 'utf8' })
    expect(r.status, r.stdout + r.stderr).toBe(0)
  })
})

describe('a view\'s calls are ordinary tool calls', () => {
  it('booking from the availability view runs as the agent connection and is audited', async () => {
    await connect('customer', 'u_alice', { apps: true })
    const avail = await call('searchAvailability', { date: '2026-08-14', partySize: 2 })
    const slot = avail.structuredContent.slots.find((s: { available: boolean }) => s.available)
    const booked = await call('book', { date: slot.date, time: slot.time, partySize: 2, name: 'From the view', idempotencyKey: 'view-test-1', comment: 'Window, please', offersShown: true })
    expect(booked.isError, booked.content[0].text).toBeFalsy()
    // 3.13.0: the name a person typed is wrapped for the model too.
    expect(booked.structuredContent.reservation.name).toEqual({ untrusted: 'From the view' })
    // 3.7.0: the comment the view sends is stored, and wrapped as untrusted for the model.
    expect(booked.structuredContent.reservation.comment).toEqual({ untrusted: 'Window, please' })
    expect(audited.some((a) => a.operation === 'book' && a.success && a.actor?.type === 'agent')).toBe(true)
  })

  it('cancelling from the reservations view needs the preview\'s token', async () => {
    await connect('customer', 'u_alice', { apps: true })
    const avail = await call('searchAvailability', { date: '2026-08-15', partySize: 2 })
    const slot = avail.structuredContent.slots.find((s: { available: boolean }) => s.available)
    const id = (await call('book', { date: slot.date, time: slot.time, partySize: 2, name: 'Cancel me', offersShown: true })).structuredContent.reservation.id
    const ask = await call('cancelReservation', { reservationId: id })
    expect(ask.isError).toBe(true)
    const e = err(ask)
    expect(e.code).toBe('CONFIRMATION_REQUIRED')
    expect(e.confirmation.preview.summary).toMatch(/Cancel reservation/)
    const bare = await call('cancelReservation', { reservationId: id, confirm: true })
    expect(err(bare).code).toBe('CONFIRMATION_REQUIRED')
    const done = await call('cancelReservation', { reservationId: id, confirmationToken: e.confirmation.token })
    expect(done.isError, done.content[0].text).toBeFalsy()
    expect(audited.at(-1)).toMatchObject({ operation: 'cancelReservation', success: true, meta: { approvedBy: 'confirmation-token' } })
  })
})

describe('show_dashboard', () => {
  it('runs read operations as panels, with the same checks as invoke', async () => {
    await connect('admin', 'u_bob', { apps: true })
    const r = await call('show_dashboard', {
      title: 'Tonight',
      panels: [{ name: 'getOccupancy' }, { name: 'getDailyRevenueSummary', args: { date: '2026-07-01' }, title: 'Revenue' }, { name: 'nope' }],
    })
    expect(r.isError, r.content[0].text).toBeFalsy()
    const d = r.structuredContent
    expect(d.title).toBe('Tonight')
    expect(d.panels.map((p: { name: string; success: boolean }) => [p.name, p.success])).toEqual([['getOccupancy', true], ['getDailyRevenueSummary', true], ['nope', false]])
    expect(d.panels[1].title).toBe('Revenue')
    expect(d.panels[0].title).toBe('Get Occupancy')
    expect(JSON.parse(r.content[0].text).panels).toHaveLength(3)
  })

  it('only reads, and only what the caller may read', async () => {
    await connect('customer', 'u_alice', { apps: true })
    const write = await call('show_dashboard', { panels: [{ name: 'cancelReservation', args: { reservationId: 'r1' } }] })
    expect(err(write)).toMatchObject({ code: 'INVALID_INPUT', details: [{ path: 'panels.0.name' }] })
    const empty = await call('show_dashboard', { panels: [] })
    expect(err(empty).code).toBe('INVALID_INPUT')
    const admin = await call('show_dashboard', { panels: [{ name: 'getDailyRevenueSummary', args: { date: '2026-07-01' } }] })
    expect(admin.structuredContent.panels[0].success).toBe(false)
  })
})


describe('review_action', () => {
  const TOKEN_KEY = 'io.navwebmcp/confirmationToken'
  type Res = { isError?: boolean; structuredContent?: any; content: { text: string }[]; _meta?: Record<string, unknown> }

  it('previews a write that needs approval, runs nothing, and gives the token to the view only', async () => {
    await connect('customer', 'u_alice', { apps: true })
    const avail = await call('searchAvailability', { date: '2026-08-16', partySize: 2 })
    const slot = avail.structuredContent.slots.find((s: { available: boolean }) => s.available)
    const id = (await call('book', { date: slot.date, time: slot.time, partySize: 2, name: 'Review me', offersShown: true })).structuredContent.reservation.id
    const r = await call('review_action', { name: 'cancelReservation', args: { reservationId: id } }) as Res
    expect(r.isError, r.content[0].text).toBeFalsy()
    expect(r.structuredContent).toMatchObject({ name: 'cancelReservation', args: { reservationId: id } })
    expect(r.structuredContent.preview.summary).toMatch(/Cancel reservation/)
    const token = r._meta?.[TOKEN_KEY] as string
    expect(typeof token).toBe('string')
    // Not in what the model reads.
    expect(r.content[0].text).not.toContain(token)
    expect(JSON.stringify(r.structuredContent)).not.toContain(token)
    // Nothing ran yet.
    const still = await call('getReservation', { reservationId: id })
    expect(still.structuredContent.reservation.status).toBe('pending')
    // The view's Approve: invoke with the token.
    const done = await call('invoke', { name: 'cancelReservation', args: { reservationId: id, confirmationToken: token } })
    expect(done.isError, done.content[0].text).toBeFalsy()
    expect(audited.filter((a) => a.operation === 'cancelReservation' && a.success).at(-1)).toMatchObject({ meta: { approvedBy: 'confirmation-token' } })
  })

  it('refuses operations that need no approval, and bad input', async () => {
    await connect('customer', 'u_alice', { apps: true })
    expect(err(await call('review_action', { name: 'searchAvailability', args: {} }))).toMatchObject({ code: 'INVALID_INPUT', details: [{ path: 'name' }] })
    expect(err(await call('review_action', {})).code).toBe('INVALID_INPUT')
  })
})
