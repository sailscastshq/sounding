const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const net = require('node:net')
const path = require('node:path')

const { createAppManager } = require('../lib/create-app-manager')
const { createTestApi } = require('../lib/create-test-api')

const fixtureAppPath = path.join(__dirname, 'fixtures', 'sails-app')

function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer()

    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      server.close((error) => {
        if (error) {
          reject(error)
          return
        }

        resolve(address.port)
      })
    })
  })
}

test('createAppManager exercises a real Sails fixture app through the Sounding runtime', async (t) => {
  const manager = createAppManager({
    appPath: fixtureAppPath,
  })

  t.after(async () => {
    await manager.lower()
  })

  const runtime = await manager.runtime()
  const booted = await runtime.boot({ mode: 'integration' })

  assert.equal(booted.sails.config.appPath, fixtureAppPath)
  assert.equal(booted.sails.sounding, runtime)
  assert.equal(booted.datastore.identity, 'default')
  assert.match(booted.datastore.config.url, /\.tmp\/sounding-fixture-db\/default\/worker-\d+\.db$/)

  const health = await booted.request.get('/api/health')
  assert.equal(health.status, 200)
  assert.deepEqual(health.data, {
    ok: true,
    environment: 'test',
    hookEnabled: true,
  })

  const login = await booted.request.post('/login', {
    email: 'ada@example.com',
  })
  assert.equal(login.status, 302)
  assert.equal(login.header('location'), '/dashboard')
  assert.deepEqual(login.session.user, {
    email: 'ada@example.com',
  })
  assert.deepEqual(login.session.__soundingFlashStore.info, ['Welcome ada@example.com'])

  const me = await booted.request.get('/me')
  assert.equal(me.status, 200)
  assert.deepEqual(me.data, {
    email: 'ada@example.com',
    flashes: ['Welcome ada@example.com'],
  })

  const drainedFlash = await booted.request.get('/me')
  assert.deepEqual(drainedFlash.data.flashes, [])

  const created = await booted.request.post('/api/users', {
    email: 'grace@example.com',
    fullName: 'Grace Hopper',
  })
  assert.equal(created.status, 201)
  assert.equal(created.data.email, 'grace@example.com')

  assert.deepEqual(booted.world.factories, ['user'])
  assert.deepEqual(booted.world.scenarios, ['signed-in-user'])

  const built = booted.world.build('user')
  assert.equal(built.email, 'fixture-user-1@example.com')

  const world = await booted.world.use('signed-in-user')
  assert.equal(world.users.member.fullName, 'Fixture Admin')

  const actorResponse = await booted.request.as(world.users.member).get('/me')
  assert.equal(actorResponse.status, 200)
  assert.equal(actorResponse.data.email, world.users.member.email)

  const aliasResponse = await booted.request.as('member').get('/me')
  assert.equal(aliasResponse.status, 200)
  assert.equal(aliasResponse.data.email, world.users.member.email)

  const helperResult = await booted.helpers.sendWelcomeEmail({
    email: 'ada@example.com',
  })
  assert.deepEqual(helperResult, {
    queued: true,
    email: 'ada@example.com',
  })
  assert.equal(booted.mailbox.latest().subject, 'Welcome to the fixture')
  assert.deepEqual(booted.mailbox.latest().to, ['ada@example.com'])

  await runtime.lower()
  assert.equal(booted.mailbox.all().length, 0)
})

test('createAppManager can lift the real fixture app for HTTP request trials', async (t) => {
  const port = await getFreePort()
  const uploadDir = path.join(fixtureAppPath, '.tmp', 'sounding-fixture-uploads')
  const manager = createAppManager({
    appPath: fixtureAppPath,
    liftOptions: {
      port,
    },
  })

  t.after(async () => {
    await manager.lower()
    fs.rmSync(uploadDir, { recursive: true, force: true })
  })

  const runtime = await manager.runtime({ app: 'lift' })
  const booted = await runtime.boot({ mode: 'http' })

  const health = await booted.request.using('http').get('/api/health')
  assert.equal(health.status, 200)
  assert.equal(health.data.ok, true)
  assert.equal(health.session, undefined)

  const form = new FormData()
  form.append('displayName', 'Ada Lovelace')
  form.append(
    'avatar',
    new Blob(['hello upload'], { type: 'text/plain' }),
    'avatar.txt'
  )

  const upload = await booted.request
    .using('http')
    .post('/api/uploads/avatar', form)
  assert.equal(upload.status, 200)
  assert.deepEqual(upload.data.body, {
    displayName: 'Ada Lovelace',
  })
  assert.equal(upload.data.files.length, 1)
  assert.equal(upload.data.files[0].field, 'avatar')
  assert.equal(upload.data.files[0].filename, 'avatar.txt')
  assert.equal(upload.data.files[0].size, 12)
  assert.equal(upload.data.files[0].type, 'text/plain')
  assert.equal(fs.readFileSync(upload.data.files[0].fd, 'utf8'), 'hello upload')

  await runtime.lower()
})

test('HTTP request trials authenticate actors and keep login cookies', async (t) => {
  const manager = createAppManager({
    appPath: fixtureAppPath,
  })
  const handlers = []

  t.after(async () => {
    await manager.lower()
  })

  const runtime = await manager.runtime({ app: 'lift' })
  const soundingTest = createTestApi({
    runtime,
    baseTest(_title, _options, handler) {
      handlers.push(handler)
    },
  })
  const options = { transport: 'http', world: 'signed-in-user' }

  soundingTest('actor session', options, async ({ request, visit, world }) => {
    const { email } = world.current.users.member

    for (const client of [request.as('member'), request.as(email), visit.as('member')]) {
      const response = await client.get('/dashboard')
      assert.equal(response.status, 200)
      assert.equal(response.data.email, email)
    }

    const overridden = await request.get('/dashboard', {
      session: { user: { email: 'once@example.com' } },
    })
    assert.equal(overridden.data.email, 'once@example.com')
    assert.equal((await request.get('/dashboard')).status, 401)
  })

  soundingTest('actor logout', options, async ({ request }) => {
    const member = request.as('member')

    assert.equal((await member.get('/dashboard')).status, 200)
    assert.equal((await member.post('/logout')).status, 302)
    assert.equal((await member.get('/dashboard')).status, 401)
  })

  soundingTest('password login', options, async ({ auth, request, visit, world }) => {
    const { email } = world.current.users.member

    assert.equal((await request.get('/dashboard')).status, 401)

    const login = await auth.request.withPassword(email, { password: 'secret123' })
    assert.equal(login.response.request.transport, 'http')

    assert.equal((await request.get('/dashboard')).data.email, email)
    assert.equal((await visit('/dashboard')).data.email, email)
  })

  soundingTest('next trial', options, async ({ request }) => {
    assert.equal((await request.get('/dashboard')).status, 401)
  })

  for (const handler of handlers) {
    await handler({})
  }
})

test('test() auto-loads fixture worlds before request trials', async (t) => {
  const manager = createAppManager({
    appPath: fixtureAppPath,
  })
  const registrations = []

  t.after(async () => {
    await manager.lower()
  })

  const runtime = await manager.runtime()
  const soundingTest = createTestApi({
    runtime,
    baseTest(title, options, handler) {
      registrations.push({ title, options, handler })
      return { title }
    },
  })

  soundingTest(
    'member can inspect the current profile',
    { world: 'signed-in-user' },
    async ({ request, world, expect }) => {
      const response = await request.as('member').get('/me')

      expect(response).toHaveStatus(200)
      expect(response).toHaveJsonPath('email', world.current.users.member.email)
    }
  )

  assert.deepEqual(registrations[0].options, {
    concurrency: false,
  })

  await registrations[0].handler({})
})
