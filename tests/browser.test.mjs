import assert from 'node:assert/strict'
import test from 'node:test'
import { SlimeError } from '../src/errors.js'
import {
  createBrowserPart,
  extractPageFromHtml,
  loadHttpPage,
  normalizeBrowserUrl,
} from '../src/parts/browser.js'
import { createHttpBrowserSession } from '../src/parts/browser-http.js'
import { SlimeRuntime } from '../src/runtime.js'

const PAGES = {
  'https://example.test/docs': {
    url: 'https://example.test/docs',
    title: 'Slime Docs',
    text: 'Slime is the nervous system of the agent-native OS.',
    links: [{ text: 'Guide', href: 'https://example.test/guide' }],
  },
  'https://example.test/guide': {
    url: 'https://example.test/guide',
    title: 'Slime Guide',
    text: 'The browser kernel exposes semantic tabs and page documents.',
    links: [],
  },
}

function createLoader() {
  const calls = []
  const loader = async (url) => {
    calls.push(url)
    const page = PAGES[url]
    if (!page) throw new Error(`unknown page: ${url}`)
    return structuredClone(page)
  }
  return { loader, calls }
}

function setup({ initialTabs = [], loader, session } = {}) {
  let clock = Date.parse('2026-12-31T08:00:00.000Z')
  const options = {
    initialTabs,
    now: () => {
      clock += 1000
      return clock
    },
  }
  if (session === undefined) options.loader = loader ?? createLoader().loader
  else options.session = session
  const part = createBrowserPart(options)
  const runtime = new SlimeRuntime()
  runtime.register(part)
  return { runtime, part }
}

function readContext() {
  return {
    grants: ['browser.read'],
    actor: 'test-owner',
    sessionId: 'session-1',
  }
}

function writeContext(extra = {}) {
  return {
    grants: ['browser.read', 'browser.navigate', 'browser.manage'],
    actor: 'test-owner',
    sessionId: 'session-1',
    ...extra,
  }
}

function expectSlimeError(code, pattern) {
  return (error) => (
    error instanceof SlimeError
    && error.code === code
    && (!pattern || pattern.test(error.message))
  )
}

test('exposes browser domain objects, capabilities, and events', () => {
  const { part } = setup()
  assert.deepEqual(part.manifest.objectTypes.map((objectType) => objectType.id), ['tab', 'page'])
  assert.equal(part.manifest.capabilities.length, 13)
  assert.deepEqual(part.manifest.events.map((event) => event.id), [
    'browser.tab_opened',
    'browser.tab_navigated',
    'browser.tab_activated',
    'browser.tab_closed',
    'browser.control_filled',
    'browser.option_selected',
    'browser.element_clicked',
    'browser.form_submitted',
  ])
})

test('extracts title, text, and links from HTML', () => {
  const page = extractPageFromHtml(`
    <html>
      <head>
        <title>  Hello &amp; Welcome </title>
        <style>.x { color: red }</style>
        <script>alert('ignore me')</script>
      </head>
      <body>
        <h1>Slime</h1>
        <p>Read the <a href="/guide">Guide &amp; more</a>.</p>
        <a href="javascript:alert(1)">bad</a>
        <a href="#section">skip</a>
        <a href="https://other.test/x">Other</a>
      </body>
    </html>
  `, 'https://example.test/docs')

  assert.equal(page.title, 'Hello & Welcome')
  assert.match(page.text, /Slime/)
  assert.doesNotMatch(page.text, /ignore me|color: red/)
  assert.deepEqual(page.links, [
    { text: 'Guide & more', href: 'https://example.test/guide' },
    { text: 'Other', href: 'https://other.test/x' },
  ])
})

test('extracts semantic controls and form metadata without exposing hidden fields', () => {
  const page = extractPageFromHtml(`
    <html>
      <body>
        <form id="login" action="/session" method="post">
          <label for="email">Email</label>
          <input id="email" name="email" type="email" value="user@example.test" required>
          <input name="password" type="password" placeholder="Password">
          <input type="hidden" name="csrf" value="internal-token">
          <label><input type="checkbox" name="remember" checked> Remember me</label>
          <select name="role">
            <option value="reader">Reader</option>
            <option value="editor" selected>Editor</option>
          </select>
          <button name="commit" value="sign-in">Sign in</button>
        </form>
        <a href="/help">Help</a>
      </body>
    </html>
  `, 'https://example.test/login')

  assert.deepEqual(page.forms, [{
    id: 'form_001',
    action: 'https://example.test/session',
    method: 'post',
    enctype: 'application/x-www-form-urlencoded',
  }])
  assert.deepEqual(page.hiddenFields, [{
    formId: 'form_001',
    name: 'csrf',
    value: 'internal-token',
  }])
  const email = page.elements.find((element) => element.fieldName === 'email')
  const password = page.elements.find((element) => element.fieldName === 'password')
  const checkbox = page.elements.find((element) => element.fieldName === 'remember')
  const select = page.elements.find((element) => element.fieldName === 'role')
  const submit = page.elements.find((element) => element.fieldName === 'commit')
  assert.deepEqual(
    [email.role, email.name, email.value, email.formId],
    ['textbox', 'Email', 'user@example.test', 'form_001'],
  )
  assert.equal(password.role, 'password')
  assert.equal(password.sensitive, true)
  assert.equal(Object.prototype.hasOwnProperty.call(password, 'value'), false)
  assert.equal(checkbox.name, 'Remember me')
  assert.equal(checkbox.checked, true)
  assert.equal(select.role, 'combobox')
  assert.equal(select.options.find((option) => option.selected).value, 'editor')
  assert.equal(submit.role, 'button')
  assert.equal(submit.type, 'submit')
})

test('only accepts http and https URLs', async () => {
  assert.equal(normalizeBrowserUrl(' https://example.test/a '), 'https://example.test/a')
  for (const url of ['file:///etc/passwd', 'javascript:alert(1)', 'data:text/html,hi', 'not a url', '']) {
    assert.throws(
      () => normalizeBrowserUrl(url),
      (error) => error instanceof SlimeError && error.code === 'validation_failed',
    )
  }

  const { runtime } = setup()
  await assert.rejects(
    runtime.invoke(
      'browser.open_url',
      { url: 'file:///etc/passwd' },
      writeContext({ idempotencyKey: 'open-file' }),
    ),
    expectSlimeError('validation_failed'),
  )
})

test('default HTTP loader maps fetch responses into semantic pages', async () => {
  const calls = []
  const fakeFetch = async (url, init) => {
    calls.push({ url, init })
    return {
      ok: true,
      status: 200,
      url: 'https://example.test/final',
      headers: {
        get: (name) => (name === 'content-type' ? 'text/html; charset=utf-8' : null),
      },
      text: async () => '<html><head><title>Fetched</title></head><body><p>Hello &amp; welcome</p></body></html>',
    }
  }

  const page = await loadHttpPage('https://example.test/start', { fetchImpl: fakeFetch })
  assert.equal(page.url, 'https://example.test/final')
  assert.equal(page.title, 'Fetched')
  assert.match(page.text, /Hello & welcome/)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, 'https://example.test/start')

  await assert.rejects(
    loadHttpPage('file:///etc/passwd', { fetchImpl: fakeFetch }),
    expectSlimeError('validation_failed'),
  )

  const missing = await loadHttpPage('https://example.test/missing', {
    fetchImpl: async () => ({
      ok: false,
      status: 404,
      url: 'https://example.test/missing',
      headers: { get: () => 'text/html' },
      text: async () => '',
    }),
  }).catch((error) => error)
  assert.ok(missing instanceof SlimeError)
  assert.equal(missing.code, 'unavailable')
})

test('opens, reads, navigates, and moves through history with versioned refs and events', async () => {
  const { loader, calls } = createLoader()
  const { runtime } = setup({ loader })
  const seen = []
  runtime.onEvent((event) => seen.push(event))

  const opened = await runtime.invoke(
    'browser.open_url',
    { url: 'https://example.test/docs' },
    writeContext({ idempotencyKey: 'open-1' }),
  )
  assert.equal(opened.result.title, 'Slime Docs')
  assert.equal(opened.result.tabId, 'tab_001')
  assert.equal(opened.result.tabRef, 'browser/tab/tab_001@1')
  assert.equal(opened.result.pageRef, 'browser/page/page_001@1')
  assert.equal(opened.events[0].type, 'browser.tab_opened')
  assert.deepEqual(calls, ['https://example.test/docs'])

  const page = await runtime.invoke('browser.read_page', {}, writeContext())
  assert.equal(page.result.title, 'Slime Docs')
  assert.equal(page.result.tabId, 'tab_001')
  assert.match(page.result.text, /nervous system/)
  assert.equal(page.result.links[0].href, 'https://example.test/guide')

  const navigated = await runtime.invoke(
    'browser.navigate',
    { tabId: 'tab_001', url: 'https://example.test/guide' },
    writeContext({ idempotencyKey: 'nav-1' }),
  )
  assert.equal(navigated.result.tabId, 'tab_001')
  assert.equal(navigated.result.tabRef, 'browser/tab/tab_001@2')
  assert.equal(navigated.result.url, 'https://example.test/guide')
  assert.equal(navigated.events[0].type, 'browser.tab_navigated')

  const back = await runtime.invoke(
    'browser.go_back',
    { tabId: 'tab_001' },
    writeContext({ idempotencyKey: 'back-1' }),
  )
  assert.equal(back.result.tabId, 'tab_001')
  assert.equal(back.result.url, 'https://example.test/docs')
  assert.equal(back.result.historyIndex, 0)
  assert.equal(back.result.tabRef, 'browser/tab/tab_001@3')
  assert.equal(back.events[0].type, 'browser.tab_navigated')

  const forward = await runtime.invoke(
    'browser.go_forward',
    { tabId: 'tab_001' },
    writeContext({ idempotencyKey: 'forward-1' }),
  )
  assert.equal(forward.result.tabId, 'tab_001')
  assert.equal(forward.result.url, 'https://example.test/guide')
  assert.equal(forward.result.historyIndex, 1)
  assert.equal(forward.result.tabRef, 'browser/tab/tab_001@4')

  await assert.rejects(
    runtime.invoke(
      'browser.go_forward',
      { tabId: 'tab_001' },
      writeContext({ idempotencyKey: 'forward-2' }),
    ),
    expectSlimeError('precondition_failed', /no forward history/i),
  )

  assert.deepEqual(seen.map((event) => event.type), [
    'browser.tab_opened',
    'browser.tab_navigated',
    'browser.tab_navigated',
    'browser.tab_navigated',
  ])
})

test('projects tabs and pages through focus, query, snapshot, and search', async () => {
  const { runtime } = setup({
    initialTabs: [
      { url: 'https://example.test/docs', title: 'Slime Docs', text: 'Slime is the nervous system.' },
      { url: 'https://example.test/guide', title: 'Guide', text: 'Semantic tabs and history.' },
    ],
  })
  const context = readContext()

  const focus = await runtime.focus('session-1', { ...context, partId: 'browser' })
  assert.equal(focus.items.length, 1)
  assert.equal(focus.items[0].ref, 'browser/tab/tab_001@1')
  assert.equal(focus.items[0].trust, 'untrusted')

  const page = await runtime.query('browser', { text: 'semantic' }, context)
  assert.equal(page.items.length, 1)
  assert.equal(page.items[0].value.url, 'https://example.test/guide')

  const snapshot = await runtime.snapshot(
    'browser',
    ['browser/tab/tab_002@1', 'browser/page/page_001@1'],
    context,
  )
  assert.equal(snapshot.items.length, 2)
  assert.equal(snapshot.items[0].value.id, 'tab_002')
  assert.equal(snapshot.items[1].value.id, 'page_001')
  assert.equal(snapshot.items[1].trust, 'untrusted')

  const hits = await runtime.search('browser', 'nervous', context)
  assert.equal(hits.hits.length, 1)
  assert.equal(hits.hits[0].objectType, 'page')
  assert.equal(hits.hits[0].ref, 'browser/page/page_001@1')

  await assert.rejects(
    runtime.snapshot('browser', ['browser/tab/tab_001@99'], context),
    expectSlimeError('conflict'),
  )
  await assert.rejects(
    runtime.query('browser', {}, { grants: [] }),
    expectSlimeError('permission_denied'),
  )
})

test('activates tabs and requires approval to close them', async () => {
  const { runtime } = setup({
    initialTabs: [
      { url: 'https://example.test/docs', title: 'Slime Docs', text: 'Docs text.' },
      { url: 'https://example.test/guide', title: 'Guide', text: 'Guide text.' },
    ],
  })

  const activated = await runtime.invoke(
    'browser.activate_tab',
    { tabId: 'tab_002' },
    writeContext({ idempotencyKey: 'activate-1' }),
  )
  assert.equal(activated.result.activeTabId, 'tab_002')
  assert.equal(activated.result.tabRef, 'browser/tab/tab_002@2')
  assert.equal(activated.events[0].type, 'browser.tab_activated')

  const focus = await runtime.focus('session-1', { ...readContext(), partId: 'browser' })
  assert.equal(focus.items[0].value.id, 'tab_002')

  await assert.rejects(
    runtime.invoke(
      'browser.close_tab',
      { tabId: 'tab_002' },
      writeContext({ idempotencyKey: 'close-1' }),
    ),
    expectSlimeError('approval_required'),
  )

  const closed = await runtime.invoke(
    'browser.close_tab',
    { tabId: 'tab_002' },
    writeContext({ idempotencyKey: 'close-1', approvalRefs: ['approval-1'] }),
  )
  assert.equal(closed.result.closed, true)
  assert.equal(closed.result.previousRef, 'browser/tab/tab_002@2')
  assert.equal(closed.events[0].type, 'browser.tab_closed')

  const tabs = await runtime.invoke('browser.list_tabs', {}, readContext())
  assert.equal(tabs.result.tabs.length, 1)
  assert.equal(tabs.result.activeTabId, 'tab_001')

  await assert.rejects(
    runtime.snapshot('browser', ['browser/tab/tab_002@2'], readContext()),
    expectSlimeError('not_found'),
  )
})

test('surfaces loader failures without creating partial tab state', async () => {
  const { runtime } = setup({
    loader: async (url) => {
      if (url.endsWith('/broken')) throw new Error('network down')
      return PAGES[url]
    },
  })

  await assert.rejects(
    runtime.invoke(
      'browser.open_url',
      { url: 'https://example.test/broken' },
      writeContext({ idempotencyKey: 'broken-1' }),
    ),
    expectSlimeError('unavailable', /network down/i),
  )

  const tabs = await runtime.invoke('browser.list_tabs', {}, readContext())
  assert.equal(tabs.result.tabs.length, 0)
  assert.equal(runtime.events({ partId: 'browser' }).events.length, 0)
})

test('follows a unique semantic link by visible text without click simulation', async () => {
  const { runtime } = setup({
    initialTabs: [{
      url: 'https://example.test/docs',
      title: 'Slime Docs',
      text: 'Start here.',
      links: [
        { text: 'Guide', href: 'https://example.test/guide' },
        { text: 'Repeated', href: 'https://example.test/one' },
        { text: 'Repeated', href: 'https://example.test/two' },
      ],
    }],
  })

  await assert.rejects(
    runtime.invoke(
      'browser.follow_link',
      { linkText: 'Repeated' },
      writeContext({ idempotencyKey: 'follow-ambiguous' }),
    ),
    expectSlimeError('precondition_failed', /2 distinct links matching/i),
  )

  const partial = await runtime.invoke(
    'browser.follow_link',
    { linkText: 'rep', exact: false },
    writeContext({ idempotencyKey: 'follow-partial' }),
  ).catch((error) => error)
  assert.equal(partial.code, 'precondition_failed')
  assert.match(partial.message, /2 distinct links matching/i)

  const followed = await runtime.invoke(
    'browser.follow_link',
    { linkText: '  guide  ' },
    writeContext({ idempotencyKey: 'follow-guide' }),
  )
  assert.equal(followed.result.url, 'https://example.test/guide')
  assert.equal(followed.result.title, 'Slime Guide')
  assert.equal(followed.events[0].type, 'browser.tab_navigated')

  await assert.rejects(
    runtime.invoke(
      'browser.follow_link',
      { linkText: 'missing' },
      writeContext({ idempotencyKey: 'follow-missing' }),
    ),
    expectSlimeError('precondition_failed', /no link matching/i),
  )
})

test('activates a semantic link through browser.click by element id', async () => {
  const { runtime } = setup({
    initialTabs: [{
      url: 'https://example.test/docs',
      title: 'Slime Docs',
      text: 'Start here.',
      links: [{ text: 'Guide', href: 'https://example.test/guide' }],
    }],
  })
  const page = await runtime.invoke('browser.read_page', {}, readContext())
  const link = page.result.elements.find((element) => element.role === 'link')
  const clicked = await runtime.invoke(
    'browser.click',
    { elementId: link.id },
    writeContext({ idempotencyKey: 'click-link', approvalRefs: ['approval-link'] }),
  )
  assert.equal(clicked.result.action, 'navigate')
  assert.equal(clicked.result.navigated, true)
  assert.equal(clicked.result.url, 'https://example.test/guide')
  assert.deepEqual(
    clicked.events.map((event) => event.type),
    ['browser.element_clicked', 'browser.tab_navigated'],
  )
})

test('fills, selects, toggles, and submits a generic semantic form with a pluggable session', async () => {
  const submitted = []
  const session = {
    async load() {
      throw new Error('initial tab should not reload')
    },
    async submitForm(request) {
      submitted.push(structuredClone(request))
      return {
        url: 'https://example.test/account',
        title: 'Account',
        text: 'Signed in successfully.',
        links: [],
        elements: [],
        forms: [],
      }
    },
  }
  const { runtime } = setup({
    session,
    initialTabs: [{
      url: 'https://example.test/login',
      title: 'Sign in',
      text: 'Choose an account.',
      links: [{ text: 'Help', href: 'https://example.test/help' }],
      forms: [{
        id: 'login',
        action: 'https://example.test/session',
        method: 'post',
        enctype: 'application/x-www-form-urlencoded',
      }],
      elements: [
        {
          role: 'textbox',
          type: 'email',
          name: 'Email',
          fieldName: 'email',
          value: 'user@example.test',
          formId: 'login',
        },
        {
          role: 'password',
          type: 'password',
          name: 'Password',
          fieldName: 'password',
          sensitive: true,
          formId: 'login',
        },
        {
          role: 'checkbox',
          name: 'Remember me',
          fieldName: 'remember',
          value: 'on',
          checked: false,
          formId: 'login',
        },
        {
          role: 'combobox',
          name: 'Role',
          fieldName: 'role',
          formId: 'login',
          options: [
            { value: 'reader', label: 'Reader', selected: true },
            { value: 'editor', label: 'Editor', selected: false },
          ],
        },
        {
          role: 'button',
          type: 'submit',
          name: 'Sign in',
          fieldName: 'commit',
          value: 'sign-in',
          formId: 'login',
        },
      ],
      hiddenFields: [{ formId: 'login', name: 'csrf', value: 'hidden-token' }],
    }],
  })
  const events = []
  runtime.onEvent((event) => events.push(event))
  const initial = await runtime.invoke('browser.read_page', {}, readContext())
  const byField = (fieldName) => initial.result.elements.find((element) => element.fieldName === fieldName)
  const email = byField('email')
  const password = byField('password')
  const remember = byField('remember')
  const role = byField('role')
  const submit = byField('commit')

  const filledEmail = await runtime.invoke(
    'browser.fill',
    { elementId: email.id, value: 'alice@example.test' },
    writeContext({ idempotencyKey: 'fill-email' }),
  )
  assert.equal(filledEmail.result.elementId, email.id)
  assert.equal(filledEmail.events[0].type, 'browser.control_filled')

  const filledPassword = await runtime.invoke(
    'browser.fill',
    { elementId: password.id, value: 'secret-password' },
    writeContext({ idempotencyKey: 'fill-password' }),
  )
  assert.equal(filledPassword.result.sensitive, true)
  assert.equal(JSON.stringify(filledPassword).includes('secret-password'), false)

  const selected = await runtime.invoke(
    'browser.select_option',
    { elementId: role.id, value: 'editor' },
    writeContext({ idempotencyKey: 'select-role' }),
  )
  assert.equal(selected.result.selectedCount, 1)
  assert.equal(selected.events[0].type, 'browser.option_selected')

  const toggled = await runtime.invoke(
    'browser.click',
    { elementId: remember.id },
    writeContext({ idempotencyKey: 'click-remember', approvalRefs: ['approval-toggle'] }),
  )
  assert.equal(toggled.result.action, 'toggle')
  assert.equal(toggled.result.navigated, false)
  assert.equal(toggled.events[0].type, 'browser.element_clicked')

  const current = await runtime.invoke('browser.read_page', {}, readContext())
  assert.equal(JSON.stringify(current).includes('hidden-token'), false)
  assert.equal(JSON.stringify(current).includes('secret-password'), false)

  const submittedResult = await runtime.invoke(
    'browser.submit_form',
    { elementId: submit.id },
    writeContext({ idempotencyKey: 'submit-login', approvalRefs: ['approval-submit'] }),
  )
  assert.equal(submittedResult.result.navigated, true)
  assert.equal(submittedResult.result.url, 'https://example.test/account')
  assert.equal(submittedResult.result.fieldCount, 6)
  assert.deepEqual(submitted[0].fields, [
    { name: 'csrf', value: 'hidden-token' },
    { name: 'email', value: 'alice@example.test' },
    { name: 'password', value: 'secret-password' },
    { name: 'remember', value: 'on' },
    { name: 'role', value: 'editor' },
    { name: 'commit', value: 'sign-in' },
  ])
  assert.equal(submitted[0].method, 'post')
  assert.equal(submitted[0].enctype, 'application/x-www-form-urlencoded')
  assert.ok(events.some((event) => event.type === 'browser.form_submitted'))
  assert.ok(events.some((event) => event.type === 'browser.tab_navigated'))
  assert.equal(JSON.stringify(events).includes('secret-password'), false)
  assert.equal(JSON.stringify(events).includes('hidden-token'), false)

  const finalPage = await runtime.invoke('browser.read_page', {}, readContext())
  assert.equal(finalPage.result.title, 'Account')
  assert.match(finalPage.result.text, /Signed in/)
})

test('HTTP browser sessions persist cookies and submit standard forms without exposing cookie values', async () => {
  const requests = []
  const session = createHttpBrowserSession({
    fetchImpl: async (url, init) => {
      requests.push({ url, init })
      if (url === 'https://example.test/login') {
        return {
          ok: true,
          status: 200,
          url,
          headers: {
            get(name) {
              if (name === 'content-type') return 'text/html; charset=utf-8'
              if (name === 'set-cookie') return 'sid=cookie-secret-value; Path=/; HttpOnly; Secure'
              return ''
            },
          },
          text: async () => '<form method="post" action="/session"></form>',
        }
      }
      if (url === 'https://example.test/session') {
        return {
          ok: false,
          status: 302,
          url,
          headers: {
            get(name) {
              if (name === 'location') return '/account'
              return ''
            },
          },
          text: async () => '',
        }
      }
      if (url === 'https://example.test/account') {
        return {
          ok: true,
          status: 200,
          url,
          headers: {
            get(name) {
              return name === 'content-type' ? 'text/html' : ''
            },
          },
          text: async () => '<html><title>Account</title><body>Welcome</body></html>',
        }
      }
      throw new Error(`unexpected URL: ${url}`)
    },
  })

  const login = await session.load('https://example.test/login')
  assert.equal(login.url, 'https://example.test/login')
  const submitted = await session.submitForm({
    url: 'https://example.test/session',
    method: 'post',
    fields: [
      { name: 'email', value: 'alice@example.test' },
      { name: 'email', value: 'bob@example.test' },
    ],
  })
  assert.equal(submitted.url, 'https://example.test/account')
  assert.match(submitted.body, /Welcome/)
  assert.equal(requests.length, 3)
  assert.equal(requests[1].init.method, 'POST')
  assert.equal(requests[1].init.headers.cookie, 'sid=cookie-secret-value')
  assert.equal(requests[1].init.headers['content-type'], 'application/x-www-form-urlencoded')
  assert.equal(requests[1].init.body, 'email=alice%40example.test&email=bob%40example.test')
  assert.equal(requests[2].init.method, 'GET')
  assert.equal(requests[2].init.headers.cookie, 'sid=cookie-secret-value')

  const cookies = session.cookies.list()
  assert.equal(cookies.length, 1)
  assert.equal(cookies[0].name, 'sid')
  assert.equal(cookies[0].httpOnly, true)
  assert.equal(Object.prototype.hasOwnProperty.call(cookies[0], 'value'), false)
  assert.equal(JSON.stringify(cookies).includes('cookie-secret-value'), false)
})
