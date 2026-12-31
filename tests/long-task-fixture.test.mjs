import assert from 'node:assert/strict'
import test from 'node:test'
import { extractPageFromHtml } from '../src/parts/browser.js'
import {
  createFixtureServer,
  fixturePages,
} from '../scripts/slime-long-task-fixture.mjs'

function readFixture(path) {
  const page = fixturePages.get(path)
  assert.ok(page, `fixture page ${path} should exist`)
  return page
}

test('long task fixture exposes linked pages with extractable facts', () => {
  const index = extractPageFromHtml(readFixture('/').body, 'http://127.0.0.1:4310/')
  assert.match(index.title, /Atlas 2\.4 Release Audit/)
  assert.deepEqual(
    index.links.map((link) => link.text),
    [
      'Scope',
      'Draft Schedule (superseded)',
      'Risks',
      'Changelog (authoritative)',
      'Acceptance Appendix',
    ],
  )
  assert.ok(index.links.every((link) => link.href.startsWith('http://127.0.0.1:4310/')))

  const scope = extractPageFromHtml(readFixture('/scope').body, 'http://127.0.0.1:4310/scope')
  assert.match(scope.text, /A2 — Browser Kernel — owner: Chen Mo — status: ready/)
  assert.match(scope.text, /A3 — Audit Trail — owner: Wang Qi/)
  assert.match(scope.text, /A4 — Realtime Sync — owner: Sun Wei — status: deferred to Atlas 2\.5/)
  assert.match(scope.text, /A1 — Semantic Notes API — owner: Lin Yue/)

  const risks = extractPageFromHtml(readFixture('/risks').body, 'http://127.0.0.1:4310/risks')
  assert.match(risks.text, /R1 — Audit trail dependency — impact: high — owner: Wang Qi/)
  assert.match(risks.text, /R2 — Approval latency — impact: medium — owner: Lin Yue/)
  assert.match(risks.text, /R3 — Cache drift — impact: medium — owner: Chen Mo/)

  const changelog = extractPageFromHtml(readFixture('/changelog').body, 'http://127.0.0.1:4310/changelog')
  assert.match(changelog.text, /code freeze 2026-12-22; release 2026-12-24/)
  assert.match(changelog.text, /A3 Audit Trail owner changed from Wang Qi to Zhao Min, effective 2026-12-21/)
  assert.match(changelog.text, /A2 Browser Kernel is renamed Semantic Browser Core/)
  assert.match(changelog.text, /R1 Audit trail dependency owner changed from Wang Qi to Zhao Min/)

  const appendix = extractPageFromHtml(readFixture('/appendix').body, 'http://127.0.0.1:4310/appendix')
  assert.match(appendix.text, /Atlas 2\.4 Scopes, Atlas 2\.4 Risks, Atlas 2\.4 Final Schedule, Atlas 2\.4 Ownership/)
  assert.match(appendix.text, /Confirm the notes total is exactly four/)
})

test('long task fixture keeps the retired draft schedule as HTTP 410', () => {
  const draft = readFixture('/schedule-draft')
  assert.equal(draft.status, 410)
  assert.match(extractPageFromHtml(draft.body, 'http://127.0.0.1:4310/schedule-draft').text, /superseded/)
  assert.equal(typeof createFixtureServer, 'function')
})
