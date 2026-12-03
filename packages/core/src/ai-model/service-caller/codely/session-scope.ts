import type { IModelConfig } from '@midscene/shared/env';
import { getDebug } from '@midscene/shared/logger';
import { createExecutionContext } from '#yaml-execution-context';
import {
  CODELY_SESSION_SYSTEM_PROMPT,
  CodelyProcess,
  type CodelyRecorder,
  type CodelySession,
} from './session';

const debug = getDebug('ai:call:codely');

type LaunchConfig = Pick<
  IModelConfig,
  'modelName' | 'reasoningEnabled' | 'reasoningEffort'
>;

export function codelyLaunchKey(config: LaunchConfig) {
  return JSON.stringify([
    config.modelName,
    typeof config.reasoningEnabled === 'boolean'
      ? config.reasoningEnabled
      : null,
    config.reasoningEffort?.trim().toLowerCase() || null,
  ]);
}

interface ProcessSlot {
  process?: CodelyProcess;
  tail: Promise<unknown>;
  started: boolean;
}

class CodelyProcessPool {
  private slots = new Map<string, ProcessSlot>();
  private closed = false;
  private starts = 0;
  private restarts = 0;
  private sessions = 0;

  serialize<T>(key: string, callback: (slot: ProcessSlot) => Promise<T>) {
    if (this.closed)
      return Promise.reject(new Error('Codely process pool is closed'));
    let slot = this.slots.get(key);
    if (!slot) {
      slot = { tail: Promise.resolve(), started: false };
      this.slots.set(key, slot);
    }
    const current = slot;
    const result = current.tail.then(() => callback(current));
    current.tail = result.catch(() => {});
    return result;
  }

  async connect(
    slot: ProcessSlot,
    config: IModelConfig,
    systemPrompt: string,
    signal: AbortSignal,
    record: CodelyRecorder,
  ) {
    if (slot.process?.isHealthy) return slot.process;
    await slot.process?.close();
    signal.throwIfAborted();
    const process = new CodelyProcess();
    slot.process = process;
    process.record = record;
    try {
      await process.connect(config, systemPrompt, signal);
      return process;
    } catch (error) {
      await process.close();
      throw error;
    } finally {
      if (process.hasStarted) {
        this.starts++;
        if (slot.started) this.restarts++;
        slot.started = true;
      }
    }
  }

  async newSession(process: CodelyProcess, signal: AbortSignal) {
    const session = await process.newSession(signal);
    this.sessions++;
    return session;
  }

  async close() {
    this.closed = true;
    await Promise.all(
      [...this.slots.values()].map(async (slot) => {
        await slot.tail;
        await slot.process?.close();
      }),
    );
    this.slots.clear();
    if (this.starts)
      debug('Codely lifecycle', {
        processStarts: this.starts,
        processRestarts: this.restarts,
        sessionsCreated: this.sessions,
      });
  }
}

/** Holds one conversation per CLI configuration, borrowing the run's processes. */
export class CodelySessionScope {
  private sessions = new Map<string, CodelySession>();
  private pending = new Set<Promise<unknown>>();
  private closing?: Promise<void>;

  constructor(
    private readonly pool = new CodelyProcessPool(),
    private readonly ownsPool = true,
  ) {}

  fork() {
    return new CodelySessionScope(this.pool, false);
  }

  run<T, U>(
    config: IModelConfig,
    signal: AbortSignal,
    record: CodelyRecorder,
    prepare: () => Promise<U>,
    callback: (session: CodelySession, prepared: U) => Promise<T>,
    systemPrompt = CODELY_SESSION_SYSTEM_PROMPT,
  ): Promise<T> {
    if (this.closing)
      return Promise.reject(new Error('Codely session scope is closed'));
    const key = codelyLaunchKey(config);
    const result = this.pool.serialize(key, async (slot) => {
      signal.throwIfAborted();
      const prepared = await prepare();
      const process = await this.pool.connect(
        slot,
        config,
        systemPrompt,
        signal,
        record,
      );
      process.record = record;
      try {
        const previous = this.sessions.get(key);
        const session =
          previous?.process === process
            ? previous
            : await this.pool.newSession(process, signal);
        this.sessions.set(key, session);
        return await callback(session, prepared);
      } catch (error) {
        const session = this.sessions.get(key);
        this.sessions.delete(key);
        if (!process.isHealthy) await process.close();
        else if (session?.process === process)
          await process.closeSession(session.id);
        throw error;
      } finally {
        process.record = undefined;
      }
    });
    this.pending.add(result);
    const remove = () => this.pending.delete(result);
    void result.then(remove, remove);
    return result;
  }

  close() {
    this.closing ??= this.closeSessions();
    return this.closing;
  }

  private async closeSessions() {
    try {
      await Promise.allSettled(this.pending);
      await Promise.all(
        [...this.sessions].map(([key, session]) =>
          this.pool.serialize(key, async () => {
            await session.process.closeSession(session.id);
          }),
        ),
      );
    } finally {
      this.sessions.clear();
      if (this.ownsPool) await this.pool.close();
    }
  }
}

// Keep scopes shared across the package's CJS and ESM entry points.
const stateKey = Symbol.for('@midscene/core/codely-run-scope/v1');
const host = globalThis as typeof globalThis & {
  [stateKey]?: ReturnType<typeof createExecutionContext<CodelySessionScope>>;
};
host[stateKey] ??= createExecutionContext<CodelySessionScope>();
const context = host[stateKey];

export const currentCodelySessionScope = () => context.getStore();

async function runInScope<T>(
  scope: CodelySessionScope,
  callback: () => Promise<T>,
) {
  return context.run(scope, async () => {
    try {
      return await callback();
    } finally {
      await scope.close();
    }
  });
}

export function runWithCodelyRun<T>(callback: () => Promise<T>): Promise<T> {
  return runInScope(new CodelySessionScope(), callback);
}

export function runWithCodelySessionScope<T>(
  callback: () => Promise<T>,
): Promise<T> {
  return runInScope(
    context.getStore()?.fork() ?? new CodelySessionScope(),
    callback,
  );
}
