import { answersInFlight } from '../../core/domain/last-actions'
import type { Item, LastAction, Session } from '../../types'

/** The channel on omp's event bus where the inbox says how the questions it shows change. */
export const ASKS_CHANNEL = 'inbox:asks'

/** The channel where the inbox offers a person's answer before it sends it, so another extension can stop it. */
export const ANSWERING_CHANNEL = 'inbox:answering'

/** How long an answer waits for the verdicts on it. */
export const VERDICT_MS = 15_000

/** `from` is what added it: the agent's `record` call, or the inbox model's reading of a reply. */
type Ask = { id: string; ask: string; context: string; options: string[]; from: 'record' | 'update' }

/** What one change of a session did to its questions, for another extension to follow. */
export type AskChanges = {
  sessionId: string
  /** The questions that opened, opened again, or changed, as they are now. */
  asks: Ask[]
  /** The questions that closed with no answer of the person on its way. Such an answer goes to `ANSWERING_CHANNEL`. */
  closed: string[]
}

/** The person's answer to one question, before its message goes to the agent. */
export type AskAnswer = {
  sessionId: string
  id: string
  answer: string
  /**
   * The message waits for `verdict`, and is not sent when it resolves to a reason, which its row then shows. Nor is it
   * sent when `verdict` rejects or takes longer than `VERDICT_MS`. Call it before the listener first awaits: later the
   * message may be on its way, and `hold` throws.
   */
  hold(verdict: Promise<string | null>): void
}

const asksOf = (items: Item[]) =>
  new Map(
    items
      .filter(i => i.kind === 'question')
      .map(({ id, ask, context = '', options, from }): [string, Ask] => [id, { id, ask, context, options, from }]),
  )

/** What changed about the questions between two states of a session, or null when nothing did. */
export function askChanges(sessionId: string, before: Session, after: Session): AskChanges | null {
  if (before.ledger.items === after.ledger.items) return null
  const had = asksOf(before.ledger.items)
  const has = asksOf(after.ledger.items)
  const asks = [...has.values()].filter(ask => !Bun.deepEquals(had.get(ask.id), ask))
  const answered = new Set(
    [...answersInFlight(after.ledger.closed, after)].filter(id => after.lastActions[id]?.action === 'answer'),
  )
  const closed = [...had.keys()].filter(id => !has.has(id) && !answered.has(id))

  return asks.length + closed.length > 0 ? { sessionId, asks, closed } : null
}

/** Offers the answers that the message `deliveryId` carries to `announce`. Returns the verdicts the message waits for. */
export function offerAnswers(
  sessionId: string,
  s: Session,
  deliveryId: string,
  announce: (answer: AskAnswer) => void,
): Promise<string | null>[] {
  const verdicts: Promise<string | null>[] = []
  for (const { id, kind, how, ask, outcome, at } of s.ledger.closed) {
    const last = s.lastActions[id]
    // The agent can close a question while the person's reply to it waits for Undo. Only the press that closed it answers it.
    const isByPerson = last?.at === at && last.action === 'answer' && carries(last, deliveryId)
    if (kind !== 'question' || how !== 'answered' || !isByPerson) continue
    let isOpen = true
    const hold = (verdict: Promise<string | null>) => {
      if (!isOpen) throw new Error('hold was called too late: call it before the listener first awaits')
      verdicts.push(
        verdict.then(
          why => why && `"${ask}" was ${why}`,
          (error: unknown) =>
            `"${ask}" was held back, and what held it failed: ${error instanceof Error ? error.message : error}`,
        ),
      )
    }
    announce({ sessionId, id, answer: outcome, hold })
    isOpen = false
  }

  return verdicts
}

/** Why the message must not go: the first reason among `verdicts`, or that `late` came before them all. Null lets it go. */
export function firstRefusal(verdicts: Promise<string | null>[], late: Promise<void>): Promise<string | null> {
  const refusals = verdicts.map(async verdict => (await verdict) ?? Promise.all(verdicts).then(() => null))

  return Promise.race([...refusals, late.then(() => 'whether it was answered elsewhere could not be checked in time')])
}

const carries = (last: LastAction | undefined, deliveryId: string) =>
  last?.delivery !== undefined && 'id' in last.delivery && last.delivery.id === deliveryId

/** Marks the message's rows as queued while it waits for a verdict, so a prompt before that names none of its answers. */
export function awaitingVerdict<S extends Session>(s: S, deliveryId: string): S {
  const lastActions = Object.fromEntries(
    Object.entries(s.lastActions).map(([id, last]) => [
      id,
      carries(last, deliveryId) && last.delivery?.state === 'unconfirmed'
        ? { ...last, delivery: { ...last.delivery, state: 'queued' as const } }
        : last,
    ]),
  )

  return { ...s, lastActions }
}
