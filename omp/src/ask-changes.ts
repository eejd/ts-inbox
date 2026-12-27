import type { Ledger } from '../../types'

/** The channel on omp's event bus where the inbox says which questions it opened and closed. */
export const ASKS_CHANNEL = 'inbox:asks'

/** What one change of a session's ledger did to its questions, for another extension to follow. */
export type AskChanges = {
  sessionId: string
  /** `from` is what added it: the agent's `record` call, or the inbox model's reading of a reply. */
  opened: { id: string; ask: string; context: string; options: string[]; from: 'record' | 'update' }[]
  /** `answer` is what the person answered, or null when the question closed any other way. */
  closed: { id: string; answer: string | null }[]
}

/** The questions that opened or closed between two states of a ledger, or null when none did. */
export function askChanges(sessionId: string, before: Ledger, after: Ledger): AskChanges | null {
  if (before.items === after.items) return null
  const questions = (ledger: Ledger) => ledger.items.filter(i => i.kind === 'question')
  const had = new Set(questions(before).map(i => i.id))
  const has = new Set(questions(after).map(i => i.id))
  const opened = questions(after)
    .filter(i => !had.has(i.id))
    .map(({ id, ask, context = '', options, from }) => ({ id, ask, context, options, from }))
  const closed = [...had]
    .filter(id => !has.has(id))
    .map(id => {
      const record = after.closed.findLast(c => c.id === id)

      return { id, answer: record?.how === 'answered' ? record.outcome : null }
    })

  return opened.length + closed.length > 0 ? { sessionId, opened, closed } : null
}
