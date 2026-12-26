const { Transform } = require('node:stream')
const QS = require('node:querystring')
const { resolveAuthConfig } = require('./resolve-auth-config')
const { createSoundingError } = require('./create-error')
const { createCookieJar } = require('./create-cookie-jar')
const { createSessionCookie } = require('./create-session-cookie')

/** @typedef {import('./types').AnyRecord} AnyRecord */
/** @typedef {import('./types').SoundingActor} SoundingActor */
/** @typedef {import('./types').SoundingRequestClient} SoundingRequestClient */
/** @typedef {import('./types').SoundingRequestOptions} SoundingRequestOptions */
/** @typedef {import('./types').SoundingResponse} SoundingResponse */
/** @typedef {import('./types').SoundingSailsApp} SoundingSailsApp */
/** @typedef {import('./types').SoundingTransport} SoundingTransport */
/** @typedef {import('./types').SoundingWorldEngine} SoundingWorldEngine */

/**
 * @param {string} value
 * @returns {boolean}
 */
function isAbsoluteUrl(value) {
  return /^https?:\/\//i.test(value)
}

/**
 * @param {any} value
 * @returns {value is AnyRecord}
 */
function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

/**
 * @param {string} value
 * @returns {string}
 */
function trimTrailingSlash(value) {
  return value.replace(/\/$/, '')
}

/**
 * @param {{ contentType?: string, body?: any }} input
 * @returns {boolean}
 */
function shouldParseJson({ contentType, body }) {
  if (!body) {
    return false
  }

  const mediaType = contentType?.split(';')[0]?.trim().toLowerCase()

  if (mediaType === 'application/json' || mediaType?.endsWith('+json')) {
    return true
  }

  return /^[\[{]/.test(String(body).trim())
}

/**
 * @param {{
 *   error: unknown,
 *   status: number,
 *   contentType: string,
 *   url?: string,
 *   body: string,
 * }} input
 * @returns {Error & { code: string, status: number, url?: string, contentType: string, body: string }}
 */
function createJsonParseError({ error, status, contentType, url, body }) {
  const fromUrl = url ? ` from ${url}` : ''
  return createSoundingError({
    code: 'E_SOUNDING_JSON_PARSE',
    message: `Sounding could not parse JSON response${fromUrl} (status ${status}).`,
    details: {
      status,
      url,
      contentType,
      body,
    },
    cause: error,
    name: 'SoundingJsonParseError',
  })
}

function createVirtualResponseStreamError(error) {
  return createSoundingError({
    code: 'E_SOUNDING_VIRTUAL_RESPONSE_STREAM',
    message: 'Sounding virtual response stream failed.',
    cause: error,
    name: 'SoundingVirtualResponseStreamError',
  })
}

/**
 * @param {{ body: string, status: number, contentType: string, url?: string }} input
 * @returns {any}
 */
function parseJsonResponse({ body, status, contentType, url }) {
  try {
    return JSON.parse(body)
  } catch (error) {
    throw createJsonParseError({
      error,
      status,
      contentType,
      url,
      body,
    })
  }
}

/**
 * @param {any} value
 * @returns {{ body: string, data: any }}
 */
function normalizeBodyValue(value) {
  if (value === undefined || value === null) {
    return {
      body: '',
      data: undefined,
    }
  }

  if (typeof value === 'string') {
    return {
      body: value,
      data: undefined,
    }
  }

  return {
    body: JSON.stringify(value),
    data: value,
  }
}

/**
 * @param {HeadersInit | AnyRecord | undefined} headers
 * @returns {HeadersInit | AnyRecord | undefined}
 */
function normalizeRequestHeadersMetadata(headers) {
  if (!headers) {
    return undefined
  }

  if (typeof headers.forEach === 'function') {
    let count = 0
    headers.forEach(() => {
      count += 1
    })
    return count > 0 ? headers : undefined
  }

  return Object.keys(headers).length > 0 ? headers : undefined
}

/**
 * @param {{
 *   raw: unknown,
 *   status: number,
 *   statusText?: string,
 *   headers?: HeadersInit | AnyRecord,
 *   url?: string,
 *   redirected?: boolean,
 *   responseBody?: any,
 *   session?: AnyRecord,
 *   request?: {
 *     method: string,
 *     target: string,
 *     transport: SoundingTransport | 'socket',
 *     url?: string,
 *     headers?: HeadersInit | AnyRecord,
 *   },
 * }} input
 * @returns {SoundingResponse}
 */
function normalizeResponse({
  raw,
  status,
  statusText = '',
  headers = {},
  url,
  redirected = false,
  responseBody,
  session,
  request,
}) {
  const normalizedHeaders = new Headers(headers)
  const contentType = normalizedHeaders.get('content-type') || ''
  let { body, data } = normalizeBodyValue(responseBody)

  if (data === undefined && shouldParseJson({ contentType, body })) {
    data = parseJsonResponse({
      body,
      status,
      contentType,
      url,
    })
  }

  return {
    raw,
    ok: status >= 200 && status < 400,
    status,
    statusText,
    url,
    request,
    redirected,
    session,
    headers: normalizedHeaders,
    body,
    data,
    header(name) {
      return normalizedHeaders.get(name)
    },
    async text() {
      return body
    },
    async json() {
      return data
    },
  }
}

/**
 * @param {{ sails?: SoundingSailsApp, getConfig?: () => AnyRecord }} input
 * @returns {AnyRecord}
 */
function resolveRequestConfig({ sails, getConfig }) {
  const soundingConfig =
    (typeof getConfig === 'function' ? getConfig() : null) || sails?.config?.sounding || {}

  return soundingConfig.request || {}
}

/**
 * @param {{ sails?: SoundingSailsApp, getConfig?: () => AnyRecord, override?: string }} input
 * @returns {string}
 */
function resolveBaseUrl({ sails, getConfig, override }) {
  if (override) {
    return trimTrailingSlash(override)
  }

  const requestConfig = resolveRequestConfig({ sails, getConfig })
  if (requestConfig.baseUrl) {
    return trimTrailingSlash(requestConfig.baseUrl)
  }

  const soundingConfig =
    (typeof getConfig === 'function' ? getConfig() : null) || sails?.config?.sounding || {}

  if (soundingConfig.browser?.baseUrl) {
    return trimTrailingSlash(soundingConfig.browser.baseUrl)
  }

  const address = sails?.hooks?.http?.server?.address?.()
  if (address && typeof address === 'object' && address.port) {
    const host =
      !address.address || address.address === '::' || address.address === '0.0.0.0'
        ? '127.0.0.1'
        : address.address

    return `http://${host}:${address.port}`
  }

  if (sails?.config?.port) {
    return `http://127.0.0.1:${sails.config.port}`
  }

  throw createSoundingError({
    code: 'E_SOUNDING_BASE_URL_UNRESOLVED',
    message:
      'Sounding could not resolve a base URL for HTTP request trials. Configure `sounding.request.baseUrl`, `sounding.browser.baseUrl`, or lift Sails with the HTTP hook.',
  })
}

/**
 * @param {{ sails?: SoundingSailsApp, getConfig?: () => AnyRecord, target: string, baseUrl?: string }} input
 * @returns {string}
 */
function resolveUrl({ sails, getConfig, target, baseUrl }) {
  if (isAbsoluteUrl(target)) {
    return target
  }

  const resolvedBaseUrl = resolveBaseUrl({
    sails,
    getConfig,
    override: baseUrl,
  })

  if (target.startsWith('/')) {
    return `${resolvedBaseUrl}${target}`
  }

  return `${resolvedBaseUrl}/${target}`
}

/**
 * @param {string} method
 * @param {any} payload
 * @returns {any}
 */
function normalizePayload(method, payload) {
  if (payload === undefined) {
    return undefined
  }

  if (['GET', 'HEAD', 'DELETE'].includes(method)) {
    return payload
  }

  if (isPlainObject(payload) || Array.isArray(payload)) {
    return payload
  }

  return payload
}

/**
 * @param {any} value
 * @returns {string}
 */
function normalizeEmail(value) {
  return String(value || '')
    .trim()
    .toLowerCase()
}

/**
 * @param {any} value
 * @returns {value is string}
 */
function looksLikeEmail(value) {
  return typeof value === 'string' && value.includes('@')
}

/**
 * @param {string[]} values
 * @returns {string}
 */
function formatAvailable(values) {
  return values.length ? values.join(', ') : 'none'
}

/**
 * @param {{ world?: SoundingWorldEngine, sails?: SoundingSailsApp, getConfig?: () => AnyRecord }} input
 * @returns {string[]}
 */
function availableWorldActors({ world, sails, getConfig }) {
  const auth = resolveAuthConfig({ sails, getConfig })
  const aliases = new Set()

  for (const collection of [auth.worldCollection, 'users', 'creators']) {
    const entries = world?.current?.[collection]

    if (entries && typeof entries === 'object' && !Array.isArray(entries)) {
      for (const alias of Object.keys(entries)) {
        aliases.add(alias)
      }
    }
  }

  return Array.from(aliases).sort()
}

/**
 * @param {{ actor: string, world?: SoundingWorldEngine, sails?: SoundingSailsApp, getConfig?: () => AnyRecord }} input
 * @returns {SoundingActor | null}
 */
function resolveWorldActor({ actor, world, sails, getConfig }) {
  const auth = resolveAuthConfig({ sails, getConfig })

  return (
    world?.current?.[auth.worldCollection]?.[actor] ||
    world?.current?.users?.[actor] ||
    world?.current?.creators?.[actor] ||
    world?.current?.[actor] ||
    null
  )
}

/**
 * @param {{ actor: string, world?: SoundingWorldEngine, sails?: SoundingSailsApp, getConfig?: () => AnyRecord, email?: string, modelIdentity?: string }} input
 * @returns {Error}
 */
function createRequestActorUnresolvedError({
  actor,
  world,
  sails,
  getConfig,
  email,
  modelIdentity,
}) {
  const availableActors = availableWorldActors({ world, sails, getConfig })
  const availableMessage = `Available actors: ${formatAvailable(availableActors)}.`
  const emailMessage = email ? ` Could not find ${modelIdentity || 'actor'} with email \`${email}\`.` : ''

  return createSoundingError({
    code: 'E_SOUNDING_REQUEST_ACTOR_UNRESOLVED',
    message: `Sounding request.as() could not resolve actor \`${actor}\`. ${availableMessage}${emailMessage}`,
    details: {
      actor,
      availableActors,
      ...(email ? { email } : {}),
      ...(modelIdentity ? { modelIdentity } : {}),
    },
  })
}

/**
 * @param {{ actor: string, sails?: SoundingSailsApp, getConfig?: () => AnyRecord, world?: SoundingWorldEngine }} input
 * @returns {Promise<SoundingActor>}
 */
async function resolveEmailActor({ actor, sails, getConfig, world }) {
  const auth = resolveAuthConfig({ sails, getConfig })
  const email = normalizeEmail(actor)

  if (!auth.model?.findOne) {
    throw createRequestActorUnresolvedError({
      actor,
      world,
      sails,
      getConfig,
      email,
      modelIdentity: auth.modelIdentity,
    })
  }

  const resolvedActor = await auth.model.findOne({ email })

  if (!resolvedActor) {
    throw createRequestActorUnresolvedError({
      actor,
      world,
      sails,
      getConfig,
      email,
      modelIdentity: auth.modelIdentity,
    })
  }

  return resolvedActor
}

/**
 * @param {SoundingActor} actor
 * @returns {HeadersInit | AnyRecord}
 */
function resolveActorHeaders(actor) {
  return actor.headers || actor.sounding?.headers || {}
}

/**
 * @param {SoundingActor} actor
 * @param {AnyRecord} auth
 * @returns {AnyRecord}
 */
function resolveActorSession(actor, auth) {
  return (
    actor.session ||
    actor.sounding?.session || {
      ...(actor.id ? { [auth.sessionKey]: actor.id } : {}),
      ...(actor.team ? { teamId: actor.team } : {}),
      ...(actor.teamId ? { teamId: actor.teamId } : {}),
    }
  )
}

/**
 * @param {{ sails?: SoundingSailsApp, getConfig?: () => AnyRecord, target: string, options?: SoundingRequestOptions }} input
 * @returns {SoundingTransport}
 */
function resolveTransport({ sails, getConfig, target, options = {} }) {
  if (options.transport) {
    return options.transport
  }

  if (isAbsoluteUrl(target) || options.baseUrl) {
    return 'http'
  }

  const requestConfig = resolveRequestConfig({ sails, getConfig })
  return requestConfig.transport || 'virtual'
}

/**
 * @param {string} method
 * @param {string} target
 * @param {any} payload
 * @returns {string}
 */
function normalizeVirtualUrl(method, target, payload) {
  if (
    (method === 'GET' || method === 'HEAD' || method === 'DELETE') &&
    isPlainObject(payload)
  ) {
    const stringifiedParams = QS.stringify(payload)
    const queryStringPos = target.indexOf('?')

    if (queryStringPos === -1) {
      return `${target}?${stringifiedParams}`
    }

    return `${target.substring(0, queryStringPos)}?${stringifiedParams}`
  }

  return target
}

/**
 * @param {AnyRecord} [session]
 * @returns {(key: string, value?: any) => any[]}
 */
function createFlash(session = {}) {
  const flashStore = (session.__soundingFlashStore ||= {})

  return function flash(key, value) {
    if (arguments.length === 1) {
      const messages = flashStore[key] || []
      delete flashStore[key]
      return messages
    }

    flashStore[key] ||= []
    flashStore[key].push(value)
    return flashStore[key]
  }
}

class MockClientResponse extends Transform {
  _transform(chunk, _encoding, next) {
    this.push(chunk)
    next()
  }
}

let nextVirtualRequestId = 0

/**
 * @param {AnyRecord} target
 * @param {AnyRecord} source
 */
function replaceObjectContents(target, source) {
  const flashStore = target.__soundingFlashStore

  for (const key of Object.keys(target)) {
    delete target[key]
  }

  for (const key of Object.keys(source)) {
    target[key] = source[key]
  }

  if (flashStore && !Object.prototype.hasOwnProperty.call(source, '__soundingFlashStore')) {
    target.__soundingFlashStore = flashStore
  }
}

/**
 * @param {any} value
 * @returns {any}
 */
function cloneSessionValue(value) {
  if (Array.isArray(value)) {
    return value.map(cloneSessionValue)
  }

  if (isPlainObject(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([key, nested]) => [key, cloneSessionValue(nested)])
    )
  }

  return value
}

/**
 * @param {AnyRecord} session
 * @returns {AnyRecord}
 */
function cloneSessionSnapshot(session) {
  return cloneSessionValue(session)
}

/**
 * Sails' virtual router deep-copies the partial request before routing it.
 * Track the routed request so session mutations made by real route handlers
 * can flow back into Sounding's shared virtual session object.
 *
 * @param {{ sails?: SoundingSailsApp, session: AnyRecord }} input
 * @returns {{ requestId: string, sync(): void, close(): void }}
 */
function createVirtualSessionTracker({ sails, session }) {
  const requestId = `sounding-${++nextVirtualRequestId}`
  let routedReq = null

  function onRoute(requestState) {
    if (requestState?.req?._soundingRequestId === requestId) {
      routedReq = requestState.req

      if (isPlainObject(routedReq.session)) {
        routedReq.flash = createFlash(routedReq.session)
      }
    }
  }

  if (typeof sails?.on === 'function') {
    sails.on('router:route', onRoute)
  }

  return {
    requestId,
    sync() {
      if (isPlainObject(session) && isPlainObject(routedReq?.session)) {
        replaceObjectContents(session, routedReq.session)
      }
    },
    close() {
      if (typeof sails?.off === 'function') {
        sails.off('router:route', onRoute)
        return
      }

      if (typeof sails?.removeListener === 'function') {
        sails.removeListener('router:route', onRoute)
      }
    },
  }
}

/**
 * @param {{ sails?: SoundingSailsApp }} input
 * @returns {{ send(method: string, target: string, payload?: any, options?: SoundingRequestOptions): Promise<SoundingResponse> }}
 */
function createVirtualTransport({ sails }) {
  if (typeof sails?.router?.route !== 'function') {
    throw createSoundingError({
      code: 'E_SOUNDING_VIRTUAL_TRANSPORT_UNAVAILABLE',
      message:
        'Sounding could not find `sails.router.route()`. Virtual request transport requires a loaded Sails app.',
    })
  }

  return {
    async send(method, target, payload, options = {}) {
      return new Promise((resolve, reject) => {
        const session = options.session || defaultSessionState()
        const sessionTracker = createVirtualSessionTracker({ sails, session })
        const virtualUrl = normalizeVirtualUrl(method, target, normalizePayload(method, payload))
        /** @type {MockClientResponse & { body?: any, headers?: AnyRecord, statusCode?: number, statusMessage?: string }} */
        const clientRes = new MockClientResponse()

        try {
          clientRes.on('finish', () => {
            try {
              sessionTracker.sync()
              clientRes.body = clientRes.read()
              clientRes.body = clientRes.body?.toString()

              if (!clientRes.body) {
                delete clientRes.body
              }

              const status = clientRes.statusCode || 500
              const responseBody = clientRes.body
              const requestHeaders = normalizeRequestHeadersMetadata(options.headers)

              resolve(
                normalizeResponse({
                  raw: clientRes,
                  status,
                  statusText: clientRes.statusMessage || '',
                  headers: clientRes.headers || {},
                  url: target,
                  redirected: status >= 300 && status < 400,
                  responseBody,
                  session: cloneSessionSnapshot(session),
                  request: {
                    method,
                    target,
                    transport: 'virtual',
                    url: virtualUrl,
                    ...(requestHeaders ? { headers: requestHeaders } : {}),
                  },
                })
              )
            } catch (error) {
              reject(error)
            } finally {
              sessionTracker.close()
            }
          })

          clientRes.on('error', (error) => {
            sessionTracker.close()
            reject(createVirtualResponseStreamError(error))
          })

          sails.router.route(
            {
              method,
              url: virtualUrl,
              _soundingRequestId: sessionTracker.requestId,
              body: ['GET', 'HEAD', 'DELETE'].includes(method)
                ? undefined
                : normalizePayload(method, payload),
              headers: {
                ...(options.headers || {}),
                nosession: 'true',
              },
              session,
              flash: createFlash(session),
            },
            {
              _clientRes: clientRes,
            }
          )
        } catch (error) {
          sessionTracker.close()
          reject(error)
          return
        }
      })
    },
  }
}

/**
 * @returns {AnyRecord}
 */
function defaultSessionState() {
  return {}
}

/**
 * @param {string} method
 * @param {any} payload
 * @param {Headers} headers
 * @returns {{ body: any, headers: Headers }}
 */
function normalizeBodyAndHeaders(method, payload, headers) {
  if (payload === undefined || method === 'GET' || method === 'HEAD') {
    return {
      body: undefined,
      headers,
    }
  }

  if (
    typeof payload === 'string' ||
    payload instanceof URLSearchParams ||
    (typeof FormData !== 'undefined' && payload instanceof FormData) ||
    payload instanceof ArrayBuffer ||
    ArrayBuffer.isView(payload)
  ) {
    return {
      body: payload,
      headers,
    }
  }

  if (isPlainObject(payload) || Array.isArray(payload)) {
    if (!headers.has('content-type')) {
      headers.set('content-type', 'application/json')
    }

    return {
      body: JSON.stringify(payload),
      headers,
    }
  }

  return {
    body: payload,
    headers,
  }
}

/**
 * @param {{
 *   sails?: SoundingSailsApp,
 *   getConfig?: () => AnyRecord,
 *   fetchImplementation?: typeof fetch,
 * }} input
 * @returns {{ send(method: string, target: string, payload?: any, options?: SoundingRequestOptions & { cookieJar?: ReturnType<typeof createCookieJar>, requestSession?: boolean }): Promise<SoundingResponse> }}
 */
function createHttpTransport({
  sails,
  getConfig,
  fetchImplementation = globalThis.fetch,
}) {
  if (typeof fetchImplementation !== 'function') {
    throw createSoundingError({
      code: 'E_SOUNDING_HTTP_FETCH_UNAVAILABLE',
      message: 'Sounding could not find a fetch implementation for HTTP request trials.',
    })
  }

  /**
   * Only the app under test should receive its session cookie.
   *
   * @param {string} target
   * @param {string} origin
   * @returns {boolean}
   */
  function targetsApp(target, origin) {
    if (!isAbsoluteUrl(target)) {
      return true
    }

    try {
      return new URL(resolveBaseUrl({ sails, getConfig })).origin === origin
    } catch (_error) {
      return false
    }
  }

  /**
   * @param {{ target: string, origin: string, session: AnyRecord, requestSession: boolean, cookieJar: ReturnType<typeof createCookieJar> }} input
   * @returns {Promise<string>}
   */
  async function resolveCookieHeader({ target, origin, session, requestSession, cookieJar }) {
    // Flash messages from virtual requests only make sense to that transport.
    const { __soundingFlashStore, ...sessionData } = session

    if (Object.keys(sessionData).length === 0 || !targetsApp(target, origin)) {
      return cookieJar.header(origin)
    }

    if (requestSession) {
      const cookie = await createSessionCookie(sails, sessionData)
      return cookieJar.header(origin, cookie ? [cookie] : [])
    }

    if (!cookieJar.has(origin, sails?.config?.session?.name || 'sails.sid')) {
      await cookieJar.startSession(async () => {
        const cookie = await createSessionCookie(sails, sessionData)
        cookieJar.store(origin, cookie ? [cookie] : [])
      })
    }

    return cookieJar.header(origin)
  }

  return {
    async send(method, target, payload, transportOptions = {}) {
      const {
        cookieJar = createCookieJar(),
        session = {},
        requestSession = false,
        ...options
      } = transportOptions
      const headers = new Headers({
        accept: 'application/json',
        ...(options.headers || {}),
      })

      const { body, headers: finalHeaders } = normalizeBodyAndHeaders(method, payload, headers)
      const requestHeaders = normalizeRequestHeadersMetadata(finalHeaders)
      const url = resolveUrl({
        sails,
        getConfig,
        target,
        baseUrl: options.baseUrl,
      })

      // An explicit cookie header always wins over the client's own cookies.
      if (!finalHeaders.has('cookie')) {
        const cookie = await resolveCookieHeader({
          target,
          origin: new URL(url).origin,
          session,
          requestSession,
          cookieJar,
        })

        if (cookie) {
          finalHeaders.set('cookie', cookie)
        }
      }

      const response = await fetchImplementation(
        url,
        {
          method,
          redirect: options.redirect || 'manual',
          ...options,
          headers: finalHeaders,
          body,
        }
      )

      cookieJar.store(
        new URL(response.url || url).origin,
        response.headers?.getSetCookie?.() || []
      )

      return normalizeResponse({
        raw: response,
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
        url: response.url,
        redirected: response.redirected,
        responseBody: await response.text(),
        request: {
          method,
          target,
          transport: 'http',
          url,
          ...(requestHeaders ? { headers: requestHeaders } : {}),
        },
      })
    },
  }
}

/**
 * @param {{
 *   sails?: SoundingSailsApp,
 *   getConfig?: () => AnyRecord,
 *   fetchImplementation?: typeof fetch,
 *   defaultHeaders?: HeadersInit | AnyRecord,
 *   defaultSession?: AnyRecord,
 *   transportOverride?: SoundingTransport,
 *   world?: SoundingWorldEngine,
 *   defaultActor?: string,
 *   cookieJar?: ReturnType<typeof createCookieJar>,
 * }} [options]
 * @returns {SoundingRequestClient}
 */
function createRequestClient({
  sails,
  getConfig,
  fetchImplementation = globalThis.fetch,
  defaultHeaders = {},
  defaultSession = {},
  transportOverride,
  world,
  defaultActor,
  cookieJar = createCookieJar(),
} = {}) {
  let virtualTransport = null
  let httpTransport = null
  let defaultActorContextPromise = null

  function resetDefaultSession() {
    for (const key of Reflect.ownKeys(defaultSession)) {
      Reflect.deleteProperty(defaultSession, key)
    }

    defaultActorContextPromise = null
    cookieJar.clear()
  }

  function getVirtualTransport() {
    virtualTransport ||= createVirtualTransport({ sails })
    return virtualTransport
  }

  function getHttpTransport() {
    httpTransport ||= createHttpTransport({
      sails,
      getConfig,
      fetchImplementation,
    })
    return httpTransport
  }

  /**
   * @returns {Promise<{ headers: HeadersInit | AnyRecord, session: AnyRecord } | null>}
   */
  async function getDefaultActorContext() {
    if (!defaultActor) {
      return null
    }

    defaultActorContextPromise ||= resolveEmailActor({
      actor: defaultActor,
      sails,
      getConfig,
      world,
    }).then((actor) => {
      const auth = resolveAuthConfig({ sails, getConfig })

      return {
        headers: resolveActorHeaders(actor),
        session: {
          ...defaultSession,
          ...resolveActorSession(actor, auth),
        },
      }
    })

    return defaultActorContextPromise
  }

  /**
   * @param {SoundingActor} actor
   * @returns {SoundingRequestClient}
   */
  function withActor(actor) {
    const auth = resolveAuthConfig({ sails, getConfig })

    return createRequestClient({
      sails,
      getConfig,
      fetchImplementation,
      defaultHeaders: {
        ...defaultHeaders,
        ...resolveActorHeaders(actor),
      },
      defaultSession: {
        ...defaultSession,
        ...resolveActorSession(actor, auth),
      },
      transportOverride,
      world,
    })
  }

  async function send(method, target, payloadOrOptions, maybeOptions) {
    const hasPayload = !['GET', 'HEAD'].includes(method)
    const payload = hasPayload ? payloadOrOptions : undefined
    const options = (hasPayload ? maybeOptions : payloadOrOptions) || {}
    const defaultActorContext = await getDefaultActorContext()
    const baseHeaders = defaultActorContext
      ? {
          ...defaultHeaders,
          ...defaultActorContext.headers,
        }
      : defaultHeaders
    const baseSession = defaultActorContext?.session || defaultSession
    const headers = {
      ...baseHeaders,
      ...(options.headers || {}),
    }
    const session = options.session
      ? {
          ...baseSession,
          ...options.session,
        }
      : baseSession
    const transport = resolveTransport({
      sails,
      getConfig,
      target,
      options: {
        ...options,
        transport: options.transport || transportOverride,
      },
    })

    const transportOptions = {
      ...options,
      headers,
      session,
    }

    if (transport === 'virtual') {
      return getVirtualTransport().send(method, target, payload, transportOptions)
    }

    if (transport === 'http') {
      return getHttpTransport().send(method, target, payload, {
        ...transportOptions,
        cookieJar,
        requestSession: Boolean(options.session),
      })
    }

    throw createSoundingError({
      code: 'E_SOUNDING_UNKNOWN_TRANSPORT',
      message: `Unknown Sounding request transport: ${transport}`,
      details: {
        transport,
      },
    })
  }

  return {
    get transport() {
      return transportOverride || resolveRequestConfig({ sails, getConfig }).transport || 'virtual'
    },

    async request(method, target, options = {}) {
      return send(method.toUpperCase(), target, undefined, options)
    },

    get(target, options = {}) {
      return send('GET', target, options)
    },

    head(target, options = {}) {
      return send('HEAD', target, options)
    },

    post(target, payload, options = {}) {
      return send('POST', target, payload, options)
    },

    put(target, payload, options = {}) {
      return send('PUT', target, payload, options)
    },

    patch(target, payload, options = {}) {
      return send('PATCH', target, payload, options)
    },

    delete(target, payload, options = {}) {
      return send('DELETE', target, payload, options)
    },

    clearSession() {
      resetDefaultSession()
    },

    withHeaders(headers = {}) {
      return createRequestClient({
        sails,
        getConfig,
        fetchImplementation,
        defaultHeaders: {
          ...defaultHeaders,
          ...headers,
        },
        defaultSession,
        transportOverride,
        world,
        defaultActor,
        cookieJar,
      })
    },

    withSession(session = {}) {
      return createRequestClient({
        sails,
        getConfig,
        fetchImplementation,
        defaultHeaders,
        defaultSession: {
          ...defaultSession,
          ...session,
        },
        transportOverride,
        world,
        defaultActor,
      })
    },

    using(transport) {
      return createRequestClient({
        sails,
        getConfig,
        fetchImplementation,
        defaultHeaders,
        defaultSession,
        transportOverride: transport,
        world,
        defaultActor,
        cookieJar,
      })
    },

    as(actor) {
      if (!actor) {
        return this
      }

      if (typeof actor === 'string') {
        if (looksLikeEmail(actor)) {
          return createRequestClient({
            sails,
            getConfig,
            fetchImplementation,
            defaultHeaders,
            defaultSession,
            transportOverride,
            world,
            defaultActor: actor,
          })
        }

        const resolvedActor = resolveWorldActor({ actor, world, sails, getConfig })

        if (!resolvedActor) {
          throw createRequestActorUnresolvedError({
            actor,
            world,
            sails,
            getConfig,
          })
        }

        return withActor(resolvedActor)
      }

      return withActor(actor)
    },
  }
}

module.exports = {
  availableWorldActors,
  createRequestClient,
  createRequestActorUnresolvedError,
  createVirtualTransport,
  createHttpTransport,
  normalizeResponse,
  resolveActorHeaders,
  resolveActorSession,
  resolveBaseUrl,
  resolveTransport,
  resolveUrl,
  resolveWorldActor,
}
