import { dialogQuestions, toolActivity } from '../../core/domain/catch-up-text'
import type { DialogOutcome } from '../../core/domain/catch-up-text'
import type { DialogQuestion } from '../../types'
import { formQuestions } from './ask-form'
import { permissionText } from '../../core/domain/permission-text'

/** The activity line for an omp tool call, through the names the shared `toolActivity` knows. */
export function activityOf(tool: string, input: Record<string, unknown>): string | null {
  switch (tool) {
    case 'bash':
      return toolActivity('Bash', { command: input.command, run_in_background: input.async === true })
    case 'edit':
    case 'write':
      return toolActivity('Edit', { file_path: input.path ?? input.file_path })
  }

  return null
}

/** What an omp tool call asks permission for, as the permission row's title "Allow …?" takes it, through the shared `permissionText`. */
export function permissionOf(tool: string, input: Record<string, unknown>): string {
  const file = typeof (input.path ?? input.file_path) === 'string' ? (input.path ?? input.file_path) : undefined
  switch (tool) {
    case 'bash':
      return (typeof input.description === 'string' && input.description) ||
        (typeof input.command === 'string' && input.command)
        ? permissionText('Bash', { description: input.description, command: input.command })
        : permissionText(tool, {})
    case 'edit':
    case 'write':
      return file ? permissionText('Edit', { file_path: file }) : permissionText(tool, {})
    case 'read':
      return file ? permissionText('Read', { file_path: file }) : permissionText(tool, {})
    case 'grep':
    case 'glob':
      return typeof input.pattern === 'string' && input.pattern
        ? permissionText('Grep', { pattern: input.pattern, ...(file ? { path: file } : {}) })
        : permissionText(tool, {})
  }

  return permissionText(tool, input)
}

/**
 * An enhanced ask input from the ask-modes extension: one question in `answer` or `discuss` mode, with no legacy
 * `html` or `questions` key. Older omp builds and stock asks stay on the legacy shapes.
 */
export function isEnhancedAsk(input: Record<string, unknown>): boolean {
  if (input.mode !== 'answer' && input.mode !== 'discuss') return false
  if (typeof input.question !== 'string' || input.question.trim() === '') return false

  return !Object.hasOwn(input, 'html') && !Object.hasOwn(input, 'questions')
}

/**
 * The questions of an `ask` call. omp 18.18.2 and older take `questions[]`, which saved sessions still hold. omp
 * 18.18.3 and later take one HTML form as `html`. An enhanced ask carries one question and its bounded options;
 * its references and private side dialogue are display-only and stay out of the ledger.
 */
export function askQuestions(input: Record<string, unknown>): DialogQuestion[] {
  if (Array.isArray(input.questions)) return dialogQuestions(input.questions)
  if (typeof input.html === 'string') return dialogQuestions(formQuestions(input.html))
  if (!isEnhancedAsk(input)) return []

  const options = Array.isArray(input.options) ? input.options : undefined
  const recommended =
    typeof input.recommended === 'string' && options
      ? options.findIndex(
          option =>
            typeof option === 'object' && option !== null && (option as { id?: unknown }).id === input.recommended,
        )
      : -1

  return dialogQuestions([
    {
      question: input.question,
      ...(options ? { options } : {}),
      ...(recommended >= 0 ? { recommended } : {}),
    },
  ])
}

/**
 * The answers of a submitted form, from omp 18.18.3's `details.answers`, in the `"question"="answer"` form Claude's
 * dialog tool gives. Null when the details hold no answered field.
 */
function formAnswerText(answers: unknown): string | null {
  const answered = (Array.isArray(answers) ? answers : []).flatMap((a: { question?: unknown; answer?: unknown }) =>
    typeof a?.question === 'string' && typeof a.answer === 'string' && a.answer.trim() !== ''
      ? [`"${a.question}"="${a.answer.trim()}"`]
      : [],
  )

  return answered.length > 0 ? answered.join(', ') : null
}

const ASK_MODES_STATUS: Record<string, true> = {
  answered: true,
  cancelled: true,
  interrupted: true,
  'timed-out': true,
  unavailable: true,
  invalid: true,
  failed: true,
}

/**
 * The outcome of an ask-modes marked result. `details.askModes` is a reserved marker: malformed markers, unknown
 * versions or statuses, and failed/unavailable/invalid outcomes are invisible to the ledger, and an answered
 * marker's answer comes only from its structured `details.answers`, never from diagnostic text.
 */
function markedAskOutcome(details: { answers?: unknown }, isError: boolean, marker: unknown): DialogOutcome | null {
  if (typeof marker !== 'object' || marker === null || Array.isArray(marker)) return null
  const m = marker as Record<string, unknown>
  if (m.version !== 1) return null
  if (m.mode !== 'answer' && m.mode !== 'discuss') return null
  if (m.presentation !== 'native' && m.presentation !== 'a2ui') return null
  if (typeof m.status !== 'string' || !Object.hasOwn(ASK_MODES_STATUS, m.status)) return null
  if (m.status === 'answered') {
    if (isError) return null
    const answer = formAnswerText(details.answers)
    return answer === null ? null : { kind: 'answered', answer }
  }
  if (m.status === 'cancelled' || m.status === 'interrupted' || m.status === 'timed-out') {
    return { kind: 'dismissed' }
  }

  return null
}

/**
 * How an `ask` dialog ended, from its tool result. A cancel is an error result, or one with no text. Null when omp
 * showed no form: from omp 18.18.3, a form with no named control comes back at once with no answers.
 */
export function askOutcome(event: {
  content: { type: string; text?: string }[]
  isError: boolean
  details?: unknown
  input?: Record<string, unknown>
}): DialogOutcome | null {
  const details = (event.details ?? {}) as {
    timedOut?: unknown
    answers?: unknown
    chatRedirect?: unknown
    askModes?: unknown
  }
  if (Object.hasOwn(details, 'askModes')) return markedAskOutcome(details, event.isError, details.askModes)
  // An unmarked enhanced result (e.g. validation failing before the extension runs) is not a legacy ask form.
  if (event.input && isEnhancedAsk(event.input)) return null
  const text = event.content.flatMap(b => (b.type === 'text' && b.text ? [b.text] : [])).join('\n')
  // Only omp 18.18.2 and older set `chatRedirect`, on the result of "Chat about this".
  if (event.isError || text === '' || details.chatRedirect === true) return { kind: 'dismissed' }
  if (Array.isArray(details.answers) && details.answers.length === 0) return null
  const answer = formAnswerText(details.answers) ?? text

  return { kind: details.timedOut === true ? 'timed-out' : 'answered', answer }
}

/**
 * Whether a message is the result of an ask dialog the person dismissed. `messages` holds the call that the result
 * answers, whose arguments tell an enhanced ask from a native form.
 */
export function isDismissedAsk(message: unknown, messages: readonly unknown[] = []): boolean {
  const m = message as {
    role?: unknown
    toolName?: unknown
    toolCallId?: unknown
    content?: unknown
    isError?: unknown
    details?: unknown
  }
  if (m?.role !== 'toolResult' || m.toolName !== 'ask' || !Array.isArray(m.content)) return false
  const call = messages
    .flatMap(other => {
      const content = (other as { role?: unknown; content?: unknown } | null)?.content
      return Array.isArray(content) ? (content as { type?: unknown; id?: unknown; arguments?: unknown }[]) : []
    })
    .find(block => block.type === 'toolCall' && block.id === m.toolCallId)
  const input = call?.arguments as Record<string, unknown> | undefined

  return (
    askOutcome({ content: m.content, isError: m.isError === true, details: m.details, input })?.kind === 'dismissed'
  )
}
