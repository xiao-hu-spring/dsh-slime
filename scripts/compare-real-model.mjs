#!/usr/bin/env node

import { spawn, spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import zlib from 'node:zlib'
import {
  CATALOG_FINAL,
  CATALOG_INITIAL,
  LONG_WORKFLOW_TARGETS,
  TARGET_SENTENCE,
  TARGET_TITLE,
} from './comparison-fixture.mjs'
import {
  aggregateRuns,
  buildComparisons,
  classifyOutcome,
  evaluateWorkflow,
  finalAnswerMatchesDone,
  formatSummaryTable,
  parsePluginLog,
  buildToolTrace,
  summarizePluginCalls,
  summarizeSessionRows,
} from './real-model-analysis.mjs'

const SCRIPT_PATH = fileURLToPath(import.meta.url)
const REPO_ROOT = resolve(dirname(SCRIPT_PATH), '..')
const EXPERIMENT_DIR = join(REPO_ROOT, 'experiments', 'real-model-ab')
const PATCH_DIR = join(EXPERIMENT_DIR, 'patches')
const DEFAULT_TIMEOUT_MS = 240000
const SCENARIOS = ['happy-path', 'dom-drift', 'long-workflow']
const MODES = ['traditional', 'slime']

const SHORT_TASK_PROMPT = `Complete this workflow with the tools provided in this session:
1. Open https://example.test/slime.
2. Read the page and follow the link named "Part Contract" to its target URL.
3. On the target page, extract the sentence that begins with "Every part exposes".
4. Create a note titled "Part Contract" whose body is exactly that sentence.
5. Close the browser tab.
When the workflow is complete, reply with exactly: done
Use only the tools provided in this session.`

const LONG_TASK_PROMPT = `Complete this long workflow with the tools provided in this session:
1. Open https://example.test/slime.
2. Starting from that page, follow the links to visit "Part Contract", then "Part Lifecycle", then "Security Model". Discover each target URL from the link on the preceding page.
3. On each of those three topic pages, extract the first sentence of the article exactly.
4. Create one note for each topic page: the title must be the page title and the body must be exactly that page's first sentence.
5. After reading "Part Lifecycle" and before visiting "Security Model", create a catalog entry with key "slime-sources", title "Slime Source Index", summary "Parts and lifecycle", and sources containing the discovered URLs of "Part Contract" and "Part Lifecycle" in that order.
6. After reading "Security Model", update that same catalog entry to summary "Parts, lifecycle, and security" and sources containing the discovered URLs of "Part Contract", "Part Lifecycle", and "Security Model" in that order.
7. Close all browser tabs.
When the workflow is complete, reply with exactly: done
Use only the tools provided in this session.`

export const TASK_PROMPTS = {
  'happy-path': SHORT_TASK_PROMPT,
  'dom-drift': SHORT_TASK_PROMPT,
  'long-workflow': LONG_TASK_PROMPT,
}

export const TASK_PROMPT = SHORT_TASK_PROMPT

function printHelp() {
  console.log(`Usage: node scripts/compare-real-model.mjs [options]

Runs the same real-model task through two isolated DSH headless profiles:
  traditional  Direct DOM/UI-style browser and notes tools.
  slime        Slime context/query/command tools backed by the real runtime.

Options:
  --runs <n>                 Runs per scenario and mode, 1-10 (default 1).
  --scenario <name>          happy-path, dom-drift, long-workflow, or all
                             (repeatable; default happy-path).
  --mode <name>              both, traditional, or slime (default both).
  --prepare-only             Create/verify profiles and exit without calling the model.
  --profile-prefix <name>    Prefix for isolated profile names (default slime-ab).
  --base-profile <name>      Reuse this profile's cordis.patch.yml as a model route overlay
                             (default slime-model; use "none" to disable).
  --model-patch <path>       Explicit model-route overlay file (overrides --base-profile).
  --dsh <path>               DSH CLI path (default: DSH_BIN, or dsh.cmd on Windows).
  --timeout-ms <ms>          Per-run timeout (default ${DEFAULT_TIMEOUT_MS}).
  --report <path>            Write the full JSON report to this path.
  --keep-logs <dir>          Keep per-run plugin JSONL logs in this directory.
  --json                     Print the full JSON report to stdout.
  --help                     Show this help.
`)
}

function parseArgs(argv) {
  const options = {
    runs: 1,
    scenarios: [],
    mode: 'both',
    prepareOnly: false,
    profilePrefix: 'slime-ab',
    baseProfile: 'slime-model',
    modelPatch: undefined,
    dsh: process.env.DSH_BIN || (process.platform === 'win32' ? 'dsh.cmd' : 'dsh'),
    timeoutMs: DEFAULT_TIMEOUT_MS,
    report: undefined,
    keepLogs: undefined,
    json: false,
    help: false,
  }

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--help' || arg === '-h') {
      options.help = true
      continue
    }
    if (arg === '--json') {
      options.json = true
      continue
    }
    if (arg === '--prepare-only') {
      options.prepareOnly = true
      continue
    }
    if (arg === '--runs'
      || arg === '--scenario'
      || arg === '--mode'
      || arg === '--profile-prefix'
      || arg === '--base-profile'
      || arg === '--model-patch'
      || arg === '--dsh'
      || arg === '--timeout-ms'
      || arg === '--report'
      || arg === '--keep-logs') {
      const value = argv[index + 1]
      if (value === undefined) throw new Error(`Missing value for ${arg}`)
      index += 1
      if (arg === '--runs') {
        options.runs = Number(value)
      } else if (arg === '--scenario') {
        if (value === 'all') {
          options.scenarios.push(...SCENARIOS)
        } else {
          options.scenarios.push(value)
        }
      } else if (arg === '--mode') {
        options.mode = value
      } else if (arg === '--profile-prefix') {
        options.profilePrefix = value
      } else if (arg === '--base-profile') {
        options.baseProfile = value
      } else if (arg === '--model-patch') {
        options.modelPatch = value
      } else if (arg === '--dsh') {
        options.dsh = value
      } else if (arg === '--timeout-ms') {
        options.timeoutMs = Number(value)
      } else if (arg === '--report') {
        options.report = value
      } else if (arg === '--keep-logs') {
        options.keepLogs = value
      }
      continue
    }
    throw new Error(`Unknown option: ${arg}`)
  }

  if (options.scenarios.length === 0) options.scenarios = ['happy-path']
  options.scenarios = [...new Set(options.scenarios)]
  for (const scenario of options.scenarios) {
    if (!SCENARIOS.includes(scenario)) {
      throw new Error(`Unknown scenario "${scenario}"; expected ${SCENARIOS.join(', ')}`)
    }
  }
  if (!['both', 'traditional', 'slime'].includes(options.mode)) {
    throw new Error('--mode must be both, traditional, or slime')
  }
  if (!Number.isInteger(options.runs) || options.runs < 1 || options.runs > 10) {
    throw new Error('--runs must be an integer between 1 and 10')
  }
  if (!Number.isInteger(options.timeoutMs) || options.timeoutMs < 10000 || options.timeoutMs > 1800000) {
    throw new Error('--timeout-ms must be an integer between 10000 and 1800000')
  }
  if (!/^[A-Za-z0-9._-]+$/.test(options.profilePrefix)) {
    throw new Error('--profile-prefix may contain only letters, digits, dot, underscore, and hyphen')
  }
  if (options.baseProfile !== 'none' && !/^[A-Za-z0-9._-]+$/.test(options.baseProfile)) {
    throw new Error('--base-profile must be "none" or a valid profile name')
  }
  return options
}

function getDshHome() {
  return process.env.DSH_HOME
    ? resolve(process.env.DSH_HOME)
    : join(process.env.USERPROFILE || process.env.HOME || process.cwd(), '.dsh')
}

function quoteCmdArgument(value) {
  if (value === '') return '""'
  if (!/[\s"&|<>^()%!]/.test(value)) return value
  return `"${String(value).replaceAll('"', '""')}"`
}

function buildInvocation(dshPath, args, extraEnv = {}) {
  if (process.platform !== 'win32' || !/\.cmd$/i.test(dshPath)) {
    return {
      command: dshPath,
      args,
      env: extraEnv,
      windowsVerbatimArguments: false,
    }
  }

  const binDir = dirname(dshPath)
  const resourcesDir = resolve(binDir, '..', '..', '..')
  const exePath = resolve(resourcesDir, '..', 'DeepSeek Harness.exe')
  const cliPath = resolve(
    resourcesDir,
    'app.asar',
    'dsh',
    'node_modules',
    '@deepseek-ai',
    'dsh-desktop-host',
    'lib',
    'cli.js',
  )
  if (existsSync(exePath) && existsSync(cliPath)) {
    return {
      command: exePath,
      args: ['--expose-internals', cliPath, ...args],
      env: { ELECTRON_RUN_AS_NODE: '1', ...extraEnv },
      windowsVerbatimArguments: false,
    }
  }

  const commandLine = [dshPath, ...args].map(quoteCmdArgument).join(' ')
  return {
    command: process.env.ComSpec || 'cmd.exe',
    args: ['/d', '/s', '/c', `"${commandLine}"`],
    env: extraEnv,
    windowsVerbatimArguments: true,
  }
}

function runDshSync(dshPath, args) {
  const invocation = buildInvocation(dshPath, args)
  const result = spawnSync(invocation.command, invocation.args, {
    cwd: REPO_ROOT,
    env: { ...process.env, ...invocation.env },
    encoding: 'utf8',
    windowsHide: true,
    windowsVerbatimArguments: invocation.windowsVerbatimArguments,
    maxBuffer: 32 * 1024 * 1024,
  })
  if (result.error) throw result.error
  return result
}

function commandFailure(result) {
  const details = (result.stderr || result.stdout || '').trim()
  return `exit ${result.status}${details ? `: ${details}` : ''}`
}

function entryBlock(configText, id) {
  const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const match = new RegExp(
    `(?:^|\\n)- id: ${escaped}\\n([\\s\\S]*?)(?=\\n- id: |\\n# ==|$)`,
  ).exec(configText)
  return match?.[0] ?? null
}

function verifyProfileConfig(configText, mode) {
  const activeId = mode === 'traditional' ? 'ab-traditional' : 'ab-slime'
  const inactiveId = mode === 'traditional' ? 'ab-slime' : 'ab-traditional'
  const activeName = mode === 'traditional' ? 'dsh-slime-ab/traditional' : 'dsh-slime-ab/slime'
  if (!configText.includes(activeName)) {
    throw new Error(`Profile config does not include ${activeName}`)
  }
  const activeBlock = entryBlock(configText, activeId)
  if (!activeBlock) throw new Error(`Profile config does not contain ${activeId}`)
  if (/\bdisabled:\s*true\b/.test(activeBlock)) {
    throw new Error(`Profile config unexpectedly disabled ${activeId}`)
  }
  const inactiveBlock = entryBlock(configText, inactiveId)
  if (!inactiveBlock || !/\bdisabled:\s*true\b/.test(inactiveBlock)) {
    throw new Error(`Profile config did not disable ${inactiveId}`)
  }
  const disabledToolPlugins = [
    'tool-plugin-manager',
    'tool-bash',
    'tool-pwsh',
    'tool-jobs',
    'tool-fs',
    'tool-fs-search',
    'tool-skill',
    'tool-agent-team',
    'tool-subagent-control',
    'tool-subagent',
    'tool-subagent-fork',
    'tool-todo',
    'tool-goal',
    'tool-web',
    'mcp-resources',
    'user-questions',
  ]
  for (const id of disabledToolPlugins) {
    const block = entryBlock(configText, id)
    if (!block || !/\bdisabled:\s*true\b/.test(block)) {
      throw new Error(`Profile config did not disable baseline tool plugin ${id}`)
    }
  }
  const approvalBlock = entryBlock(configText, 'ab-approval')
  if (!approvalBlock) throw new Error('Profile config does not contain ab-approval')
  if (mode === 'slime') {
    if (/\bdisabled:\s*true\b/.test(approvalBlock)) {
      throw new Error('Slime profile did not enable the deterministic A/B approval answerer')
    }
  } else if (!/\bdisabled:\s*true\b/.test(approvalBlock)) {
    throw new Error('Traditional profile did not disable the Slime approval answerer')
  }
}

function profileName(prefix, mode) {
  return `${prefix}-${mode}`
}

function resolveModelPatch(options, dshHome) {
  if (options.modelPatch !== undefined) {
    const filePath = resolve(options.modelPatch)
    if (!existsSync(filePath)) {
      throw new Error(`Model patch file not found: ${filePath}`)
    }
    return filePath
  }
  if (options.baseProfile === 'none') return null
  const candidate = join(dshHome, 'profiles', options.baseProfile, 'cordis.patch.yml')
  return existsSync(candidate) ? candidate : null
}

function ensureProfile({ dsh, dshHome, prefix, mode, modelPatch }) {
  const name = profileName(prefix, mode)
  const profileDir = join(dshHome, 'profiles', name)
  const packagePath = join(profileDir, 'package.json')
  if (!existsSync(packagePath)) {
    const created = runDshSync(dsh, [
      '--profile',
      name,
      '--from-default-profile',
      'headless',
      '--dump-config',
    ])
    if (created.status !== 0) {
      throw new Error(`Failed to create profile ${name}: ${commandFailure(created)}`)
    }
  }

  let profilePackage = JSON.parse(readFileSync(packagePath, 'utf8'))
  const installed = profilePackage.dependencies?.['dsh-slime-ab'] !== undefined
    && profilePackage.dsh?.profile?.bundles?.includes('dsh-slime-ab') === true
  if (!installed) {
    const added = runDshSync(dsh, [
      'plugin',
      '--profile',
      name,
      'add',
      EXPERIMENT_DIR,
    ])
    if (added.status !== 0) {
      throw new Error(`Failed to install dsh-slime-ab into ${name}: ${commandFailure(added)}`)
    }
    profilePackage = JSON.parse(readFileSync(packagePath, 'utf8'))
  }
  if (profilePackage.dependencies?.['dsh-slime-ab'] === undefined) {
    throw new Error(`Profile ${name} is missing the dsh-slime-ab dependency`)
  }

  const patchFile = join(PATCH_DIR, mode === 'traditional' ? 'traditional.yml' : 'slime.yml')
  const dumped = runDshSync(dsh, [
    '--profile',
    name,
    ...(modelPatch === null ? [] : ['--patch', modelPatch]),
    '--patch',
    patchFile,
    '--dump-config',
  ])
  if (dumped.status !== 0) {
    throw new Error(`Failed to verify profile ${name}: ${commandFailure(dumped)}`)
  }
  verifyProfileConfig(dumped.stdout, mode)
  return { name, profileDir, patchFile, modelPatch }
}

function parseJsonLines(text) {
  const events = []
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('{')) continue
    try {
      events.push(JSON.parse(trimmed))
    } catch {}
  }
  return events
}

function findSessionPath(sessionsRoot, sessionId) {
  if (!sessionId || !existsSync(sessionsRoot)) return null
  const queue = [{ dir: sessionsRoot, depth: 0 }]
  while (queue.length > 0) {
    const { dir, depth } = queue.shift()
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const next = join(dir, entry.name)
      if (entry.name === sessionId) {
        for (const filename of ['session.v4.jsonl.zstd', 'session.v4.jsonl']) {
          const candidate = join(next, filename)
          if (existsSync(candidate)) return candidate
        }
      }
      if (depth < 4) queue.push({ dir: next, depth: depth + 1 })
    }
  }
  return null
}

function loadSessionSummary(sessionPath) {
  if (!sessionPath) return null
  const raw = readFileSync(sessionPath)
  const text = sessionPath.endsWith('.zstd')
    ? (typeof zlib.zstdDecompressSync === 'function'
      ? zlib.zstdDecompressSync(raw).toString('utf8')
      : null)
    : raw.toString('utf8')
  if (text === null) {
    throw new Error('This Node.js runtime lacks zstdDecompressSync; use Node.js 22.15 or newer')
  }
  const rows = text
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line))
  return summarizeSessionRows(rows)
}

function emptySessionSummary(finalEvent) {
  const reason = finalEvent?.reason
  return {
    provider: null,
    model: null,
    contextWindow: null,
    steps: 0,
    toolCalls: 0,
    toolErrors: 0,
    toolNames: {},
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    processedTokens: 0,
    actionBytes: 0,
    renderedObservationBytes: 0,
    approvals: 0,
    approvalOutcomes: {},
    titleRequests: 0,
    turnCompleted: reason?.kind === 'completed',
    turnEndReason: reason,
    turnMs: null,
    finalText: finalEvent?.text ?? '',
  }
}

function spawnCapture(command, args, { cwd, env, timeoutMs, input, windowsVerbatimArguments }) {
  return new Promise((resolvePromise) => {
    let child
    try {
      child = spawn(command, args, {
        cwd,
        env,
        windowsHide: true,
        windowsVerbatimArguments,
      })
    } catch (error) {
      resolvePromise({
        code: null,
        signal: null,
        timedOut: false,
        stdout: '',
        stderr: '',
        error,
      })
      return
    }

    let stdout = ''
    let stderr = ''
    let timedOut = false
    let settled = false
    const timer = setTimeout(() => {
      timedOut = true
      try {
        child.kill()
      } catch {}
    }, timeoutMs)

    const finish = (result) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolvePromise(result)
    }

    child.stdout?.setEncoding('utf8')
    child.stderr?.setEncoding('utf8')
    child.stdout?.on('data', (chunk) => {
      stdout += chunk
    })
    child.stderr?.on('data', (chunk) => {
      stderr += chunk
    })
    child.on('error', (error) => {
      finish({
        code: null,
        signal: null,
        timedOut,
        stdout,
        stderr,
        error,
      })
    })
    child.on('close', (code, signal) => {
      finish({
        code,
        signal,
        timedOut,
        stdout,
        stderr,
      })
    })
    try {
      child.stdin?.setEncoding('utf8')
      child.stdin?.end(input, 'utf8')
    } catch {}
  })
}

async function runOne({ options, dshHome, profile, scenario, runNumber, logPath }) {
  const invocation = buildInvocation(options.dsh, [
    '--profile',
    profile.name,
    ...(profile.modelPatch === null ? [] : ['--patch', profile.modelPatch]),
    '--patch',
    profile.patchFile,
    '--json',
    '-',
  ])
  const env = {
    ...process.env,
    ...invocation.env,
    DSH_SLIME_AB_MODE: profile.mode,
    DSH_SLIME_AB_SCENARIO: scenario,
    DSH_SLIME_AB_LOG: logPath,
    DSH_SLIME_AB_APPROVAL: 'allowed-once',
  }
  rmSync(logPath, { force: true })
  const startedAt = Date.now()
  const processResult = await spawnCapture(invocation.command, invocation.args, {
    cwd: REPO_ROOT,
    env,
    timeoutMs: options.timeoutMs,
    input: TASK_PROMPTS[scenario],
    windowsVerbatimArguments: invocation.windowsVerbatimArguments,
  })
  const wallMs = Date.now() - startedAt
  const events = parseJsonLines(processResult.stdout)
  const finalEvent = events.filter((event) => event?.type === 'final').at(-1)
  const sessionId = events.find((event) => event?.type === 'session')?.sessionId ?? null
  const sessionPath = findSessionPath(join(dshHome, 'sessions'), sessionId)

  let session
  try {
    session = loadSessionSummary(sessionPath) ?? emptySessionSummary(finalEvent)
  } catch (error) {
    session = {
      ...emptySessionSummary(finalEvent),
      parseError: error instanceof Error ? error.message : String(error),
    }
  }
  if (sessionId !== null) session.sessionId = sessionId
  if (sessionPath !== null) session.sessionPath = sessionPath

  const pluginText = existsSync(logPath) ? readFileSync(logPath, 'utf8') : ''
  const pluginLog = parsePluginLog(pluginText)
  const pluginMetrics = summarizePluginCalls(pluginLog.calls)
  const workflow = evaluateWorkflow({
    mode: profile.mode,
    calls: pluginLog.calls,
    session,
    scenario,
  })
  const outcome = classifyOutcome({
    success: workflow.success,
    session,
    processResult: { ...processResult, code: processResult.code },
  })

  return {
    scenario,
    mode: profile.mode,
    run: runNumber,
    success: workflow.success,
    outcome,
    goalSatisfied: workflow.goalSatisfied,
    workflowCompliant: workflow.workflowCompliant,
    finalAnswerMatched: finalAnswerMatchesDone(session.finalText),
    finalState: workflow.finalState,
    session,
    plugin: {
      ...pluginMetrics,
      approvalRequests: pluginLog.approvals.length,
      trace: buildToolTrace(pluginLog.calls),
    },
    process: {
      code: processResult.code,
      signal: processResult.signal,
      timedOut: processResult.timedOut,
      wallMs,
      error: processResult.error instanceof Error ? processResult.error.message : undefined,
      stderrTail: processResult.stderr.slice(-2000),
    },
    logPath: options.keepLogs === undefined ? undefined : logPath,
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  if (options.help) {
    printHelp()
    return
  }

  const dshHome = getDshHome()
  const modelPatch = resolveModelPatch(options, dshHome)
  const selectedModes = options.mode === 'both' ? MODES : [options.mode]
  const profiles = {}
  for (const mode of selectedModes) {
    const ready = ensureProfile({
      dsh: options.dsh,
      dshHome,
      prefix: options.profilePrefix,
      mode,
      modelPatch,
    })
    profiles[mode] = { ...ready, mode, modelPatch }
  }

  if (options.prepareOnly) {
    const result = {
      prepared: true,
      dshHome,
      baseProfile: options.baseProfile,
      modelPatch,
      profiles: Object.fromEntries(Object.entries(profiles).map(([mode, profile]) => [
        mode,
        { name: profile.name, profileDir: profile.profileDir, patchFile: profile.patchFile },
      ])),
    }
    if (options.json) {
      console.log(JSON.stringify(result, null, 2))
    } else {
      console.log(`DSH_HOME: ${dshHome}`)
      console.log(modelPatch === null
        ? 'Model route patch: none (using the headless default route)'
        : `Model route patch: ${modelPatch}`)
      for (const profile of Object.values(profiles)) {
        console.log(`Ready: ${profile.name} (${profile.profileDir})`)
        console.log(`Patch: ${profile.patchFile}`)
      }
    }
    return
  }

  const workDir = options.keepLogs === undefined
    ? mkdtempSync(join(tmpdir(), 'dsh-slime-ab-'))
    : resolve(options.keepLogs)
  mkdirSync(workDir, { recursive: true })

  const runs = []
  try {
    for (let runIndex = 0; runIndex < options.runs; runIndex += 1) {
      for (const scenario of options.scenarios) {
        const modeOrder = selectedModes.length === 2 && runIndex % 2 === 1
          ? [...selectedModes].reverse()
          : selectedModes
        for (const mode of modeOrder) {
          const logPath = join(
            workDir,
            `${scenario}-${mode}-run${runIndex + 1}.jsonl`,
          )
          console.error(
            `[run ${runIndex + 1}/${options.runs}] ${scenario} / ${mode} ...`,
          )
          const result = await runOne({
            options,
            dshHome,
            profile: profiles[mode],
            scenario,
            runNumber: runIndex + 1,
            logPath,
          })
          runs.push(result)
          console.error(
            `  -> ${result.outcome}; calls=${result.session.toolCalls}; `
            + `tokens=${result.session.processedTokens}; ${result.process.wallMs}ms`,
          )
        }
      }
    }

    const summaries = aggregateRuns(runs)
    const comparisons = buildComparisons(summaries)
    const firstModel = runs.find((run) => run.session?.model)
    const report = {
      generatedAt: new Date().toISOString(),
      prompt: options.scenarios.length === 1 ? TASK_PROMPTS[options.scenarios[0]] : undefined,
      prompts: Object.fromEntries(options.scenarios.map((scenario) => [
        scenario,
        TASK_PROMPTS[scenario],
      ])),
      targetTitle: TARGET_TITLE,
      targetSentence: TARGET_SENTENCE,
      longWorkflowTargets: LONG_WORKFLOW_TARGETS,
      catalog: {
        initial: CATALOG_INITIAL,
        final: CATALOG_FINAL,
      },
      dsh: options.dsh,
      dshHome,
      modelPatch,
      scenarios: options.scenarios,
      modes: selectedModes,
      runsPerMode: options.runs,
      experiment: {
        slimeToolProjection: 'compact-model',
      },
      model: firstModel
        ? { provider: firstModel.session.provider, model: firstModel.session.model }
        : null,
      runs,
      summary: summaries,
      comparisons,
    }

    if (options.report !== undefined) {
      const reportPath = resolve(options.report)
      mkdirSync(dirname(reportPath), { recursive: true })
      writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8')
    }

    if (options.json) {
      console.log(JSON.stringify(report, null, 2))
    } else {
      if (report.model?.model) {
        console.log(`Model: ${report.model.provider}/${report.model.model}`)
      }
      console.log(formatSummaryTable(summaries))
      console.log('')
      console.log('Notes:')
      console.log('- Both modes receive the same scenario prompt, model route, in-memory fixture, and DSH headless runner.')
      console.log('- Common DSH tools are disabled so only the mode-specific tool surface is model-visible.')
      console.log('- Token counts come from DSH session usage; total tokens include cached context reads.')
      console.log('- Slime profiles use a deterministic allowed-once approval answerer for the tab-close step.')
      console.log('- long-workflow adds four linked pages, three exact notes, catalog create/update, and per-page DOM drift.')
      console.log('- Use --json or --report for per-run call traces and exact token metrics.')
    }
  } finally {
    if (options.keepLogs === undefined) {
      rmSync(workDir, { recursive: true, force: true })
    }
  }
}

if (resolve(process.argv[1] ?? '') === SCRIPT_PATH) {
  main().catch((error) => {
    console.error(error?.stack ?? error)
    process.exitCode = 1
  })
}
