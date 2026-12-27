import { afterEach, beforeEach, expect, setDefaultTimeout, test } from 'bun:test'

import { createInbox } from '../src/host'
import { deps, endAgent, endWorld, makeCtx, pi, prompt, settle, startWorld, state, w } from './host-harness'

setDefaultTimeout(60_000)
beforeEach(startWorld)
afterEach(endWorld)

const record = (input: Record<string, unknown>) =>
  w.tools.get('record').execute('call', input, undefined, undefined, makeCtx())

test('a question the inbox model reads in a reply is announced once, as read from the reply', async () => {
  createInbox(pi(), deps())
  await prompt('Add a greeting CLI')
  await endAgent('Plan written. Which runtime?')
  await settle()
  const [item] = state().ledger.items
  expect(w.asks).toEqual([
    {
      sessionId: expect.any(String),
      opened: [{ id: item.id, ask: 'Use Node or Python?', context: '', options: ['Node', 'Python'], from: 'update' }],
      closed: [],
    },
  ])
})

test('a recorded question is announced with its context, and its close by the agent carries no answer', async () => {
  createInbox(pi(), deps())
  await prompt('Pick a color')
  await record({ kind: 'question', ask: 'Use blue?', context: 'It matches the logo.', options: ['Yes', 'No'] })
  await settle()
  const id = state().ledger.items[0].id
  expect(w.asks.at(-1)!.opened).toEqual([
    { id, ask: 'Use blue?', context: 'It matches the logo.', options: ['Yes', 'No'], from: 'record' },
  ])
  await w.tools.get('close').execute('call', { id, reason: 'Not needed now' }, undefined, undefined, makeCtx())
  await settle()
  expect(w.asks.at(-1)).toMatchObject({ opened: [], closed: [{ id, answer: null }] })
})
