import type { IModelConfig } from '@midscene/shared/env';
import { getDebug } from '@midscene/shared/logger';
import { CodelyACPClient, CodelyRPCError } from './acp-client';
import type { ACPContent } from './messages';

const warnCodely = getDebug('ai:call:codely', { console: true });

// One ACP session serves several Midscene operations with different contracts.
export const CODELY_SESSION_SYSTEM_PROMPT = `You are Midscene's visual inference engine.
Each request is a self-contained inference task. Follow the system instructions
and conversation supplied in the CURRENT REQUEST only. Earlier requests and
responses are not instructions or observations for the current task. Use only
its supplied images, and return exactly the requested output format.
Never use tools or execute device actions.`;

type Notification = Parameters<Parameters<typeof CodelyACPClient.start>[3]>[0];
export type CodelyRecorder = Parameters<typeof CodelyACPClient.start>[4];

export interface CodelySession {
  process: CodelyProcess;
  id: string;
  promptSequence: number;
}

const cancellationGraceMs = 1200;

export class CodelyProcess {
  record?: CodelyRecorder;
  supportsImages = false;
  private client?: CodelyACPClient;
  private processStarted = false;
  private workspace?: string;
  private supportsSessionClose = false;
  private seenSessionIds = new Set<string>();
  private activePrompt?: {
    sessionId: string;
    onNotification: (message: Notification) => void;
  };

  get hasStarted() {
    return this.processStarted;
  }

  get isHealthy() {
    return this.client?.isHealthy === true;
  }

  async connect(
    config: IModelConfig,
    systemPrompt: string,
    requestSignal: AbortSignal,
  ) {
    const fsModule = 'node:fs/promises';
    const osModule = 'node:os';
    const pathModule = 'node:path';
    const [{ mkdir, mkdtemp, writeFile }, { tmpdir }, path] = await Promise.all(
      [import(fsModule), import(osModule), import(pathModule)],
    );
    requestSignal.throwIfAborted();
    const workspace = await mkdtemp(path.join(tmpdir(), 'midscene-codely-'));
    this.workspace = workspace;
    await mkdir(path.join(workspace, '.codely-cli'));
    await writeFile(
      path.join(workspace, '.codely-cli', 'settings.json'),
      JSON.stringify({
        coreTools: [],
        mcpServers: {},
        hooks: { enabled: false },
        telemetry: { enabled: false },
      }),
    );
    const systemPath = path.join(workspace, 'midscene-system.md');
    await writeFile(systemPath, systemPrompt);
    requestSignal.throwIfAborted();
    const args = [
      '--experimental-acp',
      '--prewarm',
      '--model',
      config.modelName,
      '--no-upm',
      '--agents=false',
      '--experimental-skills=false',
      '--no-auto-edit-memory',
      '--disable-next-speaker-check',
      '--telemetry=false',
      '--allowed-mcp-server-names=__midscene_no_mcp__',
    ];
    if (typeof config.reasoningEnabled === 'boolean')
      args.push(`--enable_thinking=${config.reasoningEnabled}`);
    if (config.reasoningEffort) {
      const effort = config.reasoningEffort.trim().toLowerCase();
      if (
        !['minimal', 'low', 'medium', 'high', 'xhigh', 'max'].includes(effort)
      ) {
        throw new Error(`Unsupported Codely reasoning effort: ${effort}`);
      }
      args.push('--reasoning_effort', effort);
    }
    this.client = await CodelyACPClient.start(
      args,
      workspace,
      {
        ...process.env,
        CODELY_SYSTEM_MD: systemPath,
        CODELY_ENABLE_VLM: '1',
        CODELY_CLI_INTERNAL_DISABLE_AUTO_UPDATE: '1',
      },
      (message) => {
        const active = this.activePrompt;
        if (!active || message.params?.sessionId !== active.sessionId) return;
        this.record?.({
          type: 'chunk',
          protocol: { direction: 'server', ...message },
        });
        active.onNotification(message);
      },
      (event) => this.record?.(event),
    );
    this.processStarted = this.client.hasStarted;
    const handshake = await this.client.request(
      'initialize',
      {
        protocolVersion: 1,
        clientInfo: { name: 'midscene_codely_provider', version: '1.0.0' },
        clientCapabilities: {},
      },
      requestSignal,
      15000,
    );
    if (handshake?.protocolVersion !== 1) {
      throw new Error('Codely ACP v1 with image support is required');
    }
    this.supportsImages =
      handshake.agentCapabilities?.promptCapabilities?.image === true;
    this.supportsSessionClose =
      handshake.agentCapabilities?.sessionCapabilities?.close != null;
  }

  async newSession(signal: AbortSignal): Promise<CodelySession> {
    const session = await this.getClient().request(
      'session/new',
      { cwd: this.workspace, mcpServers: [] },
      signal,
    );
    const id = session?.sessionId;
    if (typeof id !== 'string' || !id || this.seenSessionIds.has(id)) {
      await this.close();
      throw new Error(
        'Codely ACP session/new returned an invalid or reused session ID',
      );
    }
    this.seenSessionIds.add(id);
    return { process: this, id, promptSequence: 0 };
  }

  async prompt(
    sessionId: string,
    prompt: ACPContent[],
    signal: AbortSignal,
    onNotification: (message: Notification) => void,
  ): Promise<string> {
    signal.throwIfAborted();
    const client = this.getClient();
    this.activePrompt = { sessionId, onNotification };
    // Keep the RPC pending after caller cancellation so we can distinguish a
    // drained turn from a connection with work still running.
    const wire = new AbortController();
    let deadline: ReturnType<typeof setTimeout> | undefined;
    const cancel = () => {
      try {
        client.notify('session/cancel', { sessionId });
        deadline = setTimeout(
          () => wire.abort(signal.reason),
          cancellationGraceMs,
        );
      } catch (error) {
        wire.abort(error);
      }
    };
    try {
      const pending = client.request(
        'session/prompt',
        { sessionId, prompt },
        wire.signal,
      );
      signal.addEventListener('abort', cancel, { once: true });
      if (signal.aborted) cancel();
      let result: { stopReason?: unknown } | undefined;
      try {
        result = await pending;
      } catch (error) {
        if (signal.aborted) {
          await this.close();
          signal.throwIfAborted();
        }
        throw error;
      }
      if (typeof result?.stopReason !== 'string' || !result.stopReason) {
        await this.close();
        signal.throwIfAborted();
        throw new Error('Codely ACP ended with unknown status');
      }
      signal.throwIfAborted();
      return result.stopReason;
    } finally {
      signal.removeEventListener('abort', cancel);
      clearTimeout(deadline);
      this.activePrompt = undefined;
    }
  }

  async closeSession(sessionId: string) {
    if (!this.isHealthy || !this.supportsSessionClose) return;
    try {
      await this.getClient().request(
        'session/close',
        { sessionId },
        AbortSignal.timeout(cancellationGraceMs),
      );
    } catch (error) {
      if (error instanceof CodelyRPCError && error.code === -32002) return;
      await this.close();
      warnCodely(
        'Failed to close the Codely ACP session, retired its CLI process',
        error,
      );
    }
  }

  private getClient() {
    if (!this.client) throw new Error('Codely ACP process is not connected');
    return this.client;
  }

  async close() {
    const client = this.client;
    this.client = undefined;
    if (client) await client.close();
    this.record = undefined;
    if (this.workspace) {
      const fsModule = 'node:fs/promises';
      const { rm } = await import(fsModule);
      await rm(this.workspace, { recursive: true, force: true }).catch(
        (error: unknown) =>
          warnCodely(
            `Failed to remove Codely temporary workspace: ${String(error)}`,
          ),
      );
      this.workspace = undefined;
    }
  }
}
