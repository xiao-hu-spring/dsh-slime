import { createNotesPart } from '../parts/notes.js'

export const name = 'slime-part-notes'
export const inject = ['slime']

export function apply(ctx, config = {}) {
  const part = createNotesPart(config)
  ctx.effect(() => ctx.slime.register(part))
}
