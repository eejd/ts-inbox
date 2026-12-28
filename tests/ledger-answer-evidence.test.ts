import { describe, expect } from 'claude-code/testing'
import { test } from './test-with-timeout'

import { EMPTY } from '../core/domain/ledger'
import { CLAUDE_CODE } from '../core/domain/model-text'
import { addAgentItem, applyExchangeUpdate } from '../core/domain/ledger-update'
import { parseReply } from '../core/domain/reply-parse'
import { appliedCatchUp } from '../core/runtime/session-status'
import { applied, endTurn, turnStarted } from '../core/runtime/session-turns'
import { emptySession } from '../core/view/session-files'
import type { Exchange, Item, Ledger, Session } from '../types'

const exchange = (person: string | null, reply: string): Exchange => ({
  person,
  trigger: null,
  activity: [],
  reply,
  turn: 2,
  press: null,
  screen: '',
  tasks: [],
})

function recorded(ask: string, options: string[], rec: string | null, at = 1): Ledger {
  return addAgentItem({ ...EMPTY, turn: 1 }, { kind: 'question', ask, options, rec, helps: [] }, at).ledger
}

const update = (text: string) => {
  const parsed = parseReply(text)
  if (!parsed) throw new Error(`not an update: ${text}`)
  return parsed
}

const only = (ledger: Ledger): Item => {
  const [item] = ledger.items
  if (!item) throw new Error('no open item')
  return item
}

describe('what shows that the person answered a question', () => {
  test('a catch-up over missed turns takes no answer the person gave before the question', () => {
    const s = { ...emptySession(), ledger: recorded('Use blue?', ['Yes', 'No'], 'Yes') }
    const behind: Session = { ...s, presence: { ...s.presence, ledgerState: 'behind' } }
    const open = (from: Session, conversation: string | null, outcome = 'Yes') => {
      const answer =
        conversation === null ? null : { update: update(`CLOSED: i1 | ${outcome}`), conversation, askedAt: 2 }
      return appliedCatchUp(from, from, answer, 2, false)
    }
    const before = 'Person: Yes, run the tests\nAgent: Use blue? I recommend Yes.'
    expect(open(behind, before).ledger.items).toHaveLength(1)
    expect(open(behind, `${before}\nPerson: Check the logs`).ledger.items).toHaveLength(1)
    expect(open(behind, `${before}\nPerson: Yes`).ledger.items).toEqual([])
    const unadvised = { ...behind, ledger: recorded('Use blue?', ['Yes', 'No'], null) }
    expect(open(unadvised, 'Agent: Use blue?').ledger.items).toHaveLength(1)

    const failed = open(behind, null)
    expect(failed.presence.ledgerState).toBe('failed')
    expect(open(failed, before).ledger.items).toHaveLength(1)
    const retried = open(failed, `${before}\nPerson: Yes`)
    expect(retried.ledger.items).toEqual([])
    expect(retried.presence.hasMissedTurns).toBe(false)
  })

  test('a catch-up over missed turns counts answers from the last time the agent changed the question', () => {
    const base = emptySession()
    const s: Session = {
      ...base,
      ledger: recorded('Use blue?', ['Yes', 'No'], 'Yes'),
      presence: { ...base.presence, ledgerState: 'behind' },
    }
    const changed = { ...s, ledger: { ...s.ledger, items: s.ledger.items.map(i => ({ ...i, reportedAt: 5 })) } }
    const open = (from: Session, conversation: string) => {
      const answer = { update: update('CLOSED: i1 | Yes'), conversation, askedAt: 9 }
      return appliedCatchUp(from, from, answer, 9, false).ledger.items.length
    }
    const answered = 'Person: Go on\nAgent: Use blue?\nPerson: Yes\n'
    expect(open(s, `${answered}Agent: You said yes to "Use blue?"`)).toBe(0)
    expect(open(changed, `${answered}Agent: That was wrong. Use blue?`)).toBe(1)
    expect(open(changed, `${answered}Agent: Okay, I will use blue.`)).toBe(0)
    const japanese = { ...s, ledger: recorded('青にしますか?', ['はい', 'いいえ'], 'はい') }
    const asked = 'Person: はい、テストして\nAgent: 青にしますか？'
    const close = { update: update('CLOSED: i1 | はい'), conversation: asked, askedAt: 9 }
    expect(appliedCatchUp(japanese, japanese, close, 9, false).ledger.items).toHaveLength(1)
    expect(open(changed, `${answered}Agent: That was wrong. Use blue?\nPerson: Yes`)).toBe(0)
    expect(open(s, 'Person: Yes\nAgent: Paint it?\nPerson: Yes\nAgent ran: grep "Use blue?" README.md')).toBe(0)
  })

  test('a prompt a schedule sent is not the person’s answer', () => {
    const base = emptySession()
    const s: Session = { ...base, ledger: { ...recorded('Use blue?', ['Yes', 'No'], 'Yes', 50), turn: 2 } }
    const read = (isScheduled: boolean) => {
      const turn = { ...s.turn, person: 'Check the build', isScheduled }
      const prompted = turnStarted({ ...s, turn }, 60)
      const ended = endTurn(CLAUDE_CODE, prompted, 'Done.', false, { at: 65 })
      return applied(ended, update('CLOSED: i1 | Yes'), 80, 66, false).ledger.items.length
    }
    expect(read(true)).toBe(1)
    expect(read(false)).toBe(0)
    s.ledger.items = s.ledger.items.map(i => ({ ...i, at: null }))
    expect(read(true)).toBe(1)
    const answer = { update: update('CLOSED: i1 | Yes'), conversation: 'Person: Check the build', askedAt: 70 }
    expect(appliedCatchUp(s, s, answer, 80, false).ledger.items).toHaveLength(1)
  })

  test('a recommendation changed during a turn needs the person’s words when the update read an earlier prompt', () => {
    const asked = recorded('Use blue?', ['Yes', 'No'], 'No', 10)
    const changed = { ...asked, items: asked.items.map(i => ({ ...i, reportedAt: 50 })) }
    const read = (person: string, startedAt: number) =>
      applyExchangeUpdate(
        changed,
        update('CLOSED: i1 | No'),
        { ...exchange(person, 'I now think not.'), startedAt, heard: { at: 60, isExact: false } },
        90,
        80,
      ).items
    expect(read('Look again', 40)).toHaveLength(1)
    expect(read('Go with your pick', 55)).toEqual([])
  })

  test('an answer typed while the update that adds its question still runs closes the question', () => {
    const asking = { ...exchange('Paint it', 'Blue or green?'), turn: 1, endedAt: 50 }
    const base = applyExchangeUpdate(
      { ...EMPTY, turn: 1 },
      update('NEW: question | - | Paint it blue or green? | Blue / Green | -'),
      asking,
      80,
      51,
    )
    expect(only(base)).toMatchObject({ at: 80, askedAt: 50 })
    const read = (at: number) =>
      applyExchangeUpdate(
        base,
        update('CLOSED: i1 | Blue'),
        { ...exchange('Blue', 'OK.'), heard: { at, isExact: true } },
        95,
        90,
      ).items
    expect(read(60)).toEqual([])
    expect(read(40)).toHaveLength(1)
  })

  test('a close with the recommendation needs the recommendation’s own words from the person', () => {
    const open = (options: string[], rec: string, outcome: string, person: string) =>
      applyExchangeUpdate(
        recorded('Which one?', options, rec, 50),
        update(`CLOSED: i1 | ${outcome}`),
        { ...exchange(person, 'Noted.'), turn: 1, heard: { at: 60, isExact: false } },
        90,
        80,
      ).items.length
    expect(open(['Yes', 'No'], 'Yes', 'The user said Yes', 'Check the logs')).toBe(1)
    expect(open(['C++', 'C#'], 'C#', 'C#.', 'Go on')).toBe(1)
    expect(open(['C++', 'C#'], 'C#', 'C#.', 'C# please')).toBe(0)
    expect(open(['No', 'Node'], 'No', 'Node', 'Node')).toBe(0)
    expect(open(['No', 'Node'], 'No', 'No', 'Node')).toBe(1)
    expect(open(['👍', '👎'], '👍', '👍', '👍')).toBe(0)
    expect(open(['👍', '👎'], '👍', '👍', 'Go on')).toBe(1)
    expect(open(['Sí', 'No'], 'Sí', 'Sí', 'Sí'.normalize('NFD'))).toBe(0)
  })
})
