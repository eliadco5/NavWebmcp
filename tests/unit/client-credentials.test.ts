// @vitest-environment node
// OAuth client credentials for services (NavWebMcp 3.11.0): an admin registers
// a service client (secret or public keys); it gets short-lived service tokens
// at /api/oauth/token with grant_type=client_credentials, authenticating with
// its secret or a JWT assertion (RFC 7523, private_key_jwt). The tokens work on
// /api/service/call and on MCP, where a service reaches only its listed public
// operations, runs as itself and is never asked to elicit.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import crypto from 'node:crypto'
import { NextRequest } from 'next/server'
import { McpServer, InMemoryTransport } from '@modelcontextprotocol/server'
import { Client } from '@modelcontextprotocol/client'
import { SignJWT, exportJWK, generateKeyPair } from 'jose'

const { jar } = vi.hoisted(() => ({ jar: new Map<string, string>() }))
vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: (name: string) => (jar.has(name) ? { value: jar.get(name)! } : undefined),
    set: (name: string, value: string) => { jar.set(name, value) },
    delete: (name: string) => { jar.delete(name) },
  }),
}))

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any

const ORIGIN = 'http://localhost:3000'
const TOKEN_URL = `${ORIGIN}/api/oauth/token`
const ENV = ['APP_BASE_URL', 'OAUTH_CLIENT_CREDENTIALS', 'OAUTH_SERVICE_TOKEN_TTL_SECONDS']
const saved: Record<string, string | undefined> = {}

beforeEach(async () => {
  jar.clear()
  for (const k of ENV) saved[k] = process.env[k]
  delete process.env.REDIS_URL
  process.env.APP_BASE_URL = ORIGIN
  globalThis.__mgmtRecords = undefined
  globalThis.__guardedFetch = undefined
  globalThis.__serviceJwks = undefined
  await import('@/lib/operations/server')
})
afterEach(() => {
  for (const k of ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k] }
  globalThis.__guardedFetch = undefined
})

async function signIn(userId: string) {
  const { createSession, newSessionId } = await import('@/lib/auth-tokens')
  const { getUserById, SESSION_COOKIE } = await import('@/lib/auth')
  jar.set(SESSION_COOKIE, createSession(getUserById(userId)!, newSessionId()))
}

async function admin(method: 'GET' | 'POST' | 'PATCH' | 'DELETE', body?: unknown) {
  const route = await import('@/app/api/admin/service-clients/route')
  const res = await (route as Any)[method](new NextRequest(`${ORIGIN}/api/admin/service-clients`, {
    headers: { 'Content-Type': 'application/json', Origin: ORIGIN }, method, ...(body !== undefined && { body: JSON.stringify(body) }),
  }))
  return { status: res.status, body: await res.json() }
}

async function token(form: Record<string, string>, basic?: { id: string; secret: string }) {
  const route = await import('@/app/api/oauth/token/route')
  const headers: Record<string, string> = { 'Content-Type': 'application/x-www-form-urlencoded' }
  if (basic) headers.Authorization = `Basic ${Buffer.from(`${encodeURIComponent(basic.id)}:${encodeURIComponent(basic.secret)}`).toString('base64')}`
  const res = await route.POST(new NextRequest(TOKEN_URL, { method: 'POST', body: new URLSearchParams(form), headers }))
  return { status: res.status, body: await res.json() }
}

async function serviceCall(name: string, params: unknown, bearer: string) {
  const { POST } = await import('@/app/api/service/call/route')
  const res = await POST(new Request(`${ORIGIN}/api/service/call`, {
    method: 'POST', body: JSON.stringify({ name, params }), headers: { 'Content-Type': 'application/json', authorization: `Bearer ${bearer}` },
  }) as Any)
  return { status: res.status, body: await res.json() }
}

async function registerSecret(id = 'reports', operations = ['getStoreStats', 'getWaitTime']) {
  await signIn('u_bob')
  const r = await admin('POST', { id, operations })
  expect(r.status).toBe(200)
  return r.body.data as { clientId: string; clientSecret: string }
}

async function keyPair() {
  const { publicKey, privateKey } = await generateKeyPair('ES256', { extractable: true })
  const jwk = { ...(await exportJWK(publicKey)), kid: 'k1', alg: 'ES256', use: 'sig' }
  return { privateKey, jwk }
}

function assertion(privateKey: CryptoKey, clientId: string, o: { aud?: string; expIn?: number; iatOffset?: number; jti?: string; alg?: string } = {}) {
  const now = Math.floor(Date.now() / 1000)
  return new SignJWT({ jti: o.jti ?? crypto.randomUUID() })
    .setProtectedHeader({ alg: o.alg ?? 'ES256', kid: 'k1' })
    .setIssuer(clientId).setSubject(clientId).setAudience(o.aud ?? TOKEN_URL)
    .setIssuedAt(now + (o.iatOffset ?? 0)).setExpirationTime(now + (o.expIn ?? 120))
    .sign(privateKey)
}

const jwtForm = (a: string, extra: Record<string, string> = {}) => ({
  grant_type: 'client_credentials', client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer', client_assertion: a, ...extra,
})

describe('metadata', () => {
  it('advertises the grant, private_key_jwt and the extension; and drops them when turned off', async () => {
    const route = await import('@/app/.well-known/oauth-authorization-server/route')
    const m = await route.GET().json()
    expect(m.grant_types_supported).toContain('client_credentials')
    expect(m.token_endpoint_auth_methods_supported).toContain('private_key_jwt')
    expect(m.token_endpoint_auth_signing_alg_values_supported).toContain('ES256')
    expect(m.token_endpoint_auth_signing_alg_values_supported).not.toContain('HS256')
    expect(m.extensions['io.modelcontextprotocol/oauth-client-credentials']).toEqual({})
    process.env.OAUTH_CLIENT_CREDENTIALS = 'false'
    const off = await route.GET().json()
    expect(off.grant_types_supported).not.toContain('client_credentials')
    expect(off.extensions).toBeUndefined()
  })
})

describe('registering a service client', () => {
  it('admins only, for registered operations without a secure field, with an admin owner', async () => {
    await signIn('u_alice')
    expect((await admin('POST', { id: 'reports', operations: ['getStoreStats'] })).status).toBe(403)
    await signIn('u_bob')
    expect((await admin('POST', { id: 'reports', operations: ['noSuchOp'] })).status).toBe(400)
    expect((await admin('POST', { id: 'reports', operations: ['payBill'] })).body.error.message).toContain("a service can't call it")
    expect((await admin('POST', { id: 'reports', operations: ['getStoreStats'], owner: 'u_alice' })).status).toBe(400)
    const { publicKey, privateKey } = await generateKeyPair('ES256', { extractable: true })
    const priv = await exportJWK(privateKey)
    expect((await admin('POST', { id: 'reports', operations: ['getStoreStats'], jwks: { keys: [priv] } })).body.error.message).toContain('private key material')
    expect((await admin('POST', { id: 'reports', operations: ['getStoreStats'], jwks: { keys: [{ kty: 'oct', k: 'x' }] } })).status).toBe(400)
    expect((await admin('POST', { id: 'reports', operations: ['getStoreStats'], jwksUri: 'http://10.0.0.1/jwks' })).status).toBe(400)
    const ok = await admin('POST', { id: 'reports', operations: ['getStoreStats'], jwks: { keys: [await exportJWK(publicKey)] } })
    expect(ok.status).toBe(200)
    expect(ok.body.data).toMatchObject({ clientId: 'svcc_reports', authMethod: 'private_key_jwt', tokenEndpoint: TOKEN_URL })
    expect(ok.body.data.clientSecret).toBeUndefined()
  })

  it('with no keys, a secret shown once; the list never shows it', async () => {
    const { clientSecret, clientId } = await registerSecret()
    expect(clientSecret.length).toBeGreaterThan(30)
    const list = await admin('GET')
    expect(list.body.data.clients).toEqual([expect.objectContaining({ clientId, service: 'reports', authMethod: 'client_secret_basic', owner: 'u_bob' })])
    expect(JSON.stringify(list.body)).not.toContain(clientSecret)
    expect(JSON.stringify(list.body)).not.toContain('secretHash')
  })
})

describe('client_credentials with a secret', () => {
  it('Basic or form auth gives a short-lived service token that works on the service route', async () => {
    const { clientId, clientSecret } = await registerSecret()
    const t = await token({ grant_type: 'client_credentials' }, { id: clientId, secret: clientSecret })
    expect(t.status).toBe(200)
    expect(t.body).toMatchObject({ token_type: 'Bearer', expires_in: 900, scope: 'getStoreStats getWaitTime' })
    expect(t.body.refresh_token).toBeUndefined()
    expect(t.body.access_token.startsWith('svc.')).toBe(true)
    const { claimsForServiceToken } = await import('@/lib/auth-tokens')
    expect(claimsForServiceToken(t.body.access_token)).toMatchObject({ id: 'reports', owner: 'u_bob' })
    const call = await serviceCall('getStoreStats', {}, t.body.access_token)
    expect(call.status).toBe(200)
    expect(call.body.data.tables.total).toBeGreaterThan(0)
    const post = await token({ grant_type: 'client_credentials', client_id: clientId, client_secret: clientSecret })
    expect(post.status).toBe(200)
  })

  it('refuses a wrong secret, and a client that is not a service', async () => {
    const { clientId } = await registerSecret()
    expect((await token({ grant_type: 'client_credentials' }, { id: clientId, secret: 'nope' })).body.error).toBe('invalid_client')
    const reg = await import('@/app/api/oauth/register/route')
    const dcr = await (await reg.POST(new NextRequest(`${ORIGIN}/api/oauth/register`, {
      headers: { 'Content-Type': 'application/json' }, method: 'POST', body: JSON.stringify({ client_name: 'App', redirect_uris: ['http://127.0.0.1:9/cb'], token_endpoint_auth_method: 'client_secret_post' }),
    }))).json()
    const r = await token({ grant_type: 'client_credentials', client_id: dcr.client_id, client_secret: dcr.client_secret })
    expect(r.body.error).toBe('unauthorized_client')
  })

  it('a service client may use no other grant', async () => {
    const { clientId, clientSecret } = await registerSecret()
    for (const grant_type of ['authorization_code', 'refresh_token', 'urn:ietf:params:oauth:grant-type:jwt-bearer']) {
      const r = await token({ grant_type, code: 'x', refresh_token: 'x', assertion: 'x' }, { id: clientId, secret: clientSecret })
      expect(r.body.error).toBe('unauthorized_client')
    }
  })

  it('scope narrows to a subset of its operations; anything else is invalid_scope; resource must be ours', async () => {
    const { clientId, clientSecret } = await registerSecret()
    const auth = { id: clientId, secret: clientSecret }
    const narrow = await token({ grant_type: 'client_credentials', scope: 'getStoreStats' }, auth)
    expect(narrow.body.scope).toBe('getStoreStats')
    expect((await serviceCall('getWaitTime', { partySize: 2 }, narrow.body.access_token)).status).toBe(403)
    expect((await token({ grant_type: 'client_credentials', scope: 'getWaitTime issueRefund' }, auth)).body).toMatchObject({ error: 'invalid_scope' })
    expect((await token({ grant_type: 'client_credentials', resource: `${ORIGIN}/api/mcp` }, auth)).status).toBe(200)
    expect((await token({ grant_type: 'client_credentials', resource: `${ORIGIN}/api/service/call` }, auth)).status).toBe(200)
    expect((await token({ grant_type: 'client_credentials', resource: 'https://elsewhere.example/api' }, auth)).body.error).toBe('invalid_target')
  })

  it('a rotated secret replaces the old one at once', async () => {
    const { clientId, clientSecret } = await registerSecret()
    const rotated = await admin('PATCH', { id: 'reports', rotateSecret: true })
    expect(rotated.status).toBe(200)
    const fresh = rotated.body.data.clientSecret
    expect(fresh).not.toBe(clientSecret)
    expect((await token({ grant_type: 'client_credentials' }, { id: clientId, secret: clientSecret })).status).toBe(401)
    expect((await token({ grant_type: 'client_credentials' }, { id: clientId, secret: fresh })).status).toBe(200)
  })

  it('OAUTH_SERVICE_TOKEN_TTL_SECONDS sets the lifetime, within 1 minute to 1 hour', async () => {
    const { clientId, clientSecret } = await registerSecret()
    process.env.OAUTH_SERVICE_TOKEN_TTL_SECONDS = '99999'
    expect((await token({ grant_type: 'client_credentials' }, { id: clientId, secret: clientSecret })).body.expires_in).toBe(3600)
    process.env.OAUTH_SERVICE_TOKEN_TTL_SECONDS = '5'
    expect((await token({ grant_type: 'client_credentials' }, { id: clientId, secret: clientSecret })).body.expires_in).toBe(60)
  })

  it('deleting the client refuses it at the token endpoint and every token it already got', async () => {
    const { clientId, clientSecret } = await registerSecret()
    const t = await token({ grant_type: 'client_credentials' }, { id: clientId, secret: clientSecret })
    expect((await serviceCall('getStoreStats', {}, t.body.access_token)).status).toBe(200)
    await new Promise((r) => setTimeout(r, 5))
    expect((await admin('DELETE', { id: 'reports' })).status).toBe(200)
    expect((await serviceCall('getStoreStats', {}, t.body.access_token)).status).toBe(401)
    expect((await token({ grant_type: 'client_credentials' }, { id: clientId, secret: clientSecret })).body.error).toBe('invalid_client')
    expect((await admin('DELETE', { id: 'reports' })).status).toBe(404)
  })
})

describe('client_credentials with a JWT assertion (private_key_jwt)', () => {
  async function registerKeys() {
    const k = await keyPair()
    await signIn('u_bob')
    const r = await admin('POST', { id: 'billing', operations: ['getStoreStats'], jwks: { keys: [k.jwk] } })
    expect(r.status).toBe(200)
    return { ...k, clientId: r.body.data.clientId as string }
  }

  it('a fresh assertion gets a token; the same one again is refused', async () => {
    const { privateKey, clientId } = await registerKeys()
    const a = await assertion(privateKey, clientId)
    const ok = await token(jwtForm(a))
    expect(ok.status).toBe(200)
    expect((await serviceCall('getStoreStats', {}, ok.body.access_token)).status).toBe(200)
    const again = await token(jwtForm(a))
    expect(again).toMatchObject({ status: 401, body: { error: 'invalid_client' } })
    expect(again.body.error_description).toContain('already used')
    // The issuer as aud is fine too; client_id in the form must match.
    expect((await token(jwtForm(await assertion(privateKey, clientId, { aud: ORIGIN }), { client_id: clientId }))).status).toBe(200)
    expect((await token(jwtForm(await assertion(privateKey, clientId), { client_id: 'svcc_other' }))).status).toBe(401)
  })

  it('refuses a wrong audience, an expired or long-lived assertion, another key, and a secret', async () => {
    const { privateKey, clientId } = await registerKeys()
    const refused = async (a: string) => {
      const r = await token(jwtForm(a))
      expect(r.status).toBe(401)
      expect(r.body.error).toBe('invalid_client')
      return r.body.error_description as string
    }
    expect(await refused(await assertion(privateKey, clientId, { aud: 'https://elsewhere.example/token' }))).toContain('aud')
    expect(await refused(await assertion(privateKey, clientId, { expIn: -120, iatOffset: -300 }))).toContain('expired')
    expect(await refused(await assertion(privateKey, clientId, { expIn: 3600 }))).toContain('expire within')
    const other = await keyPair()
    await refused(await assertion(other.privateKey, clientId))
    const hs = await new SignJWT({ jti: 'h1' }).setProtectedHeader({ alg: 'HS256' }).setIssuer(clientId).setSubject(clientId)
      .setAudience(TOKEN_URL).setExpirationTime('2m').sign(new TextEncoder().encode('x'.repeat(32)))
    expect(await refused(hs)).toContain('asymmetric')
    expect((await token({ grant_type: 'client_credentials' }, { id: clientId, secret: 'anything' })).status).toBe(401)
    expect((await token({ ...jwtForm(await assertion(privateKey, clientId)), client_assertion_type: 'other' })).body.error).toBe('invalid_request')
  })

  it('keys from a jwks_uri, fetched through the guarded fetch', async () => {
    const k = await keyPair()
    const fetched: string[] = []
    globalThis.__guardedFetch = async (url) => {
      fetched.push(url.href)
      return { status: 200, headers: {}, body: JSON.stringify({ keys: [k.jwk] }) }
    }
    await signIn('u_bob')
    const r = await admin('POST', { id: 'ledger', operations: ['getStoreStats'], jwksUri: 'https://keys.example/jwks.json' })
    expect(r.status).toBe(200)
    expect((await token(jwtForm(await assertion(k.privateKey, 'svcc_ledger')))).status).toBe(200)
    expect(fetched).toEqual(['https://keys.example/jwks.json'])
  })

  it('switching to keys stops the secret; rotating a secret back stops the keys', async () => {
    const { clientId, clientSecret } = await registerSecret('mixed', ['getStoreStats'])
    const k = await keyPair()
    expect((await admin('PATCH', { id: 'mixed', jwks: { keys: [k.jwk] } })).status).toBe(200)
    expect((await token({ grant_type: 'client_credentials' }, { id: clientId, secret: clientSecret })).status).toBe(401)
    expect((await token(jwtForm(await assertion(k.privateKey, clientId)))).status).toBe(200)
    const back = await admin('PATCH', { id: 'mixed', rotateSecret: true })
    expect((await token(jwtForm(await assertion(k.privateKey, clientId)))).status).toBe(401)
    expect((await token({ grant_type: 'client_credentials' }, { id: clientId, secret: back.body.data.clientSecret })).status).toBe(200)
  })
})

describe('over MCP', () => {
  let client: Client | undefined
  afterEach(async () => { await client?.close(); client = undefined })

  /** An MCP connection as the route builds it for a service token (public ops only). */
  async function connect(operations: string[], opts: { owner?: string; elicit?: boolean; bearer?: string } = {}) {
    const { registerMcpTools, withMcpAuthRole } = await import('@/lib/adapters/mcp')
    const { publicOperations } = await import('@/lib/services/grant')
    const { issueServiceToken } = await import('@/lib/auth-tokens')
    const bearer = opts.bearer ?? issueServiceToken('ops', operations, { owner: opts.owner })
    lastBearer = bearer
    const service = { id: 'ops', operations: publicOperations(operations), ...(opts.owner && { owner: opts.owner }) }
    const server = new McpServer({ name: 'test', version: '0.0.0' })
    await withMcpAuthRole(async () => { registerMcpTools(server); return new Response() }, () => 'customer', () => bearer, undefined, undefined, () => service)(
      new Request(`${ORIGIN}/api/mcp`)
    )
    const [a, b] = InMemoryTransport.createLinkedPair()
    const send = a.send.bind(a)
    a.send = (msg, o) => send(msg, { ...o, authInfo: { token: bearer, clientId: 'service:ops', scopes: [], extra: { userId: 'service:ops', role: 'customer', service } } })
    await server.connect(b)
    client = new Client({ name: 'svc-client', version: '0' }, opts.elicit ? { capabilities: { elicitation: { form: {}, url: {} } } } : {})
    if (opts.elicit) client.setRequestHandler('elicitation/create', async () => { throw new Error('a service must never be asked') })
    await client.connect(a)
    return client
  }

  let lastBearer = ''
  const parse = (r: Any) => JSON.parse(r.content[0].text)

  it('runs its listed public operations as itself; internal ones stay off MCP', async () => {
    const c = await connect(['getStoreStats', 'getWaitTime'])
    // After connecting: importing the app's audit module installs its own recorder.
    const s = await import('@navwebmcp/server')
    const audit = vi.fn(async () => undefined)
    s.installAuditRecorder(audit as Any)
    const caps = parse(await c.callTool({ name: 'getCapabilities', arguments: {} }))
    const names = caps.tools.map((t: Any) => t.name)
    expect(names).toContain('getWaitTime')
    expect(names).not.toContain('getStoreStats')
    expect(names).not.toContain('getOccupancy')
    const ok = parse(await c.callTool({ name: 'invoke', arguments: { name: 'getWaitTime', args: { partySize: 2 } } }))
    expect(ok.estimatedWaitMinutes ?? ok).toBeDefined()
    const internal = await c.callTool({ name: 'invoke', arguments: { name: 'getStoreStats', args: {} } })
    expect(parse(internal).code).toBe('UNKNOWN_TOOL')
    const unlisted = await c.callTool({ name: 'invoke', arguments: { name: 'getOccupancy', args: {} } })
    expect(parse(unlisted).code).toBe('FORBIDDEN')
    const ctx = parse(await c.callTool({ name: 'getContext', arguments: {} }))
    expect(ctx).toMatchObject({ service: { id: 'ops' }, user: null })
    const call = (audit.mock.calls as Any[]).map((x) => x[0]).find((e) => e.operation === 'getWaitTime')
    expect(call).toMatchObject({ actor: { type: 'system', userId: 'service:ops', service: { id: 'ops' } }, meta: { channel: 'mcp' } })
  })

  it('a confirmed write waits for its owner on the site, never an elicitation', async () => {
    const c = await connect(['cancelAnyReservation'], { owner: 'u_bob', elicit: true })
    // invoke runs it as a step, which a service may not; it loads the tool and calls it.
    expect(parse(await c.callTool({ name: 'invoke', arguments: { name: 'cancelAnyReservation', args: { reservationId: 'res_002' } } })).code).toBe('FORBIDDEN')
    await c.callTool({ name: 'load_tools', arguments: { names: ['cancelAnyReservation'] } })
    await c.close()
    const again = await connect(['cancelAnyReservation'], { owner: 'u_bob', elicit: true, bearer: lastBearer })
    const err = parse(await again.callTool({ name: 'cancelAnyReservation', arguments: { reservationId: 'res_002' } }))
    expect(err.code).toBe('CONFIRMATION_REQUIRED')
    expect(err.confirmation).toMatchObject({ actionId: expect.any(String), approvalUrl: expect.stringContaining('/approve/') })
    const { approvalsPort } = await import('@navwebmcp/server')
    expect((await approvalsPort().get(err.confirmation.actionId))).toMatchObject({ approvers: ['u_bob'], service: { id: 'ops' }, status: 'pending' })
    // Nothing the service sends approves it: not its own token, not confirm: true.
    const own = parse(await again.callTool({ name: 'cancelAnyReservation', arguments: { reservationId: 'res_002', confirmationToken: err.confirmation.token } }))
    expect(own.code).toBe('CONFIRMATION_REQUIRED')
    const prev = process.env.REQUIRE_CONFIRMATION_TOKEN
    process.env.REQUIRE_CONFIRMATION_TOKEN = 'false'
    try {
      const asserted = parse(await again.callTool({ name: 'cancelAnyReservation', arguments: { reservationId: 'res_002', confirm: true } }))
      expect(asserted.code).toBe('CONFIRMATION_REQUIRED')
    } finally {
      if (prev === undefined) delete process.env.REQUIRE_CONFIRMATION_TOKEN; else process.env.REQUIRE_CONFIRMATION_TOKEN = prev
    }
    const { store } = await import('@/lib/store')
    expect(store.snapshot().reservations.find((x) => x.id === 'res_002')?.status).not.toBe('cancelled')
  })
})
