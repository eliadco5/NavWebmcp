// @vitest-environment node
// NavWebMcp 2.9.0 over the real MCP SDK (in-memory transport): the Events and
// Skills extensions in the server's capabilities, events/list and events/poll,
// skills/list, skills/get and resources/read, untrusted wrapping on a
// connection that asks for it, and load_tools returning the loaded set inline.
import { describe, it, expect, afterEach } from 'vitest'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { McpServer, InMemoryTransport } from '@modelcontextprotocol/server'
import { Client } from '@modelcontextprotocol/client'
import { z } from 'zod'
import type { Role } from '@/lib/auth'

const TOKEN = 'tok_ext'
let client: Client

async function connect(role: Role, userId: string, opts: { url?: string; loaded?: string[] } = {}) {
  await import('@/lib/operations/index')
  const { registerMcpTools, withMcpAuthRole } = await import('@/lib/adapters/mcp')
  const { registerEvents } = await import('@/lib/adapters/mcp-events')
  const { attachSkills } = await import('@/lib/skills')
  const { addLoaded } = await import('@navwebmcp/server')
  if (opts.loaded?.length) addLoaded(TOKEN, opts.loaded)

  const server = new McpServer({ name: 'test', version: '0.0.0' })
  await withMcpAuthRole(async () => {
    registerMcpTools(server)
    registerEvents(server)
    await attachSkills(server)
    return new Response()
  }, () => role, () => TOKEN)(new Request(opts.url ?? 'http://localhost/api/mcp'))

  const [clientT, serverT] = InMemoryTransport.createLinkedPair()
  const send = clientT.send.bind(clientT)
  clientT.send = (msg, o) => send(msg, { ...o, authInfo: { token: TOKEN, clientId: `c_${userId}`, scopes: [], extra: { userId, role } } })
  await server.connect(serverT)
  client = new Client({ name: 'test-client', version: '0.0.0' })
  await client.connect(clientT)
}

const Any = z.object({}).passthrough()
const rpc = (method: string, params: Record<string, unknown> = {}) => client.request({ method, params } as never, Any) as Promise<Record<string, unknown>>

afterEach(async () => { await client?.close() })

describe('capabilities', () => {
  it('advertises Events and Skills (with resources) as extensions', async () => {
    await connect('admin', 'u_bob')
    const caps = client.getServerCapabilities() as Record<string, unknown> & { extensions?: Record<string, unknown> }
    expect(caps.extensions).toHaveProperty(['io.modelcontextprotocol/events'])
    expect(caps.extensions).toHaveProperty(['io.modelcontextprotocol/skills'])
    expect(caps.resources).toBeDefined()
  })
})

describe('events over MCP', () => {
  it('events/list is role-scoped', async () => {
    await connect('customer', 'u_alice')
    const r = await rpc('events/list')
    expect((r.events as { name: string }[]).map((e) => e.name)).toEqual(['reservation.created', 'reservation.cancelled', 'action.completed'])
  })

  it('events/poll starts from now, then delivers a write made through tools/call', async () => {
    await connect('customer', 'u_alice', { loaded: ['searchAvailability', 'createReservation'] })
    const start = await rpc('events/poll', { name: 'reservation.created', arguments: {}, cursor: null })
    // resultType is the SDK codec's to handle; callers don't see it.
    expect(start).toMatchObject({ events: [], truncated: false, hasMore: false })
    const avail = await client.callTool({ name: 'searchAvailability', arguments: { date: '2026-12-02', partySize: 2 } })
    const slotId = (avail.structuredContent as { slots: { id: string }[] }).slots[0].id
    await client.callTool({ name: 'createReservation', arguments: { slotId, name: 'Over MCP', partySize: 2 } })
    const next = await rpc('events/poll', { name: 'reservation.created', arguments: {}, cursor: start.cursor })
    expect((next.events as { data: { guestName: unknown } }[]).map((e) => e.data.guestName)).toEqual([{ untrusted: 'Over MCP' }])
  })

  it('answers the extension error codes', async () => {
    await connect('customer', 'u_alice')
    await expect(rpc('events/poll', { name: 'task.assigned' })).rejects.toMatchObject({ code: -32024 })
    await expect(rpc('events/poll', { name: 'no.such' })).rejects.toMatchObject({ code: -32023 })
    await expect(rpc('events/poll', { name: 'reservation.created', arguments: { x: 1 } })).rejects.toMatchObject({ code: -32602 })
    // 3.5.0: events/stream exists now; a forbidden type is refused before any stream opens.
    await expect(rpc('events/stream', { name: 'task.assigned' })).rejects.toMatchObject({ code: -32024 })
    // 3.4.0: events/subscribe exists now; without a delivery it is a bad request, not an unknown method.
    await expect(rpc('events/subscribe', { name: 'reservation.created' })).rejects.toMatchObject({ code: -32602 })
  })
})

describe('skills over MCP', () => {
  const URI = 'skill://navwebmcp-agent/SKILL.md'

  it('skills/list returns the agent skill with a manifest whose digest and size match the served bytes', async () => {
    await connect('customer', 'u_alice')
    const list = await rpc('skills/list')
    const skills = list.skills as { uri: string; frontmatter: Record<string, unknown>; resources: { uri: string; digest: string; size: number }[] }[]
    expect(skills.map((s) => s.uri)).toEqual([URI])
    expect(skills[0].frontmatter.name).toBe('navwebmcp-agent')
    const read = await client.readResource({ uri: URI })
    const text = (read.contents[0] as { text: string }).text
    const bytes = Buffer.from(text, 'utf8')
    const entry = skills[0].resources.find((r) => r.uri === URI)!
    expect(entry.size).toBe(bytes.length)
    expect(entry.digest).toBe(`sha256:${createHash('sha256').update(bytes).digest('hex')}`)
    // The bytes are the skill file in the repo (line endings normalised).
    expect(text).toBe(readFileSync('skills/navwebmcp-agent/SKILL.md', 'utf8').replace(/\r\n/g, '\n'))
  })

  it('skills/get returns the same entry; an unknown skill is -32602', async () => {
    await connect('customer', 'u_alice')
    const got = await rpc('skills/get', { uri: URI })
    expect((got.skill as { uri: string }).uri).toBe(URI)
    await expect(rpc('skills/get', { uri: 'skill://nope/SKILL.md' })).rejects.toMatchObject({ code: -32602 })
  })
})

describe('untrusted wrapping (the default since 3.0.0)', () => {
  const PREFS = { name: 'getGuestPreferences', arguments: { guestId: 'g_001' } }

  it('?untrusted=plain opts out: free text stays a string, and tools/list says so', async () => {
    await connect('support', 'u_carol', { url: 'http://localhost/api/mcp?untrusted=plain', loaded: ['getGuestPreferences'] })
    const r = await client.callTool(PREFS)
    expect(typeof (r.structuredContent as { preferences: { specialNotes: unknown } }).preferences.specialNotes).toBe('string')
    const { tools } = await client.listTools()
    const schema = tools.find((t) => t.name === 'getGuestPreferences')!.outputSchema as { properties: { preferences: { properties: { specialNotes: { type: string } } } } }
    expect(schema.properties.preferences.properties.specialNotes.type).toBe('string')
  })

  it('is on by default: free text is wrapped in structuredContent and the text block, and tools/list says so', async () => {
    await connect('support', 'u_carol', { loaded: ['getGuestPreferences'] })
    const r = await client.callTool(PREFS)
    expect(r.isError).toBeFalsy()
    const notes = (r.structuredContent as { preferences: { specialNotes: unknown } }).preferences.specialNotes
    expect(notes).toEqual({ untrusted: expect.any(String) })
    expect((r.content as { text: string }[])[0].text).toContain('"untrusted"')
    const { tools } = await client.listTools()
    const schema = tools.find((t) => t.name === 'getGuestPreferences')!.outputSchema as { properties: { preferences: { properties: { specialNotes: { type: string } } } } }
    expect(schema.properties.preferences.properties.specialNotes.type).toBe('object')
  })

  it('wraps what invoke relays, single and batch, by each operation\'s own schema', async () => {
    await connect('support', 'u_carol', { url: 'http://localhost/api/mcp?untrusted=wrap' })
    const one = await client.callTool({ name: 'invoke', arguments: { name: 'getGuestPreferences', args: { guestId: 'g_001' } } })
    expect((one.structuredContent as { preferences: { specialNotes: unknown } }).preferences.specialNotes).toEqual({ untrusted: expect.any(String) })
    const batch = await client.callTool({ name: 'invoke', arguments: { calls: [{ name: 'listShiftNotes', args: {} }, { name: 'getGuestPreferences', args: { guestId: 'g_001' } }] } })
    const results = (batch.structuredContent as { results: { data: Record<string, unknown> }[] }).results
    const notes = (results[0].data as { notes: { note: unknown }[] }).notes
    expect(notes.length).toBeGreaterThan(0)
    for (const n of notes) expect(n.note).toEqual({ untrusted: expect.any(String) })
    expect((results[1].data as { preferences: { specialNotes: unknown } }).preferences.specialNotes).toEqual({ untrusted: expect.any(String) })
  })

  it('describe_tool on a wrap connection shows the wrapped output schema', async () => {
    await connect('support', 'u_carol', { url: 'http://localhost/api/mcp?untrusted=wrap' })
    const r = await client.callTool({ name: 'describe_tool', arguments: { name: 'getGuestPreferences' } })
    const out = (r.structuredContent as { outputSchema: { properties: { preferences: { properties: { specialNotes: { type: string } } } } } }).outputSchema
    expect(out.properties.preferences.properties.specialNotes.type).toBe('object')
  })
})

describe('load_tools (2.9.0)', () => {
  it('returns the loaded set inline, without repeating the schemas tools/list carries', async () => {
    await connect('support', 'u_carol')
    const r = await client.callTool({ name: 'load_tools', arguments: { names: ['getGuest', 'getGuestPreferences', 'nope'] } })
    const data = r.structuredContent as { loaded: string[]; results: { status: string }[] }
    expect(data.loaded).toEqual(['getGuest', 'getGuestPreferences'])
    expect(data.results.map((x) => x.status)).toEqual(['LOADED', 'LOADED', 'UNKNOWN_TOOL'])
    expect(JSON.stringify(data)).not.toContain('inputSchema')
    const u = await client.callTool({ name: 'unload_tools', arguments: { names: ['getGuest'] } })
    expect((u.structuredContent as { loaded: string[] }).loaded).toEqual(['getGuestPreferences'])
  })
})
