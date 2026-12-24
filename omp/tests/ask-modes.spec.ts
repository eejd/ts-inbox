import { afterEach, beforeEach, expect, setDefaultTimeout, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { createInbox } from '../src/host'
import { conversationOf } from '../src/omp-messages'
import { askOutcome, askQuestions, isDismissedAsk, isEnhancedAsk } from '../src/tool-calls'
import { call, deps, endWorld, pi, prompt, settle, startWorld, state, w } from './host-harness'

setDefaultTimeout(60_000)
beforeEach(startWorld)
afterEach(endWorld)

const QUESTION = 'Which database should the app use?'

const enhanced = (overrides: Record<string, unknown> = {}) => ({
  mode: 'answer',
  question: QUESTION,
  context:
    'SQLite keeps deployment single-file; Postgres supports concurrent writers. The unresolved point is expected write concurrency, and the choice changes the migration and ops plan.',
  options: [
    { id: 'sqlite', label: 'SQLite', description: 'Single file, zero ops; limited concurrent writers.' },
    { id: 'postgres', label: 'Postgres', description: 'Server database, concurrent writers, more ops.' },
  ],
  recommended: 'sqlite',
  references: [
    {
      kind: 'adr',
      title: 'ADR 12: local default',
      locator: 'docs/adr/12.md',
      excerpt: 'The default remains SQLite until concurrency needs are demonstrated.',
      revision: 'abc123',
    },
  ],
  ...overrides,
})

const marker = (status: string, mode = 'answer', presentation = 'native') => ({
  version: 1,
  mode,
  presentation,
  status,
})

const answeredDetails = (mode = 'answer', presentation = 'native') => ({
  answers: [{ name: 'decision', question: QUESTION, answer: 'SQLite' }],
  askModes: marker('answered', mode, presentation),
})

const ANSWER_LINE = `asked the user in a dialog: "${QUESTION}" (options: SQLite (recommended) / Postgres); answer: "${QUESTION}"="SQLite"`
const DISMISSED_LINE = `asked the user in a dialog: "${QUESTION}" (options: SQLite (recommended) / Postgres); the user dismissed it without answering`

test('enhanced askQuestions maps recommended id to index, keeps descriptions, and ignores references', () => {
  const input = enhanced()
  expect(isEnhancedAsk(input)).toBe(true)
  expect(isEnhancedAsk({ ...input, html: '<form></form>' })).toBe(false)
  expect(isEnhancedAsk({ ...input, questions: [] })).toBe(false)
  expect(isEnhancedAsk({ mode: 'other', question: QUESTION })).toBe(false)
  expect(isEnhancedAsk({ mode: 'discuss', question: '   ' })).toBe(false)
  expect(askQuestions(input)).toEqual([
    {
      question: QUESTION,
      options: ['SQLite (Recommended)', 'Postgres'],
      descriptions: {
        'SQLite (Recommended)': 'Single file, zero ops; limited concurrent writers.',
        Postgres: 'Server database, concurrent writers, more ops.',
      },
    },
  ])
  expect(askQuestions(enhanced({ recommended: 'missing' }))[0]?.options).toEqual(['SQLite', 'Postgres'])
  expect(askQuestions(enhanced({ options: undefined, recommended: undefined }))).toEqual([
    { question: QUESTION, options: [], descriptions: {} },
  ])
})

test('marked outcomes map statuses strictly and never treat diagnostic text as a decision', () => {
  const content = [{ type: 'text', text: 'User decision: SQLite\nOption ID: sqlite' }]
  const input = enhanced()
  const outcome = (details: unknown, extra: Record<string, unknown> = {}) =>
    askOutcome({ content, isError: false, details, input, ...extra })

  expect(outcome(answeredDetails())).toEqual({ kind: 'answered', answer: `"${QUESTION}"="SQLite"` })
  expect(outcome(answeredDetails('discuss', 'a2ui'))).toEqual({
    kind: 'answered',
    answer: `"${QUESTION}"="SQLite"`,
  })
  expect(outcome(answeredDetails(), { isError: true })).toBeNull()
  expect(
    outcome({ answers: [{ name: 'decision', question: QUESTION, answer: '  ' }], askModes: marker('answered') }),
  ).toBeNull()
  expect(outcome({ answers: [], askModes: marker('answered') })).toBeNull()
  // Answered marker with only diagnostic text and no structured answers is not a decision.
  expect(outcome({ askModes: marker('answered') })).toBeNull()
  expect(outcome({ askModes: marker('cancelled') })).toEqual({ kind: 'dismissed' })
  expect(outcome({ askModes: marker('interrupted') })).toEqual({ kind: 'dismissed' })
  expect(outcome({ askModes: marker('timed-out') })).toEqual({ kind: 'dismissed' })
  expect(outcome({ askModes: marker('failed') })).toBeNull()
  expect(outcome({ askModes: marker('unavailable') })).toBeNull()
  expect(outcome({ askModes: marker('invalid') })).toBeNull()
  expect(outcome({ askModes: marker('unknown-status') })).toBeNull()
  expect(
    outcome({ askModes: { ...marker('answered'), version: 2 }, answers: [{ question: QUESTION, answer: 'SQLite' }] }),
  ).toBeNull()
  expect(
    outcome({ askModes: { ...marker('answered'), version: '1' }, answers: [{ question: QUESTION, answer: 'SQLite' }] }),
  ).toBeNull()
  expect(
    outcome({
      askModes: { ...marker('answered'), mode: 'other' },
      answers: [{ question: QUESTION, answer: 'SQLite' }],
    }),
  ).toBeNull()
  expect(
    outcome({
      askModes: { ...marker('answered'), presentation: 'other' },
      answers: [{ question: QUESTION, answer: 'SQLite' }],
    }),
  ).toBeNull()
  expect(outcome({ askModes: null })).toBeNull()
  expect(outcome({ askModes: 'answered' })).toBeNull()
  // Unmarked enhanced result is ignored even if it carries legacy-looking details or text.
  expect(outcome({ answers: [{ name: 'decision', question: QUESTION, answer: 'SQLite' }] })).toBeNull()
  expect(outcome(undefined)).toBeNull()
})

test('legacy outcomes keep their old paths', () => {
  const content = [{ type: 'text', text: 'Form answers:\n{"license":"mit"}' }]
  const details = { answers: [{ name: 'license', question: 'License', answer: 'MIT' }] }
  expect(
    askOutcome({ content, isError: false, details, input: { html: '<form><input name="license"></form>' } }),
  ).toEqual({
    kind: 'answered',
    answer: '"License"="MIT"',
  })
  expect(
    askOutcome({
      content,
      isError: false,
      details: { ...details, timedOut: true },
      input: { html: '<form><input name="license"></form>' },
    }),
  ).toEqual({ kind: 'timed-out', answer: '"License"="MIT"' })
  expect(
    askOutcome({
      content: [{ type: 'text', text: 'User chose to chat about this instead of answering.' }],
      isError: false,
      details: { chatRedirect: true },
      input: { questions: [{ question: 'MIT or Apache?', options: [{ label: 'MIT' }] }] },
    }),
  ).toEqual({ kind: 'dismissed' })
  expect(
    askOutcome({
      content: [{ type: 'text', text: 'User selected: Node' }],
      isError: false,
      details: {},
      input: { questions: [{ question: 'Runtime?', options: [{ label: 'Node' }] }] },
    }),
  ).toEqual({ kind: 'answered', answer: 'User selected: Node' })
})

test('isDismissedAsk uses marked results and ignores failed or answered markers', () => {
  const message = (details: unknown, isError = false) => ({
    role: 'toolResult',
    toolName: 'ask',
    content: [{ type: 'text', text: 'diagnostic text' }],
    isError,
    details,
  })
  expect(isDismissedAsk(message({ askModes: marker('cancelled') }))).toBe(true)
  expect(isDismissedAsk(message({ askModes: marker('timed-out') }))).toBe(true)
  expect(isDismissedAsk(message({ askModes: marker('failed') }, true))).toBe(false)
  expect(isDismissedAsk(message(answeredDetails()))).toBe(false)
})

test('an unmarked error from an enhanced ask is not a dismissal', () => {
  const result = { role: 'toolResult', toolName: 'ask', toolCallId: 'a1', content: [], isError: true }
  const asked = {
    role: 'assistant',
    content: [{ type: 'toolCall', id: 'a1', name: 'ask', arguments: enhanced({ mode: 'discuss' }) }],
  }
  expect(isDismissedAsk(result, [asked, result])).toBe(false)
})

test('an answered enhanced discussion or A2UI dialog shows exactly one confirmed decision in live activity', async () => {
  for (const [mode, presentation] of [
    ['answer', 'native'],
    ['discuss', 'native'],
    ['answer', 'a2ui'],
    ['discuss', 'a2ui'],
  ] as const) {
    startWorld()
    createInbox(pi(), deps())
    await prompt('Pick a database')
    const input = enhanced({ mode })
    await call('tool_execution_start', { toolCallId: 'a1', toolName: 'ask', args: input })
    await call('tool_result', {
      toolCallId: 'a1',
      toolName: 'ask',
      input,
      content: [{ type: 'text', text: 'User decision: SQLite\nOption ID: sqlite' }],
      isError: false,
      details: answeredDetails(mode, presentation),
    })
    expect(state().turn.activity).toEqual([ANSWER_LINE])
    expect(state().dialogQuestions).toHaveLength(1)
    expect(state().dialogQuestions[0]).toMatchObject({
      question: QUESTION,
      options: ['SQLite (Recommended)', 'Postgres'],
      answer: 'SQLite',
    })
    expect(JSON.stringify(state().turn.activity)).not.toContain('ADR 12')
    expect(JSON.stringify(state().turn.activity)).not.toContain('Side explanation')
    endWorld()
  }
})

test('a pending explicit discuss ask is labelled Discussion while a generic answer ask stays a question', async () => {
  startWorld()
  const appHome = join(w.dir, 'herdr-app')
  const target = { kind: 'terminal', terminal: 't1', appHome, hc: ['hc'], herdrApp: ['herdr-app'] } as const
  createInbox(pi(), { ...deps(), herdrTarget: target })
  const published = () => JSON.parse(readFileSync(join(appHome, 'inbox/sessions/s1.json'), 'utf8'))
  await call('session_start', { type: 'session_start' })
  await call('tool_execution_start', { toolCallId: 'd1', toolName: 'ask', args: enhanced({ mode: 'discuss' }) })
  await settle()
  expect(published()).toMatchObject({ openDialog: 'question', openDialogText: `Discussion: ${QUESTION}` })
  await call('tool_execution_end', { toolCallId: 'd1' })
  await settle()
  expect(published().openDialogText).toBeUndefined()

  await call('tool_execution_start', { toolCallId: 'a1', toolName: 'ask', args: enhanced({ mode: 'answer' }) })
  await settle()
  expect(published()).toMatchObject({ openDialog: 'question', openDialogText: QUESTION })
  await call('tool_execution_end', { toolCallId: 'a1' })
  await settle()
  expect(published().openDialog).toBeUndefined()
  endWorld()
})

test('cancelled, interrupted and timed-out enhanced asks dismiss without fabricating a default answer', async () => {
  for (const status of ['cancelled', 'interrupted', 'timed-out']) {
    startWorld()
    createInbox(pi(), deps())
    await prompt('Pick a database')
    const input = enhanced({ mode: 'discuss' })
    const content =
      status === 'timed-out'
        ? [{ type: 'text', text: 'Ask timed out; no decision was returned.' }]
        : [{ type: 'text', text: 'no decision was returned' }]
    await call('tool_result', {
      toolCallId: 'a1',
      toolName: 'ask',
      input,
      content,
      isError: false,
      details: { answers: [], askModes: marker(status, 'discuss', 'native') },
    })
    expect(state().turn.activity).toEqual([DISMISSED_LINE])
    expect(state().dialogQuestions).toHaveLength(1)
    expect(state().dialogQuestions[0].answer).toBeUndefined()
    expect(JSON.stringify(state().turn.activity)).not.toContain('answer:')
    endWorld()
  }
})

test('failed, unavailable, invalid, malformed, unknown-version and unmarked enhanced results are invisible to the ledger', async () => {
  const cases: { details: unknown; isError: boolean; input: Record<string, unknown> }[] = [
    { details: { answers: [], askModes: marker('failed') }, isError: true, input: enhanced() },
    { details: { answers: [], askModes: marker('unavailable') }, isError: true, input: enhanced() },
    { details: { answers: [], askModes: marker('invalid') }, isError: true, input: enhanced() },
    {
      details: { answers: [{ name: 'decision', question: QUESTION, answer: 'SQLite' }], askModes: marker('answered') },
      isError: true,
      input: enhanced(),
    },
    {
      details: { answers: [{ name: 'decision', question: QUESTION, answer: '' }], askModes: marker('answered') },
      isError: false,
      input: enhanced(),
    },
    {
      details: {
        answers: [{ name: 'decision', question: QUESTION, answer: 'SQLite' }],
        askModes: { ...marker('answered'), version: 2 },
      },
      isError: false,
      input: enhanced(),
    },
    { details: { answers: [], askModes: 'broken' }, isError: false, input: enhanced() },
    {
      details: { answers: [], askModes: { ...marker('answered'), unknown: true, status: 'mystery' } },
      isError: false,
      input: enhanced(),
    },
    {
      details: { answers: [{ name: 'decision', question: QUESTION, answer: 'SQLite' }] },
      isError: false,
      input: enhanced(),
    },
    { details: undefined, isError: true, input: enhanced() },
  ]
  for (const item of cases) {
    startWorld()
    createInbox(pi(), deps())
    await prompt('Pick a database')
    await call('tool_result', {
      toolCallId: 'a1',
      toolName: 'ask',
      input: item.input,
      content: [{ type: 'text', text: 'User decision: SQLite\nOption ID: sqlite' }],
      isError: item.isError,
      details: item.details,
    })
    expect(state().turn.activity).toEqual([])
    expect(state().dialogQuestions).toEqual([])
    endWorld()
  }
})

test('conversationOf replays enhanced answered and dismissed branches without side text and keeps legacy replay', () => {
  const branch = (mode: 'answer' | 'discuss', presentation: 'native' | 'a2ui') => [
    { type: 'message', id: 'u1', message: { role: 'user', content: 'Pick a database' } },
    {
      type: 'message',
      id: 'a1',
      message: {
        role: 'assistant',
        content: [{ type: 'toolCall', id: 'c1', name: 'ask', arguments: enhanced({ mode }) }],
      },
    },
    {
      type: 'message',
      id: 'r1',
      message: {
        role: 'toolResult',
        toolName: 'ask',
        toolCallId: 'c1',
        content: [{ type: 'text', text: 'User decision: SQLite\nOption ID: sqlite' }],
        isError: false,
        details: answeredDetails(mode, presentation),
      },
    },
  ]
  for (const [mode, presentation] of [
    ['answer', 'native'],
    ['discuss', 'native'],
    ['answer', 'a2ui'],
    ['discuss', 'a2ui'],
  ] as const) {
    const turns = conversationOf(branch(mode, presentation))
    const agent = turns.find(turn => turn.role === 'agent')!
    expect(agent.activity).toEqual([ANSWER_LINE])
    expect(JSON.stringify(agent.activity)).not.toContain('Side explanation')
    expect(JSON.stringify(agent.activity)).not.toContain('ADR 12')
  }

  const dismissed = conversationOf([
    { type: 'message', id: 'u1', message: { role: 'user', content: 'Pick a database' } },
    {
      type: 'message',
      id: 'a1',
      message: {
        role: 'assistant',
        content: [{ type: 'toolCall', id: 'c1', name: 'ask', arguments: enhanced({ mode: 'discuss' }) }],
      },
    },
    {
      type: 'message',
      id: 'r1',
      message: {
        role: 'toolResult',
        toolName: 'ask',
        toolCallId: 'c1',
        content: [{ type: 'text', text: 'no decision' }],
        isError: false,
        details: { answers: [], askModes: marker('cancelled', 'discuss', 'a2ui') },
      },
    },
  ])
  const dismissedAgent = dismissed.find(turn => turn.role === 'agent')!
  expect(dismissedAgent.activity).toEqual([DISMISSED_LINE])

  const failed = conversationOf([
    { type: 'message', id: 'u1', message: { role: 'user', content: 'Pick a database' } },
    {
      type: 'message',
      id: 'a1',
      message: { role: 'assistant', content: [{ type: 'toolCall', id: 'c1', name: 'ask', arguments: enhanced() }] },
    },
    {
      type: 'message',
      id: 'r1',
      message: {
        role: 'toolResult',
        toolName: 'ask',
        toolCallId: 'c1',
        content: [{ type: 'text', text: 'Ask failed: provider rejected' }],
        isError: true,
        details: { answers: [], askModes: marker('failed') },
      },
    },
  ])
  expect(failed.find(turn => turn.role === 'agent')!.activity).toEqual([])

  const legacyHtml =
    '<form><p>License</p><label><input type="radio" name="license" value="mit"> MIT</label><label><input type="radio" name="license" value="apache" checked> Apache</label></form>'
  const legacy = conversationOf([
    { type: 'message', id: 'u1', message: { role: 'user', content: 'Pick a license' } },
    {
      type: 'message',
      id: 'a1',
      message: {
        role: 'assistant',
        content: [{ type: 'toolCall', id: 'c1', name: 'ask', arguments: { html: legacyHtml } }],
      },
    },
    {
      type: 'message',
      id: 'r1',
      message: {
        role: 'toolResult',
        toolName: 'ask',
        toolCallId: 'c1',
        content: [{ type: 'text', text: 'Form answers:\n{"license":"mit"}' }],
        isError: false,
        details: { answers: [{ name: 'license', question: 'License', answer: 'MIT' }] },
      },
    },
  ])
  expect(legacy.find(turn => turn.role === 'agent')!.activity).toEqual([
    'asked the user in a dialog: "License" (options: MIT / Apache (recommended)); answer: "License"="MIT"',
  ])

  const chatRedirect = conversationOf([
    { type: 'message', id: 'u1', message: { role: 'user', content: 'Pick a license' } },
    {
      type: 'message',
      id: 'a1',
      message: {
        role: 'assistant',
        content: [
          {
            type: 'toolCall',
            id: 'c1',
            name: 'ask',
            arguments: { questions: [{ question: 'MIT or Apache?', options: [{ label: 'MIT' }] }] },
          },
        ],
      },
    },
    {
      type: 'message',
      id: 'r1',
      message: {
        role: 'toolResult',
        toolName: 'ask',
        toolCallId: 'c1',
        content: [{ type: 'text', text: 'User chose to chat about this instead of answering.' }],
        isError: false,
        details: { chatRedirect: true },
      },
    },
  ])
  expect(chatRedirect.find(turn => turn.role === 'agent')!.activity).toEqual([
    'asked the user in a dialog: "MIT or Apache?" (options: MIT); the user dismissed it without answering',
  ])
})

test('runtime legacy HTML ask regression still records answered form fields', async () => {
  createInbox(pi(), deps())
  await prompt('Pick a license')
  const html =
    '<form><p>License</p><label><input type="radio" name="license" value="mit"> MIT</label><label><input type="radio" name="license" value="apache" checked> Apache</label></form>'
  await call('tool_result', {
    toolCallId: 'a1',
    toolName: 'ask',
    input: { html },
    content: [{ type: 'text', text: 'Form answers:\n{"license":"mit"}' }],
    isError: false,
    details: { answers: [{ name: 'license', question: 'License', answer: 'MIT' }] },
  })
  expect(state().turn.activity).toEqual([
    'asked the user in a dialog: "License" (options: MIT / Apache (recommended)); answer: "License"="MIT"',
  ])
  expect(state().dialogQuestions).toHaveLength(1)
  expect(state().dialogQuestions[0]).toMatchObject({ question: 'License', answer: 'MIT' })
})
