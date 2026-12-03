import { ifInBrowser, ifInWorker } from '@midscene/shared/utils';
import type {
  ModelCallContext,
  ModelCallMessages,
  ModelCallResult,
} from '../types';
import { buildCodelyPrompt, normalizeCodelyMessages } from './messages';
import type { CodelyRecorder, CodelySession } from './session';
import { CodelySessionScope, currentCodelySessionScope } from './session-scope';

export function isCodelyACPProvider(baseURL?: string) {
  return baseURL?.trim().toLowerCase().startsWith('codely://') ?? false;
}

export function prepareCodelyCall({
  messages,
  modelRuntime,
}: Pick<ModelCallContext, 'modelRuntime'> & { messages: ModelCallMessages }) {
  if (ifInBrowser || ifInWorker)
    throw new Error('Codely ACP requires a Node.js runtime');
  if (
    modelRuntime.config.openaiBaseURL?.trim().toLowerCase() !== 'codely://acp'
  ) {
    throw new Error('Unsupported Codely endpoint; use codely://acp');
  }
  return normalizeCodelyMessages(messages);
}

export async function callCodely(
  context: ModelCallContext,
  prepared: ReturnType<typeof prepareCodelyCall>,
): Promise<ModelCallResult> {
  const scoped =
    currentCodelySessionScope() ?? context.modelRuntime.codelySessionScope;
  const scope = scoped ?? new CodelySessionScope();
  let sequence = 0;
  const record: CodelyRecorder = (event) =>
    context.recordEvent?.({
      ...event,
      provider: 'codely-acp',
      sequence: ++sequence,
    });
  try {
    return await scope.run(
      context.modelRuntime.config,
      context.requestSignal,
      record,
      async () => {
        // Prepare input in submission order before touching the connection.
        const started = Date.now();
        const prompt = await buildCodelyPrompt(
          prepared.turns,
          context.requestSignal,
        );
        if (scoped) {
          prompt.unshift({
            type: 'text',
            text: `CURRENT REQUEST\n[SYSTEM INSTRUCTIONS]\n${prepared.systemPrompt}\n[CONVERSATION]\n`,
          });
        }
        return { prompt, started };
      },
      (session, { prompt, started }) =>
        callInSession(context, prompt, session, record, started),
      scoped ? undefined : prepared.systemPrompt,
    );
  } catch (error) {
    record({
      type: 'error',
      error:
        error instanceof Error
          ? { name: error.name, message: error.message }
          : String(error),
    });
    throw error;
  } finally {
    if (!scoped) await scope.close();
  }
}

async function callInSession(
  { options, requestSignal }: ModelCallContext,
  prompt: Awaited<ReturnType<typeof buildCodelyPrompt>>,
  session: CodelySession,
  record: CodelyRecorder,
  started: number,
): Promise<ModelCallResult> {
  const { process, id: sessionId } = session;
  const requestId = `${sessionId}:${++session.promptSequence}`;
  let content = '';
  let reasoning = '';
  const isStreamed = options?.stream === true && !!options.onChunk;
  const emit = (delta: string, thought: string, isComplete = false) => {
    if (isStreamed)
      options?.onChunk?.({
        content: delta,
        reasoning_content: thought,
        accumulated: content,
        isComplete,
      });
  };
  if (prompt.some((part) => part.type === 'image') && !process.supportsImages)
    throw new Error('Codely ACP v1 with image support is required');
  const stopReason = await process.prompt(
    sessionId,
    prompt,
    requestSignal,
    (message) => {
      if (requestSignal.aborted) return;
      const update = message.params?.update;
      if (
        update?.content?.type !== 'text' ||
        typeof update.content.text !== 'string'
      )
        return;
      if (update.sessionUpdate === 'agent_message_chunk') {
        content += update.content.text;
        emit(update.content.text, '');
      } else if (update.sessionUpdate === 'agent_thought_chunk') {
        reasoning += update.content.text;
        emit('', update.content.text);
      }
    },
  );
  if (stopReason !== 'end_turn')
    throw new Error(`Codely ACP ended with ${stopReason}`);
  if (!content.trim()) throw new Error('Codely ACP returned an empty response');
  const timeCost = Date.now() - started;
  emit('', '', true);
  record({
    type: 'response',
    final: {
      content,
      reasoningContent: reasoning || undefined,
      timeCost,
      protocol: {
        transport: 'acp',
        sessionId,
        stopReason,
      },
    },
  });
  // ACP context occupancy does not provide per-request token counts.
  return {
    content,
    reasoning_content: reasoning || undefined,
    isStreamed,
    timeCost,
    requestId,
  };
}
