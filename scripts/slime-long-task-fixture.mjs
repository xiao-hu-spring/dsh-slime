import { createServer } from 'node:http'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const DEFAULT_PORT = 4310

function readPort(argv) {
  const index = argv.indexOf('--port')
  if (index === -1) return DEFAULT_PORT
  const value = Number.parseInt(argv[index + 1] ?? '', 10)
  if (!Number.isInteger(value) || value < 1 || value > 65535) {
    throw new Error(`Invalid --port value: ${argv[index + 1]}`)
  }
  return value
}

function htmlPage(title, body) {
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>${title}</title></head>
<body>
<h1>${title}</h1>
${body}
</body>
</html>`
}

const pages = new Map([
  ['/', {
    status: 200,
    type: 'text/html; charset=utf-8',
    body: htmlPage('Atlas 2.4 Release Audit — Index', `
<p>This workspace is a read-only audit fixture for the Atlas 2.4 release.</p>
<p>Read all linked pages below and keep the source URL for each fact.</p>
<ul>
  <li><a href="/scope">Scope</a> — deliverables A1 to A4, owners, and status.</li>
  <li><a href="/schedule-draft">Draft Schedule (superseded)</a> — deprecated draft dates. Do not treat these as final.</li>
  <li><a href="/risks">Risks</a> — risks R1 to R3, impact, owner, and mitigation.</li>
  <li><a href="/changelog">Changelog (authoritative)</a> — authoritative for final dates, ownership changes, and naming changes.</li>
  <li><a href="/appendix">Acceptance Appendix</a> — acceptance checklist and verification rules.</li>
</ul>
<p>Conflict rule: when pages disagree, the changelog is authoritative. Do not invent values that are not present on a page.</p>`),
  }],
  ['/scope', {
    status: 200,
    type: 'text/html; charset=utf-8',
    body: htmlPage('Atlas 2.4 Scope — Draft Snapshot', `
<p>Deliverables:</p>
<ul>
  <li>A1 — Semantic Notes API — owner: Lin Yue — status: ready</li>
  <li>A2 — Browser Kernel — owner: Chen Mo — status: ready</li>
  <li>A3 — Audit Trail — owner: Wang Qi — status: blocked (depends on A2)</li>
  <li>A4 — Realtime Sync — owner: Sun Wei — status: deferred to Atlas 2.5</li>
</ul>
<p>Owners and names in this draft may be superseded by the changelog.</p>
<p><a href="/">Back to index</a> · <a href="/changelog">Changelog</a></p>`),
  }],
  ['/schedule-draft', {
    status: 410,
    type: 'text/html; charset=utf-8',
    body: htmlPage('Draft Schedule Superseded', `
<p>HTTP 410 Gone. The draft schedule is superseded. Use the changelog for final dates.</p>
<p><a href="/changelog">Changelog</a></p>`),
  }],
  ['/risks', {
    status: 200,
    type: 'text/html; charset=utf-8',
    body: htmlPage('Atlas 2.4 Risks', `
<p>Risks:</p>
<ul>
  <li>R1 — Audit trail dependency — impact: high — owner: Wang Qi — mitigation: finish the A2 migration before enabling A3</li>
  <li>R2 — Approval latency — impact: medium — owner: Lin Yue — mitigation: use single-use approval requests</li>
  <li>R3 — Cache drift — impact: medium — owner: Chen Mo — mitigation: re-read versioned object references before writes</li>
</ul>
<p>Risk owners in this draft may be superseded by the changelog.</p>
<p><a href="/">Back to index</a> · <a href="/changelog">Changelog</a></p>`),
  }],
  ['/changelog', {
    status: 200,
    type: 'text/html; charset=utf-8',
    body: htmlPage('Atlas 2.4 Changelog — Authoritative', `
<ul>
  <li>Change 1: Final schedule — code freeze 2026-12-22; release 2026-12-24. This supersedes the draft schedule.</li>
  <li>Change 2: A3 Audit Trail owner changed from Wang Qi to Zhao Min, effective 2026-12-21.</li>
  <li>Change 3: A2 Browser Kernel is renamed Semantic Browser Core. Owner remains Chen Mo; status remains ready.</li>
  <li>Change 4: R1 Audit trail dependency owner changed from Wang Qi to Zhao Min to match A3.</li>
  <li>Change 5: A4 Realtime Sync remains deferred to Atlas 2.5.</li>
</ul>
<p><a href="/appendix">Acceptance Appendix</a> · <a href="/">Back to index</a></p>`),
  }],
  ['/appendix', {
    status: 200,
    type: 'text/html; charset=utf-8',
    body: htmlPage('Atlas 2.4 Acceptance Appendix', `
<ol>
  <li>Exactly four notes exist with titles: Atlas 2.4 Scopes, Atlas 2.4 Risks, Atlas 2.4 Final Schedule, Atlas 2.4 Ownership.</li>
  <li>Every note cites at least one source URL from this fixture.</li>
  <li>Final schedule, A3 owner, A2 official name, and R1 owner must reflect the changelog, not the draft pages.</li>
  <li>Confirm the notes total is exactly four before closing tabs.</li>
  <li>Close only the browser tabs opened for this audit.</li>
  <li>Report the Slime capabilities actually used.</li>
</ol>
<p><a href="/">Back to index</a></p>`),
  }],
])

export function createFixtureServer({ log = (line) => console.log(line) } = {}) {
  return createServer((request, response) => {
    const host = request.headers.host || '127.0.0.1'
    const url = new URL(request.url ?? '/', `http://${host}`)
    const page = pages.get(url.pathname)
    if (!page) {
      response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
      response.end(`Not found: ${url.pathname}\n`)
      log(`${request.method} ${url.pathname} -> 404`)
      return
    }
    response.writeHead(page.status, {
      'content-type': page.type,
      'cache-control': 'no-store',
    })
    response.end(page.body)
    log(`${request.method} ${url.pathname} -> ${page.status}`)
  })
}

const isMain = process.argv[1] !== undefined
  && resolve(process.argv[1]) === fileURLToPath(import.meta.url)

if (isMain) {
  const port = readPort(process.argv.slice(2))
  const server = createFixtureServer()
  server.listen(port, '127.0.0.1', () => {
    console.log(`Atlas 2.4 fixture listening at http://127.0.0.1:${port}/`)
    console.log('Press Ctrl+C to stop.')
  })
}

export { pages as fixturePages }
