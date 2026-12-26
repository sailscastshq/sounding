const test = require('node:test')
const assert = require('node:assert/strict')

const { createSoundingBrowserPage } = require('../lib/create-browser-page')
const { createExpect } = require('../lib/create-expect')
const { createMailbox } = require('../lib/create-mailbox')
const { normalizeResponse } = require('../lib/create-request-client')

const response = normalizeResponse({
  raw: {},
  status: 302,
  headers: { location: '/login' },
  responseBody: { component: 'login', user: { id: 1 } },
  request: { method: 'GET', target: '/dashboard', transport: 'virtual' },
})
const page = createSoundingBrowserPage({ url: () => 'http://app.test/login' })

// [matcher, actual, args that match, args that do not match]
const cases = [
  ['toBe', 1, [1], [2]],
  ['toEqual', { a: [1] }, [{ a: [1] }], [{ a: [2] }]],
  ['toContain', ['a', 'b'], ['a'], ['c']],
  ['toContain', 'sounding', ['sound'], ['silence']],
  ['toMatch', 'sounding', [/^sound/], [/^silence/]],
  ['toMatch', 'sounding', ['sound'], ['silence']],
  ['toBeGreaterThan', 2, [1], [2]],
  ['toBeGreaterThanOrEqual', 2, [2], [3]],
  ['toBeLessThan', 2, [3], [2]],
  ['toBeLessThanOrEqual', 2n, [2], [1]],
  ['toHaveStatus', response, [302], [200]],
  ['toHaveHeader', response, ['location'], ['x-powered-by']],
  ['toHaveHeader', response, ['location', '/login'], ['location', '/home']],
  ['toRedirectTo', response, ['/login'], ['/home']],
  ['toHaveJsonPath', response, ['user.id', 1], ['user.id', 2]],
  ['toBeInertiaPage', response, ['login'], ['dashboard']],
  ['toHaveSentCount', createMailbox(), [0], [1]],
  ['toHaveUrl', page, ['/login'], ['/dashboard']],
  ['toHavePath', page, [/login/], ['/dashboard']],
]

for (const [matcher, actual, matching, different] of cases) {
  test(`expect().${matcher}(${matching.map(String).join(', ')}) and its negation`, () => {
    createExpect(actual)[matcher](...matching)
    createExpect(actual).not[matcher](...different)

    assert.throws(() => createExpect(actual)[matcher](...different), assert.AssertionError)
    assert.throws(() => createExpect(actual).not[matcher](...matching), assert.AssertionError)
  })
}

test('expect().not negates truthiness and presence', () => {
  createExpect(0).not.toBeTruthy()
  createExpect(1).not.toBeFalsy()
  createExpect(undefined).not.toBeDefined()

  assert.throws(() => createExpect(1).not.toBeTruthy(), assert.AssertionError)
  assert.throws(() => createExpect(0).not.toBeFalsy(), assert.AssertionError)
  assert.throws(() => createExpect(null).not.toBeDefined(), assert.AssertionError)
})

test('expect().not still rejects values the matcher cannot check', () => {
  assert.throws(() => createExpect(undefined).not.toContain('a'), TypeError)
  assert.throws(() => createExpect(undefined).not.toMatch(/a/), TypeError)
  assert.throws(() => createExpect('2').not.toBeGreaterThan(1), TypeError)
  assert.throws(() => createExpect({}).not.toHavePath('/'), TypeError)
})

test('expect().not failures say what was expected and received', () => {
  assert.throws(() => createExpect(['a']).not.toContain('a'), {
    message: "Expected not.toContain('a') to pass, received [ 'a' ].",
  })
  assert.throws(
    () => createExpect(response).not.toHaveStatus(302),
    /Expected not\.toHaveStatus\(302\) to pass\.\n\nSounding response diagnostics:\n- Request: GET \/dashboard/
  )
})
