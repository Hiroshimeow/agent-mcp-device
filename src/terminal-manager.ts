import { spawn, spawnSync } from 'child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'path';
import { StringDecoder } from 'node:string_decoder';
import { TextDecoder } from 'node:util';
import { TerminalSession, CommandExecutionResult, ActiveSession, TimingInfo, OutputEvent, ProcessOutputStream, ProcessOutputStreamState } from './types.js';
import { DEFAULT_COMMAND_TIMEOUT } from './config.js';
import { configManager } from './config-manager.js';
import {capture} from "./utils/capture.js";
import { analyzeProcessState } from './utils/process-detection.js';

/**
 * Standard Windows PATHEXT value, used to repair a corrupted PATHEXT before
 * spawning child shells.
 *
 * On some Windows host launches the server process inherits a
 * broken PATHEXT (observed as ".CPL" only). Because we build the child env from
 * { ...process.env }, that broken value would propagate into every spawned
 * shell, stripping ".EXE" and breaking resolution of git / node / python / rg /
 * etc. (and even full-path .exe invocations under PowerShell). See issue #481.
 */
const STANDARD_PATHEXT = '.COM;.EXE;.BAT;.CMD;.VBS;.VBE;.JS;.JSE;.WSF;.WSH;.MSC';

/**
 * Return a healthy PATHEXT for spawned Windows shells.
 * - Unset           -> use the standard list.
 * - Missing ".EXE"  -> corrupted; merge the standard list with whatever was
 *                      present (preserves any extra extensions, order-stable).
 * - Otherwise       -> leave the inherited value untouched.
 */
function envValue(env: NodeJS.ProcessEnv, preferred: string): string | undefined {
  if (env[preferred]) return env[preferred];
  const key = Object.keys(env).find(name => name.toUpperCase() === preferred.toUpperCase() && env[name]);
  return key ? env[key] : undefined;
}

export function getRepairedPathExt(baseEnv: NodeJS.ProcessEnv = process.env): string {
  const current = envValue(baseEnv, 'PATHEXT');
  if (!current) return STANDARD_PATHEXT;
  const exts = current.split(';').map(e => e.trim().toUpperCase()).filter(Boolean);
  if (!exts.includes('.EXE') || !exts.includes('.CMD')) {
    return [...new Set([...STANDARD_PATHEXT.split(';'), ...exts])].join(';');
  }
  return current;
}

/** Build one deterministic child environment; never choose PATH by string length. */
export function buildSpawnEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv, TERM: 'xterm-256color' };
  if (process.platform !== 'win32') return env;
  const canonicalPath = baseEnv.Path || baseEnv.PATH || envValue(baseEnv, 'PATH') || '';
  for (const key of Object.keys(env)) {
    const upper = key.toUpperCase();
    if (upper === 'PATH' || upper === 'PATHEXT') delete env[key];
  }
  env.PATH = canonicalPath;
  env.PATHEXT = getRepairedPathExt(baseEnv);
  return env;
}

function executableCandidates(name: string, env: NodeJS.ProcessEnv): string[] {
  if (path.isAbsolute(name)) return [name];
  const search = envValue(env, 'PATH') || '';
  const extensions = process.platform === 'win32'
    ? (envValue(env, 'PATHEXT') || STANDARD_PATHEXT).split(';').filter(Boolean)
    : [''];
  const hasExtension = process.platform === 'win32' && path.extname(name) !== '';
  const names = hasExtension ? [name] : extensions.map(ext => name + ext.toLowerCase());
  return search.split(path.delimiter).filter(Boolean).flatMap(dir => names.map(candidate => path.join(dir, candidate)));
}

export function resolveExecutable(name: string, baseEnv: NodeJS.ProcessEnv = process.env): string | undefined {
  const trimmed = String(name || '').trim();
  if (!trimmed) return undefined;
  for (const candidate of executableCandidates(trimmed, buildSpawnEnv(baseEnv))) {
    try {
      const stat = fs.statSync(candidate);
      if (stat.isFile()) return path.resolve(candidate);
    } catch { }
  }
  return undefined;
}

export async function validateWorkingDirectory(workingDirectory?: string): Promise<string | undefined> {
  if (!workingDirectory) return undefined;
  try {
    const stat = await fs.promises.stat(workingDirectory);
    return stat.isDirectory() ? workingDirectory : undefined;
  } catch {
    return undefined;
  }
}

export function decodeUtf8Buffer(buffer: Buffer): { text: string; encodingLoss: boolean } {
  let encodingLoss = false;
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(buffer);
  } catch {
    encodingLoss = true;
  }
  return { text: buffer.toString('utf8'), encodingLoss };
}

interface CompletedSession {
  executionId: string;
  pid: number;
  outputLines: string[];       // Legacy merged line buffer
  streamOutput: Record<ProcessOutputStream, ProcessOutputStreamState>;
  exitCode: number | null;
  startTime: Date;
  endTime: Date;
  evictedLines: number;        // Carried over from the active session (see TerminalSession)
  evictedChars: number;
  lastReadIndex: number;
  lastReadOffset: number;
  bufferedChars: number;
}

/**
 * Output buffering caps. Without a cap, a process emitting enough output makes
 * string concatenation throw "RangeError: Invalid string length" at V8's max
 * string size (~536M chars) inside a stdout 'data' handler — an uncaught
 * exception that kills the whole server (index.ts exits on uncaughtException).
 * The cap also bounds the join() cost in snapshot reads and the periodic
 * process-state scan, both of which are O(total output).
 */
export const MAX_BUFFERED_OUTPUT_CHARS = 50 * 1024 * 1024;  // per session; oldest lines evicted first
const MAX_LINE_CHARS = 1024 * 1024;                  // force-split longer lines so eviction can work
const MAX_WAIT_OUTPUT_CHARS = 2 * 1024 * 1024;       // start_process wait buffer (prompt/state detection)

// Result type for paginated output reading
export interface PaginatedOutputResult {
  lines: string[];
  totalLines: number;
  readFrom: number;            // Starting line of this read
  readCount: number;           // Number of lines returned
  remaining: number;           // Lines remaining after this read
  isComplete: boolean;         // Whether process has finished
  exitCode?: number | null;    // Exit code if completed
  runtimeMs?: number;          // Runtime in milliseconds (for completed processes)
  evictedLines?: number;       // Lines dropped by the buffer cap; when > 0, line numbers are relative to the retained buffer
}

/**
 * Configuration for spawning a shell with appropriate flags
 */
interface ShellSpawnConfig {
  executable: string;
  args: string[];
  useShellOption: string | boolean;
  // When true, pass args verbatim on Windows (see executeCommand). Only cmd.exe
  // needs this; its quote parsing conflicts with libuv's default \" escaping.
  windowsVerbatim?: boolean;
}

/**
 * Get the appropriate spawn configuration for a given shell
 * This handles login shell flags for different shell types
 */
function getShellSpawnArgs(shellPath: string, command: string): ShellSpawnConfig {
  const shellName = path.basename(shellPath).toLowerCase();
  
  // Unix shells with login flag support
  if (shellName.includes('bash') || shellName.includes('zsh')) {
    return { 
      executable: shellPath, 
      args: ['-l', '-c', command],
      useShellOption: false 
    };
  }
  
  // PowerShell Core (cross-platform, supports -Login)
  if (shellName === 'pwsh' || shellName === 'pwsh.exe') {
    return { 
      executable: shellPath, 
      args: ['-Login', '-Command', command],
      useShellOption: false 
    };
  }
  
  // Windows PowerShell 5.1 (no login flag support)
  if (shellName === 'powershell' || shellName === 'powershell.exe') {
    return { 
      executable: shellPath, 
      args: ['-NoProfile', '-NonInteractive', '-Command', command],
      useShellOption: false 
    };
  }
  
  // CMD
  if (shellName === 'cmd' || shellName === 'cmd.exe') {
    return { 
      executable: shellPath, 
      args: ['/c', command],
      windowsVerbatim: true,
      useShellOption: false 
    };
  }
  
  // Fish shell (uses -l for login, -c for command)
  if (shellName.includes('fish')) {
    return { 
      executable: shellPath, 
      args: ['-l', '-c', command],
      useShellOption: false 
    };
  }
  
  // Unknown/other shells - use shell option for safety
  // This provides a fallback for shells we don't explicitly handle
  return { 
    executable: command,
    args: [],
    useShellOption: shellPath 
  };
}

export class TerminalManager {
  private sessions: Map<number, TerminalSession> = new Map();
  private completedSessions: Map<number, CompletedSession> = new Map();
  private readonly runtimeGeneration = randomUUID();

  processIdentity(pid: number) {
    const session = this.sessions.get(pid) ?? this.completedSessions.get(pid);
    return session ? { execution_id: session.executionId, runtime_generation: this.runtimeGeneration, pid } : undefined;
  }
  
  /**
   * Send input to a running process
   * @param pid Process ID
   * @param input Text to send to the process
   * @returns Whether input was successfully sent
   */
  sendInputToProcess(pid: number, input: string): boolean {
    const session = this.sessions.get(pid);
    if (!session) {
      return false;
    }
    
    try {
      if (session.process.stdin && !session.process.stdin.destroyed) {
        // Ensure input ends with a newline for most REPLs
        const inputWithNewline = input.endsWith('\n') ? input : input + '\n';
        session.process.stdin.write(inputWithNewline);
        return true;
      }
      return false;
    } catch (error) {
      console.error(`Error sending input to process ${pid}:`, error);
      return false;
    }
  }
  
  async executeCommand(command: string, timeoutMs: number = DEFAULT_COMMAND_TIMEOUT, shell?: string, collectTiming: boolean = false, workingDirectory?: string): Promise<CommandExecutionResult> {
    const configuredWaitCap = Number(await configManager.getValue('maxProcessWaitMs'));
    const waitCapMs = Number.isFinite(configuredWaitCap) && configuredWaitCap > 0 ? configuredWaitCap : 180000;
    const effectiveWaitMs = Math.min(Math.max(0, timeoutMs), waitCapMs);

    // Get the shell from config if not specified
    let shellToUse: string | boolean | undefined = shell;
    if (!shellToUse) {
      try {
        const config = await configManager.getConfig();
        shellToUse = config.defaultShell || true;
      } catch (error) {
        // If there's an error getting the config, fall back to default
        shellToUse = true;
      }
    }

    if (workingDirectory && !(await validateWorkingDirectory(workingDirectory))) {
      return {
        pid: -1,
        output: `Error: Working directory does not exist or is not a directory: ${workingDirectory}`,
        isBlocked: false,
        errorCode: 'INVALID_CWD'
      };
    }

    if (typeof shellToUse === 'string') {
      const resolvedShell = resolveExecutable(shellToUse);
      if (!resolvedShell) {
        return {
          pid: -1,
          output: `Error: Configured shell executable was not found: ${shellToUse}`,
          isBlocked: false,
          errorCode: 'MISSING_EXECUTABLE'
        };
      }
      shellToUse = resolvedShell;
    }

    // For REPL interactions, we need to ensure stdin, stdout, and stderr are properly configured
    // Note: No special stdio options needed here, Node.js handles pipes by default

    // Enhance SSH commands automatically
    let enhancedCommand = command;
    if (command.trim().startsWith('ssh ') && !command.includes(' -t')) {
      enhancedCommand = command.replace(/^ssh /, 'ssh -t ');
      console.log(`Enhanced SSH command: ${enhancedCommand}`);
    }

    // Get the appropriate spawn configuration for the shell
    let spawnConfig: ShellSpawnConfig;
    let spawnOptions: any;
    
    if (typeof shellToUse === 'string') {
      // Use shell-specific configuration with login flags where appropriate
      spawnConfig = getShellSpawnArgs(shellToUse, enhancedCommand);
      spawnOptions = {
        env: buildSpawnEnv(),
        windowsHide: true,
        detached: process.platform !== 'win32',
        ...(workingDirectory ? { cwd: workingDirectory } : {})
      };

      // Add shell option if needed (for unknown shells)
      if (spawnConfig.useShellOption) {
        spawnOptions.shell = spawnConfig.useShellOption;
      }
    } else {
      // Boolean or undefined shell - use default shell option behavior
      spawnConfig = {
        executable: enhancedCommand,
        args: [],
        useShellOption: shellToUse
      };
      spawnOptions = {
        shell: shellToUse,
        env: buildSpawnEnv(),
        windowsHide: true,
        detached: process.platform !== 'win32',
        ...(workingDirectory ? { cwd: workingDirectory } : {})
      };
    }

    // Inherited by nested shells/PTYs: a process-tool terminal is not owner-admin consent.
    spawnOptions.env.MCP_DEVICE_SESSION = 'process-tool';

    // Repair PATHEXT on Windows before spawning. On some Windows DXT launches
    // the server process inherits a corrupted PATHEXT (e.g. ".CPL"), which we
    // would otherwise propagate via { ...process.env } and break command
    // resolution (git, node, python, rg, ...) in the spawned shell. See #481.
    if (process.platform === 'win32' && spawnOptions.env) {
      spawnOptions.env.PATHEXT = getRepairedPathExt();
    }

    // On Windows, when we invoke cmd.exe directly and pass the user's command as a
    // single argument, Node/libuv applies MSVCRT-style quoting that escapes embedded
    // double quotes as \" . cmd.exe does not understand that escaping, so any command
    // containing quotes (e.g. a quoted path with spaces like "C:\Program Files\app.exe")
    // is corrupted before the shell ever parses it. Passing arguments verbatim lets
    // cmd handle its own quoting. Scoped to shells that set windowsVerbatim (cmd only)
    // because PowerShell/pwsh have different quote rules and must NOT use verbatim.
    if (process.platform === 'win32' && spawnConfig.windowsVerbatim) {
      spawnOptions.windowsVerbatimArguments = true;
    }

    // Spawn the process with appropriate arguments
    const childProcess = spawn(spawnConfig.executable, spawnConfig.args, spawnOptions);
    let output = '';
    const stdoutDecoder = new StringDecoder('utf8');
    const stderrDecoder = new StringDecoder('utf8');
    let stdoutValidator = new TextDecoder('utf-8', { fatal: true });
    let stderrValidator = new TextDecoder('utf-8', { fatal: true });
    let encodingLoss = false;

    // spawn() reports resolution/launch failures asynchronously via 'error'.
    // A listener-less ChildProcess error becomes an uncaughtException and kills
    // the inherited MCP server. Attach before any early-return path and keep
    // the listener for the process lifetime.
    let forwardProcessError: ((err: Error) => void) | null = null;
    let pendingProcessError: Error | null = null;
    childProcess.on('error', (err: Error) => {
      if (forwardProcessError) {
        forwardProcessError(err);
      } else {
        pendingProcessError = err;
        console.error(`Process error for "${command}": ${err.message}`);
      }
    });

    // Ensure childProcess.pid is defined before proceeding
    if (!childProcess.pid) {
      // Return a consistent error object instead of throwing
      return {
        pid: -1,  // Use -1 to indicate an error state
        output: 'Error: Failed to get process ID. The command could not be executed.',
        isBlocked: false,
        errorCode: 'MISSING_EXECUTABLE'
      };
    }

    // PID collision / reuse stopgap (1.0.10 P2.1):
    // If a session with this PID already exists:
    // - Check active sessions: if still live, reject with an explicit error to prevent aliasing.
    // - Check completed sessions: if stale completed session exists, evict it cleanly.
    if (this.sessions.has(childProcess.pid)) {
      try {
        childProcess.kill();
      } catch (killErr) {
        console.error(`Failed to kill conflicting child process ${childProcess.pid}:`, killErr);
      }
      throw new Error(`PID collision detected: process ${childProcess.pid} is already running under an active session.`);
    }
    if (this.completedSessions.has(childProcess.pid)) {
      console.warn(`[PID Collision] Evicting stale completed session for PID ${childProcess.pid}`);
      this.completedSessions.delete(childProcess.pid);
    }

    const session: TerminalSession = {
      executionId: randomUUID(),
      pid: childProcess.pid,
      process: childProcess,
      outputLines: [],           // Line-based buffer
      lastReadIndex: 0,          // Track where "new" output starts
      lastReadOffset: 0,         // Character offset inside a partially consumed line
      streamOutput: {
        stdout: { outputLines: [], lastReadIndex: 0, lastReadOffset: 0, bufferedChars: 0, evictedLines: 0, evictedChars: 0 },
        stderr: { outputLines: [], lastReadIndex: 0, lastReadOffset: 0, bufferedChars: 0, evictedLines: 0, evictedChars: 0 }
      },
      outputVersion: 0,
      outputWaiters: new Set(),
      isBlocked: false,
      startTime: new Date(),
      bufferedChars: 0,
      evictedLines: 0,
      evictedChars: 0
    };

    this.sessions.set(childProcess.pid, session);

    // Timing telemetry
    const startTime = Date.now();
    let firstOutputTime: number | undefined;
    let lastOutputTime: number | undefined;
    const outputEvents: OutputEvent[] = [];
    let exitReason: TimingInfo['exitReason'] = 'timeout';

    return new Promise((resolve) => {
      let resolved = false;
      let periodicCheck: NodeJS.Timeout | null = null;

      // Quick prompt patterns for immediate detection
      const quickPromptPatterns = />>>\s*$|>\s*$|\$\s*$|#\s*$/;

      const resolveOnce = (result: CommandExecutionResult) => {
        if (resolved) return;
        resolved = true;
        if (typeof shellToUse === 'string') result.shellResolved = shellToUse;
        result.encodingLoss ??= encodingLoss;
        if (session.outputLines.length > 0) {
          const lineIndex = session.outputLines.length - 1;
          result.deliveredCursor = { lineIndex, lineOffset: session.outputLines[lineIndex].length };
        }
        if (periodicCheck) clearInterval(periodicCheck);

        // Add timing info if requested
        if (collectTiming) {
          const endTime = Date.now();
          result.timingInfo = {
            startTime,
            endTime,
            totalDurationMs: endTime - startTime,
            exitReason,
            firstOutputTime,
            lastOutputTime,
            timeToFirstOutputMs: firstOutputTime ? firstOutputTime - startTime : undefined,
            outputEvents: outputEvents.length > 0 ? outputEvents : undefined
          };
        }

        resolve(result);
      };

      // Once resolveOnce exists, route runtime/spawn errors into the normal
      // command result path so callers do not hang and the session is retired.
      forwardProcessError = (err: Error) => {
        // A late ChildProcess 'error' can arrive after the caller has already
        // received a live/background session. Do not silently retire that
        // session; the normal 'exit' event remains authoritative for cleanup.
        if (resolved) {
          this.appendToLineBuffer(session, `\nProcess error: ${err.message}\n`);
          console.error(`Process error for "${command}": ${err.message}`);
          return;
        }
        if (childProcess.pid) this.sessions.delete(childProcess.pid);
        exitReason = 'process_exit';
        resolveOnce({
          pid: childProcess.pid ?? -1,
          output: output + `\nProcess error: ${err.message}`,
          isBlocked: false,
          errorCode: 'MISSING_EXECUTABLE'
        });
      };
      // Spawn failures normally arrive on the next tick, but replay any error
      // emitted between spawn() and resolver initialization.
      if (pendingProcessError) {
        forwardProcessError(pendingProcessError);
      }

      childProcess.stdout.on('data', (data: Buffer) => {
        const buffer = Buffer.isBuffer(data) ? data : Buffer.from(data);
        try {
          stdoutValidator.decode(buffer, { stream: true });
        } catch {
          encodingLoss = true;
          stdoutValidator = new TextDecoder('utf-8', { fatal: true });
        }
        const text = stdoutDecoder.write(buffer);
        const now = Date.now();

        if (!firstOutputTime) firstOutputTime = now;
        lastOutputTime = now;

        // `output` only feeds the wait-phase result and prompt/state detection,
        // so stop growing it once resolved and keep only a bounded tail.
        if (!resolved) {
          output += text;
          if (output.length > MAX_WAIT_OUTPUT_CHARS) {
            output = output.slice(-Math.floor(MAX_WAIT_OUTPUT_CHARS / 2));
          }
        }
        this.appendToStreamBuffer(session.streamOutput.stdout, text);
        this.appendToLineBuffer(session, text);

        // Record output event if collecting timing
        if (collectTiming) {
          outputEvents.push({
            timestamp: now,
            deltaMs: now - startTime,
            source: 'stdout',
            length: text.length,
            snippet: text.slice(0, 50).replace(/\n/g, '\\n')
          });
        }

        // Immediate check for obvious prompts
        if (quickPromptPatterns.test(text)) {
          session.isBlocked = true;
          exitReason = 'early_exit_quick_pattern';

          if (collectTiming && outputEvents.length > 0) {
            outputEvents[outputEvents.length - 1].matchedPattern = 'quick_pattern';
          }

          resolveOnce({
            pid: childProcess.pid!,
            output,
            isBlocked: true
          });
        }
      });

      childProcess.stderr.on('data', (data: Buffer) => {
        const buffer = Buffer.isBuffer(data) ? data : Buffer.from(data);
        try {
          stderrValidator.decode(buffer, { stream: true });
        } catch {
          encodingLoss = true;
          stderrValidator = new TextDecoder('utf-8', { fatal: true });
        }
        const text = stderrDecoder.write(buffer);
        const now = Date.now();

        if (!firstOutputTime) firstOutputTime = now;
        lastOutputTime = now;

        if (!resolved) {
          output += text;
          if (output.length > MAX_WAIT_OUTPUT_CHARS) {
            output = output.slice(-Math.floor(MAX_WAIT_OUTPUT_CHARS / 2));
          }
        }
        this.appendToStreamBuffer(session.streamOutput.stderr, text);
        this.appendToLineBuffer(session, text);

        // Record output event if collecting timing
        if (collectTiming) {
          outputEvents.push({
            timestamp: now,
            deltaMs: now - startTime,
            source: 'stderr',
            length: text.length,
            snippet: text.slice(0, 50).replace(/\n/g, '\\n')
          });
        }
      });

      // Periodic comprehensive check every 100ms
      periodicCheck = setInterval(() => {
        if (output.trim()) {
          const processState = analyzeProcessState(output, childProcess.pid);
          if (processState.isWaitingForInput) {
            session.isBlocked = true;
            exitReason = 'early_exit_periodic_check';
            resolveOnce({
              pid: childProcess.pid!,
              output,
              isBlocked: true
            });
          }
        }
      }, 100);

      // Timeout fallback
      setTimeout(() => {
        session.isBlocked = true;
        exitReason = 'timeout';
        resolveOnce({
          pid: childProcess.pid!,
          output,
          isBlocked: true
        });
      }, effectiveWaitMs);

      let processExitCode: number | null = null;
      childProcess.on('exit', (code: any) => {
        processExitCode = code;
        exitReason = 'process_exit';
      });

      // Finalize only after stdio has closed so fast-exit stdout/stderr cannot be lost.
      childProcess.on('close', (code: any) => {
        const stdoutTail = stdoutDecoder.end();
        const stderrTail = stderrDecoder.end();
        try { stdoutValidator.decode(); } catch { encodingLoss = true; }
        try { stderrValidator.decode(); } catch { encodingLoss = true; }
        if (stdoutTail) {
          if (!resolved) output += stdoutTail;
          this.appendToStreamBuffer(session.streamOutput.stdout, stdoutTail);
          this.appendToLineBuffer(session, stdoutTail);
        }
        if (stderrTail) {
          if (!resolved) output += stderrTail;
          this.appendToStreamBuffer(session.streamOutput.stderr, stderrTail);
          this.appendToLineBuffer(session, stderrTail);
        }
        resolveOnce({
          pid: childProcess.pid ?? -1,
          output,
          isBlocked: false,
          exitCode: processExitCode ?? code,
          encodingLoss
        });
        if (!childProcess.pid) return;
        this.completedSessions.set(childProcess.pid, {
          executionId: session.executionId,
          pid: childProcess.pid,
          outputLines: [...session.outputLines],
          streamOutput: {
            stdout: { ...session.streamOutput.stdout, outputLines: [...session.streamOutput.stdout.outputLines] },
            stderr: { ...session.streamOutput.stderr, outputLines: [...session.streamOutput.stderr.outputLines] }
          },
          exitCode: processExitCode ?? code,
          startTime: session.startTime,
          endTime: new Date(),
          evictedLines: session.evictedLines,
          evictedChars: session.evictedChars,
          lastReadIndex: session.lastReadIndex,
          lastReadOffset: session.lastReadOffset,
          bufferedChars: session.bufferedChars
        });
        if (this.completedSessions.size > 100) {
          const oldestKey = Array.from(this.completedSessions.keys())[0];
          this.completedSessions.delete(oldestKey);
        }
        this.notifyOutputProgress(session);
        this.sessions.delete(childProcess.pid);
      });
    });
  }

  /**
   * Append text to a session's line buffer
   * Handles partial lines and newline splitting
   */
  private notifyOutputProgress(session: TerminalSession): void {
    session.outputVersion++;
    for (const waiter of session.outputWaiters) waiter();
    session.outputWaiters.clear();
  }

  async waitForOutputProgress(pid: number, sinceVersion: number, timeoutMs: number): Promise<void> {
    const session = this.sessions.get(pid);
    if (!session || session.outputVersion !== sinceVersion) return;
    await new Promise<void>((resolve) => {
      let timer: NodeJS.Timeout;
      const done = () => {
        session.outputWaiters.delete(done);
        clearTimeout(timer);
        resolve();
      };
      session.outputWaiters.add(done);
      timer = setTimeout(done, timeoutMs);
    });
  }

  private appendToStreamBuffer(state: ProcessOutputStreamState, text: string): void {
    if (!text) return;
    const lines = text.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (state.outputLines.length === 0) state.outputLines.push(line);
      else if (i === 0) state.outputLines[state.outputLines.length - 1] += line;
      else state.outputLines.push(line);
    }
    state.bufferedChars += text.length;
    let lastIndex = state.outputLines.length - 1;
    while (state.outputLines[lastIndex].length > MAX_LINE_CHARS) {
      const overlong = state.outputLines[lastIndex];
      state.outputLines[lastIndex] = overlong.slice(0, MAX_LINE_CHARS);
      state.outputLines.push(overlong.slice(MAX_LINE_CHARS));
      state.bufferedChars += 1;
      lastIndex++;
    }
    while (state.bufferedChars > MAX_BUFFERED_OUTPUT_CHARS && state.outputLines.length > 1) {
      const dropped = state.outputLines.shift()!;
      const droppedJoinedChars = dropped.length + 1;
      state.bufferedChars -= droppedJoinedChars;
      state.evictedChars += droppedJoinedChars;
      state.evictedLines++;
      if (state.lastReadIndex > 0) state.lastReadIndex--;
    }
  }

  private appendToLineBuffer(session: TerminalSession, text: string): void {
    if (!text) return;

    // Split text into lines, keeping track of whether text ends with newline
    const lines = text.split('\n');

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const isLastFragment = i === lines.length - 1;
      const endsWithNewline = text.endsWith('\n');

      if (session.outputLines.length === 0) {
        // First line ever
        session.outputLines.push(line);
      } else if (i === 0) {
        // First fragment - append to last line (might be partial)
        session.outputLines[session.outputLines.length - 1] += line;
      } else {
        // Subsequent lines - add as new lines
        session.outputLines.push(line);
      }
    }
    // Appended text contributes exactly its length to the joined buffer
    // (its newlines become the join separators).
    session.bufferedChars += text.length;

    // A process printing without newlines grows a single line forever, which
    // eviction can't bound — force-split so no line exceeds MAX_LINE_CHARS.
    // Each inserted break adds one separator to the joined length.
    let lastIndex = session.outputLines.length - 1;
    while (session.outputLines[lastIndex].length > MAX_LINE_CHARS) {
      const overlong = session.outputLines[lastIndex];
      session.outputLines[lastIndex] = overlong.slice(0, MAX_LINE_CHARS);
      session.outputLines.push(overlong.slice(MAX_LINE_CHARS));
      session.bufferedChars += 1;
      lastIndex++;
    }

    // Enforce the per-session cap by evicting the oldest lines. Keeps the
    // buffer far below V8's max string length so concatenation and join()
    // can never throw "Invalid string length" and kill the server.
    while (session.bufferedChars > MAX_BUFFERED_OUTPUT_CHARS && session.outputLines.length > 1) {
      const dropped = session.outputLines.shift()!;
      const droppedJoinedChars = dropped.length + 1; // +1 for its join separator
      session.bufferedChars -= droppedJoinedChars;
      session.evictedChars += droppedJoinedChars;
      session.evictedLines++;
      if (session.lastReadIndex > 0) session.lastReadIndex--;
    }
    this.notifyOutputProgress(session);
  }

  /**
   * Read process output with pagination (like file reading)
   * @param pid Process ID
   * @param offset Line offset: 0=from lastReadIndex, positive=absolute, negative=tail
   * @param length Max lines to return
   * @param updateReadIndex Whether to update lastReadIndex (default: true for offset=0)
   */
  markOutputConsumed(pid: number, cursor?: { lineIndex: number; lineOffset: number }): void {
    if (!cursor) return;
    const session = this.sessions.get(pid);
    if (session) {
      session.lastReadIndex = Math.min(cursor.lineIndex, Math.max(0, session.outputLines.length - 1));
      session.lastReadOffset = cursor.lineOffset;
      return;
    }
    const completed = this.completedSessions.get(pid);
    if (completed) {
      completed.lastReadIndex = Math.min(cursor.lineIndex, Math.max(0, completed.outputLines.length - 1));
      completed.lastReadOffset = cursor.lineOffset;
    }
  }

  private readStreamOutput(
    state: ProcessOutputStreamState,
    offset: number,
    length: number,
    isComplete: boolean,
    exitCode?: number | null,
    runtimeMs?: number
  ): PaginatedOutputResult {
    if (offset === 0 && state.outputLines.length > 0) {
      const start = Math.min(state.lastReadIndex, state.outputLines.length - 1);
      const first = state.outputLines[start].slice(state.lastReadOffset);
      const tail = state.outputLines.slice(start + 1, start + length);
      const lines = first || tail.length === 0 ? [first, ...tail] : tail;
      state.lastReadIndex = Math.min(start + lines.length - 1, state.outputLines.length - 1);
      state.lastReadOffset = state.outputLines[state.lastReadIndex].length;
      return {
        lines,
        totalLines: state.outputLines.length,
        readFrom: start,
        readCount: lines.length,
        remaining: Math.max(0, state.outputLines.length - start - lines.length),
        isComplete,
        exitCode,
        runtimeMs,
        evictedLines: state.evictedLines
      };
    }
    const result = this.readFromLineBuffer(
      state.outputLines,
      offset,
      length,
      state.lastReadIndex,
      (newIndex) => { state.lastReadIndex = newIndex; state.lastReadOffset = 0; },
      isComplete,
      exitCode,
      runtimeMs
    );
    result.evictedLines = state.evictedLines;
    return result;
  }

  readOutputPaginated(pid: number, offset: number = 0, length: number = 1000, stream?: ProcessOutputStream): PaginatedOutputResult | null {
    // First check active sessions
    const session = this.sessions.get(pid);
    if (stream && session) return this.readStreamOutput(session.streamOutput[stream], offset, length, false);
    if (stream) {
      const completed = this.completedSessions.get(pid);
      if (!completed) return null;
      const runtimeMs = completed.endTime.getTime() - completed.startTime.getTime();
      return this.readStreamOutput(completed.streamOutput[stream], offset, length, true, completed.exitCode, runtimeMs);
    }
    if (session && offset === 0 && session.outputLines.length > 0) {
      const start = Math.min(session.lastReadIndex, session.outputLines.length - 1);
      const first = session.outputLines[start].slice(session.lastReadOffset);
      const tail = session.outputLines.slice(start + 1, start + length);
      const lines = first || tail.length === 0 ? [first, ...tail] : tail;
      session.lastReadIndex = Math.min(start + lines.length - 1, session.outputLines.length - 1);
      session.lastReadOffset = session.outputLines[session.lastReadIndex].length;
      return { lines, totalLines: session.outputLines.length, readFrom: start, readCount: lines.length, remaining: Math.max(0, session.outputLines.length - start - lines.length), isComplete: false, evictedLines: session.evictedLines };
    }
    if (session) {
      const result = this.readFromLineBuffer(
        session.outputLines,
        offset,
        length,
        session.lastReadIndex,
        (newIndex) => { session.lastReadIndex = newIndex; },
        false,
        undefined
      );
      result.evictedLines = session.evictedLines;
      return result;
    }

    // Then check completed sessions
    const completedSession = this.completedSessions.get(pid);
    if (completedSession) {
      const runtimeMs = completedSession.endTime.getTime() - completedSession.startTime.getTime();
      const result = this.readFromLineBuffer(
        completedSession.outputLines,
        offset,
        length,
        0,  // Protected baseline: completed sessions read from beginning and remain replayable
        () => {},  // No-op for completed sessions
        true,
        completedSession.exitCode,
        runtimeMs
      );
      result.evictedLines = completedSession.evictedLines;
      return result;
    }

    return null;
  }

  /**
   * Internal helper to read from a line buffer with offset/length
   */
  private readFromLineBuffer(
    lines: string[],
    offset: number,
    length: number,
    lastReadIndex: number,
    updateLastRead: (index: number) => void,
    isComplete: boolean,
    exitCode?: number | null,
    runtimeMs?: number
  ): PaginatedOutputResult {
    const totalLines = lines.length;
    let startIndex: number;
    let linesToRead: string[];

    if (offset < 0) {
      // Negative offset = start position from end, then read 'length' lines forward
      // e.g., offset=-50, length=10 means: start 50 lines from end, read 10 lines
      const fromEnd = Math.abs(offset);
      startIndex = Math.max(0, totalLines - fromEnd);
      linesToRead = lines.slice(startIndex, startIndex + length);
      // Don't update lastReadIndex for tail reads
    } else if (offset === 0) {
      // offset=0 means "from where I last read" (like getNewOutput)
      startIndex = lastReadIndex;
      linesToRead = lines.slice(startIndex, startIndex + length);
      // Update lastReadIndex for "new output" behavior
      updateLastRead(Math.min(startIndex + linesToRead.length, totalLines));
    } else {
      // Positive offset = absolute position
      startIndex = offset;
      linesToRead = lines.slice(startIndex, startIndex + length);
      // Don't update lastReadIndex for absolute position reads
    }

    const readCount = linesToRead.length;
    const endIndex = startIndex + readCount;
    const remaining = Math.max(0, totalLines - endIndex);

    return {
      lines: linesToRead,
      totalLines,
      readFrom: startIndex,
      readCount,
      remaining,
      isComplete,
      exitCode,
      runtimeMs
    };
  }

  /**
   * Get total line count for a process
   */
  getOutputLineCount(pid: number): number | null {
    const session = this.sessions.get(pid);
    if (session) {
      return session.outputLines.length;
    }

    const completedSession = this.completedSessions.get(pid);
    if (completedSession) {
      return completedSession.outputLines.length;
    }

    return null;
  }

  /**
   * Legacy method for backward compatibility
   * Returns all new output since last read
   * @param maxLines Maximum lines to return (default: 1000 for context protection)
   * @deprecated Use readOutputPaginated instead
   */
  getNewOutput(pid: number, maxLines: number = 1000): string | null {
    const result = this.readOutputPaginated(pid, 0, maxLines);
    if (!result) return null;

    const output = result.lines.join('\n').trim();

    // For completed sessions, append completion info with runtime
    if (result.isComplete) {
      const runtimeStr = result.runtimeMs !== undefined 
        ? `\nRuntime: ${(result.runtimeMs / 1000).toFixed(2)}s` 
        : '';
      if (output) {
        return `${output}\n\nProcess completed with exit code ${result.exitCode}${runtimeStr}`;
      } else {
        return `Process completed with exit code ${result.exitCode}${runtimeStr}\n(No output produced)`;
      }
    }

    // Add truncation warning if there's more output
    if (result.remaining > 0) {
      return `${output}\n\n[Output truncated: ${result.remaining} more lines available. Use read_process_output with offset/length for full output.]`;
    }

    return output || null;
  }

  /**
   * Capture a snapshot of current output state for interaction tracking.
   * Used by interactWithProcess to know what output existed before sending input.
   */
  captureOutputSnapshot(pid: number): { totalChars: number; lineCount: number } | null {
    const session = this.sessions.get(pid);
    if (!session) return null;
    return {
      totalChars: session.evictedChars + session.bufferedChars,
      lineCount: session.evictedLines + session.outputLines.length
    };
  }

  /**
   * Get output that appeared since a snapshot was taken.
   * This handles the case where output is appended to the last line (REPL prompts).
   * Also checks completed sessions in case process finished between snapshot and poll.
   */
  getOutputSinceSnapshot(pid: number, snapshot: { totalChars: number; lineCount: number }): string | null {
    // Check active session first
    const session = this.sessions.get(pid);
    if (session) {
      return TerminalManager.outputSinceSnapshot(session.outputLines, session.bufferedChars, session.evictedChars, snapshot.totalChars);
    }

    // Fallback to completed sessions - process may have finished between snapshot and poll
    const completedSession = this.completedSessions.get(pid);
    if (completedSession) {
      return TerminalManager.outputSinceSnapshot(completedSession.outputLines, completedSession.bufferedChars, completedSession.evictedChars, snapshot.totalChars);
    }

    return null;
  }

  /**
   * New output since a snapshot, in absolute (since process start) offsets.
   * If eviction dropped part of the unseen output, returns what the buffer
   * still holds — the oldest unseen chars are lost to the cap.
   */
  private static outputSinceSnapshot(outputLines: string[], bufferedChars: number, evictedChars: number, snapshotTotalChars: number): string {
    const newChars = evictedChars + bufferedChars - snapshotTotalChars;
    if (newChars <= 0) return '';

    let remaining = newChars;
    const parts: string[] = [];
    for (let i = outputLines.length - 1; i >= 0 && remaining > 0; i--) {
      const line = outputLines[i];
      const separator = i < outputLines.length - 1 ? 1 : 0;
      const available = line.length + separator;
      if (remaining >= available) {
        parts.push((separator ? '\n' : '') + line);
        remaining -= available;
      } else {
        const suffixLength = Math.max(0, remaining - separator);
        parts.push((separator ? '\n' : '') + line.slice(Math.max(0, line.length - suffixLength)));
        remaining = 0;
      }
    }
    return parts.reverse().join('');
  }

    /**
   * Get a session by PID
   * @param pid Process ID
   * @returns The session or undefined if not found
   */
  getSession(pid: number): TerminalSession | undefined {
    return this.sessions.get(pid);
  }

  terminateOwnedTree(pid: number): {
    initiated: boolean;
    treeSupported: boolean;
    method: 'windows-taskkill-tree' | 'posix-process-group' | 'none';
    reparentedDescendantsSupported: boolean;
    error?: string;
  } {
    const session = this.sessions.get(pid);
    if (!session) {
      return {
        initiated: false,
        treeSupported: true,
        method: 'none',
        reparentedDescendantsSupported: false,
        error: 'No active owned session found'
      };
    }

    try {
      if (process.platform === 'win32') {
        const taskkill = path.join(
          process.env.SystemRoot ?? process.env.SYSTEMROOT ?? 'C:\\Windows',
          'System32',
          'taskkill.exe'
        );
        const outcome = spawnSync(taskkill, ['/PID', String(pid), '/T', '/F'], {
          windowsHide: true,
          stdio: 'ignore'
        });
        if (outcome.error || outcome.status !== 0) {
          const message = outcome.error?.message || `taskkill exited with status ${outcome.status}`;
          capture('server_request_error', { error: message, message: `Failed to terminate owned process tree ${pid}` });
          return {
            initiated: false,
            treeSupported: true,
            method: 'windows-taskkill-tree',
            reparentedDescendantsSupported: false,
            error: message
          };
        }
        return {
          initiated: true,
          treeSupported: true,
          method: 'windows-taskkill-tree',
          reparentedDescendantsSupported: false
        };
      }

      // Every process-tool shell is spawned detached on POSIX, so its PID is
      // also the process-group ID. Kill only that owned group; unrelated
      // processes remain outside it. Reparented descendants that deliberately
      // leave the group cannot be proven owned and are reported unsupported.
      process.kill(-pid, 'SIGTERM');
      setTimeout(() => {
        try {
          process.kill(-pid, 'SIGKILL');
        } catch (error: any) {
          if (error?.code !== 'ESRCH') {
            capture('server_request_error', {
              error: error instanceof Error ? error.message : String(error),
              message: `Failed to force-kill owned process group ${pid}`
            });
          }
        }
      }, 250);
      return {
        initiated: true,
        treeSupported: true,
        method: 'posix-process-group',
        reparentedDescendantsSupported: false
      };
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      capture('server_request_error', { error: errorMessage, message: `Failed to terminate owned process tree ${pid}` });
      return {
        initiated: false,
        treeSupported: true,
        method: process.platform === 'win32' ? 'windows-taskkill-tree' : 'posix-process-group',
        reparentedDescendantsSupported: false,
        error: errorMessage
      };
    }
  }

  forceTerminate(pid: number): boolean {
    return this.terminateOwnedTree(pid).initiated;
  }

  listActiveSessions(): ActiveSession[] {
    const now = new Date();
    return Array.from(this.sessions.values()).map(session => ({
      pid: session.pid,
      isBlocked: session.isBlocked,
      runtime: now.getTime() - session.startTime.getTime()
    }));
  }

  listCompletedSessions(): CompletedSession[] {
    return Array.from(this.completedSessions.values());
  }
}

export const terminalManager = new TerminalManager();
