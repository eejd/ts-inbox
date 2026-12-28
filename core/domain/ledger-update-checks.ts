import type { Closed, Exchange, HeardAt, Item, Ledger } from '../../types'
import { recommendedOption } from './ask-match'
import { keyWords, words } from './ask-words'
import { namesThing } from './ask-subject'
import { isAgentMessage } from './conversation'
import { isWorkOutcome } from './ledger-close'
import { withdrawsRec } from './reply-parse'
import type { Update } from './reply-parse'
import { stem } from './status-limits'

/**
 * Words an answer can hold without naming what it answers: yes and no, go-aheads, put-offs, picks by place or by the
 * recommendation, the words that say a step was done, and the words of an answer told in the third person, as "the
 * user approved".
 */
const BARE_ANSWER_WORDS = new Set(
  `yes yeah yep sure okay fine good great sounds agree agreed approve approved lgtm let lets ahead proceed continue
not yet now later nope never mind skip both neither either none recommended recommendation option first second third
last one two three done did finished completed ran please thanks thank keep leave that this them those go
user person they said says answered chose picked wants asked confirmed`
    .split(/\s+/)
    .map(stem),
)

const stemsOf = (text: string) => new Set([...keyWords(text)].map(stem))

/** The stems of `text` that name a thing: its key words other than BARE_ANSWER_WORDS. */
const namedStems = (text: string) => [...stemsOf(text)].filter(w => !BARE_ANSWER_WORDS.has(w))

const itemStems = (item: Pick<Item, 'ask' | 'options' | 'label'>) =>
  stemsOf([item.ask, ...item.options, item.label ?? ''].join(' '))

/**
 * Whether `answer`, given as the person's answer to `item`, was meant for another open item: it shares a word with
 * that item's ask, options or label, and none with `item`'s. "Change captions first" on "Hide the daytime row now?",
 * while "Change the captions or the timing first?" is open, is the model mixing up two items. An answer that names
 * nothing, or names something no open item names, as "Use SQLite instead", is left to the model.
 */
export function isAnswerForOther(
  item: Pick<Item, 'id' | 'ask' | 'options' | 'label'>,
  answer: string,
  open: readonly Pick<Item, 'id' | 'ask' | 'options' | 'label'>[],
): boolean {
  const named = namedStems(answer)
  const fits = (other: Pick<Item, 'ask' | 'options' | 'label'>) => {
    const known = itemStems(other)
    return named.some(w => known.has(w))
  }

  return !fits(item) && open.some(o => o.id !== item.id && fits(o))
}

const sameText = (a: string, b: string) =>
  a.trim().toLowerCase().replace(/\s+/g, ' ') === b.trim().toLowerCase().replace(/\s+/g, ' ')

/** An outcome without the "closed by <agent>: " an agent's close starts with. */
const AGENT_CLOSE = /^closed by \w+: /i

/**
 * Whether a close of work done or overtaken that names a particular thing, as "done: posted the issue as #615",
 * repeats word for word the outcome of an item that closed before, by the inbox, by the agent or earlier in the same
 * update: the model copying one close onto another item. A generic outcome, as "done: pushed", can close two items.
 */
export function repeatsEarlierOutcome(
  closed: readonly Pick<Closed, 'id' | 'outcome'>[],
  close: Update['closed'][number],
): boolean {
  const work = (outcome: string) => outcome.replace(AGENT_CLOSE, '')
  const outcome = work(close.outcome)
  const isSpecific = isWorkOutcome(outcome) && namesThing(outcome)

  return isSpecific && closed.some(c => c.id !== close.id && sameText(work(c.outcome), outcome))
}

/** Whether a CLOSED outcome is the person's answer, not one of systemText's "done:" or "no longer applies:" forms. */
export function isPersonsAnswer(outcome: string): boolean {
  return outcome.trim() !== '' && !isWorkOutcome(outcome)
}

/** How far the person has been heard: the turn of the last prompt an update read, and when they wrote, if known. */
export type Heard = { turn: number; last?: HeardAt }

/**
 * Whether the person has sent something since `item` was asked, or was last changed by the agent. Until then no answer
 * to it can be theirs, whatever the model says: it may have read the agent's own recommendation as one. Every prompt
 * counts a turn, but one that waited in the host's queue can be older than a question its turn comes after.
 */
function isHeardSince(item: Pick<Item, 'turn' | 'at' | 'reportedAt'>, heard: Heard): boolean {
  const askedAt = item.reportedAt ?? item.at
  const { last } = heard
  if (last && askedAt !== null) {
    if (askedAt <= last.at) return true
    if (last.isExact || item.reportedAt !== undefined) return false
  }

  return item.turn < heard.turn
}

/**
 * `update` without what the exchanges it read cannot support: answers when every person's message since the question
 * came from another agent or there was none, as `isHeardSince` says, and for questions the agent recorded,
 * options, recommendations and asks nobody said. When what the person sent since a question may not be among
 * `exchanges`, with no `heard` or in the question's own turn, an answer that is the agent's own recommendation needs a
 * word of it from the person. The `unsaidRecs` of the result name the NEW lines whose recommendation nobody said. A
 * catch-up reads several exchanges, so `exchanges` holds each one's person's message and reply. With none to read, only
 * the answers are checked.
 */
export function exchangeChecked(
  ledger: Ledger,
  update: Update,
  exchanges: readonly Pick<Exchange, 'person' | 'reply'>[],
  heard: Heard | null,
): Update {
  const isSaidByPerson = saidIn(
    exchanges.filter(ex => !isAgentMessage(ex.person)).map(({ person }) => ({ person, reply: '' })),
  )
  const isAnswerable = (item: Item, answer: string) => {
    const since = heard ? exchanges.slice(-Math.max(1, heard.turn - item.turn)) : exchanges
    if (since.length > 0 && since.every(ex => isAgentMessage(ex.person))) return false
    if (heard && !isHeardSince(item, heard)) return false
    // Then the words they sent since may still be on their way to the agent.
    if (heard && item.turn < heard.turn) return true
    const isOwnAdvice = item.rec !== null && recommendedOption(item.options, answer) === item.rec

    return !isOwnAdvice || isSaidByPerson(answer)
  }
  const closed = update.closed.filter(c => {
    const item = ledger.items.find(i => i.id === c.id)

    return !item || !isPersonsAnswer(c.outcome) || isAnswerable(item, c.outcome)
  })
  if (exchanges.length === 0) return { ...update, closed }

  const isSaid = saidIn(exchanges)
  const unsaidRecs = new Set(update.added.flatMap((a, at) => (a.rec !== null && !isSaid(a.rec) ? [at] : [])))

  return { ...update, closed, updated: groundedUpdates(ledger, update.updated, isSaid), unsaidRecs }
}

/**
 * Whether a word of `text` is in a person's message or reply of `exchanges`. Text made only of BARE_ANSWER_WORDS, as
 * "Yes", needs one of those words: "The build passed." does not say Yes.
 */
function saidIn(exchanges: readonly Pick<Exchange, 'person' | 'reply'>[]): (text: string) => boolean {
  const all = exchanges.map(ex => `${ex.person ?? ''} ${ex.reply}`).join(' ')
  const said = stemsOf(all)
  const saidWords = new Set(words(all).map(stem))

  return text => {
    const named = namedStems(text)
    return named.length > 0 ? named.some(w => said.has(w)) : words(text).some(w => saidWords.has(stem(w)))
  }
}

/**
 * `updated` without the options and recommendations nothing in the exchange said, for questions the agent recorded.
 * The agent chose those options, so a new option, recommendation or ask stays only when a word of it is in the
 * person's message or the reply. "Read the code first" does not replace "Build our own instead" unless one of them
 * said so.
 */
function groundedUpdates(
  ledger: Ledger,
  updated: Update['updated'],
  isSaid: (text: string) => boolean,
): Update['updated'] {
  return updated.map(change => {
    const item = ledger.items.find(i => i.id === change.id)
    if (item?.from !== 'record') return change
    const isNew = (option: string) => !item.options.some(o => sameText(o, option))
    const options = change.options && change.options.filter(isNew).every(isSaid) ? change.options : null
    const named = recommendedOption(options ?? item.options, change.rec)
    const rec =
      change.rec && (withdrawsRec(change.rec, options ?? item.options) || named === item.rec || isSaid(change.rec))
        ? change.rec
        : null
    const ask = change.ask && isSaid(change.ask) ? change.ask : null

    return { ...change, options, rec, ask }
  })
}
