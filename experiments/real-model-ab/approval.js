import { appendEvent } from './log.js'

export const name = 'dsh-slime-ab-approval'

function resolveOptions(config) {
  const mode = config.mode ?? process.env.DSH_SLIME_AB_MODE ?? 'slime'
  if (mode !== 'slime') return null
  const logPath = config.logPath ?? process.env.DSH_SLIME_AB_LOG
  if (!logPath) {
    throw new Error('DSH_SLIME_AB_LOG is required for the A/B approval policy')
  }
  const decision = config.decision
    ?? process.env.DSH_SLIME_AB_APPROVAL
    ?? 'allowed-once'
  if (decision !== 'allowed-once' && decision !== 'rejected') {
    throw new Error(`Unsupported A/B approval decision: ${decision}`)
  }
  return { decision, logPath }
}

export function apply(ctx, config = {}) {
  const options = resolveOptions(config)
  if (options === null) return
  ctx.on('approval/request', (request) => {
    appendEvent(options.logPath, {
      type: 'approval',
      phase: 'request',
      callId: request.callId ?? null,
      toolName: request.toolName,
      reason: request.reason,
      outcome: options.decision,
    })
    return options.decision
  })
}
