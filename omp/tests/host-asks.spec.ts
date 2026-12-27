import { afterEach, beforeEach, expect, setDefaultTimeout, test } from 'bun:test'

import { NO_HOLDS } from '../../core/view/timing'
import { createInbox } from '../src/host'
import { call, deps, endAgent, endWorld, makeCtx, pi, prompt, settle, startWorld, state, w } from './host-harness'

setDefaultTimeout(60_000)
beforeEach(startWorld)
afterEach(endWorld)

const record = (input: Record<string, unknown>) =>
  w.tools.get('record').execute('call', input, undefined, undefined, makeCtx())

async function withQuestion() {
  const inbox = createInbox(pi(), deps())
  await prompt('Add a greeting CLI')
  await endAgent('Plan written. Which runtime?')
  await settle()
  return { inbox, id: state().ledger.items[0].id as string }
}

async function afterUndo() {
  w.clock += 5000
  w.timers.at(-1)!.fn()
  await settle()
}

const QUESTION = { ask: 'Use Node or Python?', context: '', options: ['Node', 'Python'], from: 'update' as const }

test('a question the inbox model reads in a reply is announced once, as read from the reply', async () => {
  const { id } = await withQuestion()
  expect(w.asks).toEqual([{ sessionId: expect.any(String), asks: [{ id, ...QUESTION }], closed: [] }])
})

test('a recorded question is announced with its context, and as closed when the agent closes it with an answer', async () => {
  createInbox(pi(), deps())
  await prompt('Pick a color')
  await record({ kind: 'question', ask: 'Use blue?', context: 'It matches the logo.', options: ['Yes', 'No'] })
  await settle()
  const id = state().ledger.items[0].id
  expect(w.asks.at(-1)!.asks).toEqual([
    { id, ask: 'Use blue?', context: 'It matches the logo.', options: ['Yes', 'No'], from: 'record' },
  ])
  await w.tools.get('close').execute('call', { id, answer: 'Yes' }, undefined, undefined, makeCtx())
  await settle()
  expect(state().ledger.closed.at(-1)).toMatchObject({ id, how: 'answered' })
  expect(w.asks.at(-1)).toMatchObject({ asks: [], closed: [id] })
  expect(w.answers).toEqual([])
})

test('an answer is offered only when it goes to the agent, and Undo before that announces the question again', async () => {
  const { inbox, id } = await withQuestion()
  await inbox.press(makeCtx(), { action: 'answer', id, option: 'Node' }, NO_HOLDS)
  expect(w.asks).toHaveLength(1)
  await inbox.press(makeCtx(), { action: 'undo', id }, NO_HOLDS)
  await settle()
  expect(w.asks.at(-1)).toMatchObject({ asks: [{ id, ...QUESTION }], closed: [] })
  expect(w.answers).toEqual([])

  await inbox.press(makeCtx(), { action: 'answer', id, option: 'Python' }, NO_HOLDS)
  await afterUndo()
  expect(w.answers).toMatchObject([{ id, answer: 'Python' }])
  expect(w.sent).toHaveLength(1)
})

test('an answer that another extension refuses is not sent, and its row says why', async () => {
  const { inbox, id } = await withQuestion()
  w.onAnswer = ({ hold }) => hold(Promise.resolve('already answered in the web queue: Python'))
  await inbox.press(makeCtx(), { action: 'answer', id, option: 'Node' }, NO_HOLDS)
  await afterUndo()
  expect(w.sent).toEqual([])
  const screen = await inbox.screen(makeCtx())
  expect(screen.view.lastActions[id]?.delivery).toMatchObject({
    state: 'failed',
    reason: '"Use Node or Python?" was already answered in the web queue: Python',
  })
})

test('a held answer goes to the agent once the other extension lets it', async () => {
  const { inbox, id } = await withQuestion()
  const verdict = Promise.withResolvers<null>()
  w.onAnswer = ({ hold }) => hold(verdict.promise)
  await inbox.press(makeCtx(), { action: 'answer', id, option: 'Node' }, NO_HOLDS)
  w.clock += 5000
  w.timers.at(-1)!.fn()
  await Bun.sleep(50)
  expect(w.answers).toHaveLength(1)
  expect(w.sent).toEqual([])
  expect(JSON.stringify((await prompt('Meanwhile')) ?? null)).not.toContain('Node or Python')
  verdict.resolve(null)
  await settle()
  expect(w.sent.map(m => m.text)).toEqual(['Re "Use Node or Python?": Node'])
})

test('a held answer does not reach the conversation that follows a clear', async () => {
  const { inbox, id } = await withQuestion()
  const verdict = Promise.withResolvers<null>()
  w.onAnswer = ({ hold }) => hold(verdict.promise)
  await inbox.press(makeCtx(), { action: 'answer', id, option: 'Node' }, NO_HOLDS)
  w.clock += 5000
  w.timers.at(-1)!.fn()
  await Bun.sleep(50)
  await call('session_clear', { type: 'session_clear' })
  verdict.resolve(null)
  await settle()
  expect(w.answers).toHaveLength(1)
  expect(w.sent).toEqual([])
})

test('a cleared conversation announces its questions as closed', async () => {
  const { id } = await withQuestion()
  await call('session_clear', { type: 'session_clear' })
  await settle()
  expect(w.asks.at(-1)).toMatchObject({ asks: [], closed: [id] })
})
