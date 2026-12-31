import { existsSync } from 'node:fs'
import process from 'node:process'

const EDGE_PATHS = process.platform === 'win32'
  ? [
      'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
      'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    ]
  : process.platform === 'darwin'
    ? [
        '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
        '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
        '/Applications/Chromium.app/Contents/MacOS/Chromium',
      ]
    : []

const CHROME_PATHS = process.platform === 'win32'
  ? [
      'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    ]
  : []

export function findChromiumBrowser(explicitPath) {
  const candidates = [
    explicitPath,
    process.env.DSH_SMOKE_BROWSER,
    ...EDGE_PATHS,
    ...CHROME_PATHS,
  ].filter(Boolean)
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  throw new Error('No Chromium browser found. Pass --browser <path> or set DSH_SMOKE_BROWSER.')
}
