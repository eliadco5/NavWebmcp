// @vitest-environment node
// Asking for missing input over MCP (NavWebMcp 3.3.0): a client that can
// elicit gets a form per round (the free times as a choice list), answers it,
// and the call runs; one that can't gets INPUT_REQUIRED with the questions.
import { describe, it, expect, afterEach } from 'vitest'
import { McpServer, InMemoryTransport } from '@modelcontextprotocol/server'
import { Client } from '@modelcontextprotocol/client'

const TOKEN = 'tok_asks'
let client: Client

function futureDate(n: number): string {
  const d = new Date()
  d.setDate(d.getDate() + n)
  return d.toISOString().split('T')[0]
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function connect(opts: { elicit?: (req: any) => any; loaded?: string[] } = {}) {
  await import('@/lib/operations/index')
  const { registerMcpTools, withMcpAuthRole } = await import('@/lib/adapters/mcp')
  const { addLoaded } = await import('@navwebmcp/server')
  if (opts.loaded) addLoaded(TOKEN, opts.loaded)
  const server = new McpServer({ name: 't', version: '0' })
  await withMcpAuthRole(async () => { registerMcpTools(server); return new Response() }, () => 'customer', () => TOKEN)(new Request('http://x/api/mcp'))
  const [a, b] = InMemoryTransport.createLinkedPair()
  const send = a.send.bind(a)
  a.send = (msg, o) => send(msg, { ...o, authInfo: { token: TOKEN, clientId: 'c_asks', scopes: [], extra: { userId: 'u_alice', role: 'customer' } } })
  await server.connect(b)
  client = new Client({ name: 'asks-client', version: '0' }, opts.elicit ? { capabilities: { elicitation: {} } } : {})
  if (opts.elicit) client.setRequestHandler('elicitation/create', async (req) => opts.elicit!(req))
  await client.connect(a)
}

async function dateWithSlots(partySize = 2): Promise<string> {
  await import("@/lib/operations/index")
  const { execute } = await import('@navwebmcp/server')
  const { customerCtx } = await import('@/tests/helpers')
  for (let i = 1; i < 14; i++) {
    const date = futureDate(i)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const r = (await execute('searchAvailability', { date, partySize }, customerCtx)) as any
    if (r.success && r.data.slots.length > 0) return date
  }
  throw new Error('no date with open slots')
}

afterEach(async () => { await client?.close() })

describe('asking for missing input over MCP (3.3.0)', () => {
  it('two forms, then the booking: details first, then the free times as a choice list', async () => {
    const date = await dateWithSlots(2)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const forms: any[] = []
    await connect({
      elicit: (req) => {
        forms.push(req.params)
        const props = req.params.requestedSchema.properties
        if ('date' in props) return { action: 'accept', content: { date, partySize: 2, name: 'Form Filler' } }
        return { action: 'accept', content: { time: props.time.oneOf[0].const } }
      },
    })
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const r = (await client.callTool({ name: 'invoke', arguments: { name: 'book', args: {} } })) as any
    expect(forms).toHaveLength(2)
    expect(Object.keys(forms[0].requestedSchema.properties)).toEqual(['date', 'partySize', 'name'])
    expect(forms[0].requestedSchema.properties.partySize.type).toBe('integer')
    expect(forms[0].requestedSchema.required).toEqual(['date', 'partySize', 'name'])
    expect(forms[0].message).toMatch(/book a table/i)
    const time = forms[1].requestedSchema.properties.time
    expect(time.oneOf.length).toBeGreaterThan(0)
    expect(time.oneOf[0].title).toMatch(/seats/)
    expect(r.isError).toBeFalsy()
    expect(r.structuredContent.reservation).toMatchObject({ date, partySize: 2, name: 'Form Filler', time: time.oneOf[0].const })
  })

  it('works on the native tool too, not only through invoke', async () => {
    const date = await dateWithSlots(2)
    await connect({
      loaded: ['book'],
      elicit: (req) => {
        const props = req.params.requestedSchema.properties
        return 'time' in props
          ? { action: 'accept', content: { time: props.time.oneOf[0].const } }
          : { action: 'accept', content: { name: 'Native' } }
      },
    })
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const r = (await client.callTool({ name: 'book', arguments: { date, partySize: 2 } })) as any
    expect(r.isError).toBeFalsy()
    expect(r.structuredContent.reservation).toMatchObject({ date, name: 'Native' })
  })

  it('declining the form is INPUT_DECLINED, and nothing is booked', async () => {
    await connect({ elicit: () => ({ action: 'decline' }) })
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const r = (await client.callTool({ name: 'invoke', arguments: { name: 'book', args: {} } })) as any
    expect(r.isError).toBe(true)
    expect(JSON.parse(r.content[0].text).code).toBe('INPUT_DECLINED')
  })

  it('a client without elicitation gets INPUT_REQUIRED with the questions', async () => {
    await connect()
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const r = (await client.callTool({ name: 'invoke', arguments: { name: 'book', args: {} } })) as any
    expect(r.isError).toBe(true)
    const err = JSON.parse(r.content[0].text)
    expect(err.code).toBe('INPUT_REQUIRED')
    expect(err.input.ask.map((a: { field: string }) => a.field)).toEqual(['date', 'partySize', 'name'])
    expect(err.input.later).toEqual(['time'])
  })

  it('inside an invoke batch, the item carries INPUT_REQUIRED and no form is shown', async () => {
    let asked = 0
    await connect({ elicit: () => { asked++; return { action: 'decline' } } })
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const r = (await client.callTool({ name: 'invoke', arguments: { calls: [{ name: 'getContext' }, { name: 'book', args: {} }] } })) as any
    expect(asked).toBe(0)
    expect(r.structuredContent.results[1].error.code).toBe('INPUT_REQUIRED')
  })

  it('tools/list publishes book with the asked fields optional', async () => {
    await connect({ loaded: ['book'] })
    const book = (await client.listTools()).tools.find((t) => t.name === 'book')!
    expect(book.inputSchema.required ?? []).toEqual([])
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((book.inputSchema.properties as any).time.description).toMatch(/server asks for it/)
  })
})
