/**
 * @param {string} cookie
 * @returns {{ name: string, value: string, expired: boolean } | null}
 */
function parseSetCookie(cookie) {
  const [pair, ...attributes] = String(cookie).split(';')
  const separator = pair.indexOf('=')

  if (separator < 1) {
    return null
  }

  let expired = false

  for (const attribute of attributes) {
    const [key, value = ''] = attribute.trim().split(/=(.*)/s)

    // `Max-Age` wins over `Expires` when a cookie has both.
    if (key.toLowerCase() === 'max-age') {
      expired = Number(value) <= 0
      break
    }

    if (key.toLowerCase() === 'expires') {
      expired = Date.parse(value) <= Date.now()
    }
  }

  return {
    name: pair.slice(0, separator).trim(),
    value: pair.slice(separator + 1).trim(),
    expired,
  }
}

/**
 * Keep cookies between HTTP requests made by one Sounding request client.
 *
 * Cookies are scoped by origin so an app session never reaches another host.
 * Other attributes, such as `Path`, are ignored on purpose: this is enough for
 * login flows without turning Sounding into a browser.
 *
 * @returns {{
 *   has(origin: string, name: string): boolean,
 *   store(origin: string, setCookies: string[]): void,
 *   header(origin: string, extraCookies?: string[]): string,
 *   startSession(create: () => Promise<void>): Promise<void>,
 *   clear(): void,
 * }}
 */
function createCookieJar() {
  /** @type {Map<string, Map<string, string>>} */
  const origins = new Map()
  /** @type {Promise<void> | null} */
  let sessionPromise = null

  function store(origin, setCookies) {
    const cookies = origins.get(origin) || new Map()
    origins.set(origin, cookies)

    for (const cookie of setCookies.map(parseSetCookie)) {
      if (!cookie) {
        continue
      }

      if (cookie.expired) {
        cookies.delete(cookie.name)
      } else {
        cookies.set(cookie.name, cookie.value)
      }
    }
  }

  return {
    store,

    has(origin, name) {
      return Boolean(origins.get(origin)?.has(name))
    },

    header(origin, extraCookies = []) {
      const cookies = new Map(origins.get(origin))

      for (const cookie of extraCookies.map(parseSetCookie)) {
        if (cookie) {
          cookies.set(cookie.name, cookie.value)
        }
      }

      return Array.from(cookies, ([name, value]) => `${name}=${value}`).join('; ')
    },

    // Only start one session per jar, so logging out over HTTP stays logged out.
    startSession(create) {
      sessionPromise ||= create()
      return sessionPromise
    },

    clear() {
      origins.clear()
      sessionPromise = null
    },
  }
}

module.exports = {
  createCookieJar,
}
