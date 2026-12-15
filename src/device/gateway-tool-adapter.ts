import { spawn } from 'child_process';
import { randomUUID } from 'node:crypto';
import fs from 'fs/promises';
import path from 'path';
import sharp from 'sharp';

import { commandManager } from '../command-manager.js';
import { configManager } from '../config-manager.js';
import { validatePath } from '../tools/filesystem.js';
import { inspectProjectOnDevice } from './project-inspection.js';
import { dispatchToolCall } from '../tool-dispatcher.js';
import { observePublicInvocation, type CanonicalObserver } from '../context/capture.js';
import { executePublicGateway } from '../context/gateway.js';
import { isFeatureAuthorized } from '../context/authorization.js';
import { CONTEXT_TOOL_NAMES } from '../context/tool-contract.js';
import { callDeviceContext, type DeviceContextOptions } from '../context/device-adapter.js';
import { buildSpawnEnv, decodeUtf8Buffer, resolveExecutable, terminalManager, validateWorkingDirectory } from '../terminal-manager.js';
import { OutputContinuationStore } from '../utils/output-budget.js';
import { capturePosixProcessIdentity, terminateShellProcessTree, type ProcessTreeCleanupResult, type ProcessTreeKill } from './process-tree.js';

const MAX_SHELL_CAPTURE_BYTES = 16 * 1024 * 1024;
const SAFE_PROCESS_SHELLS = new Set(['powershell', 'pwsh', 'cmd', 'bash', 'sh']);
const MAX_REMOTE_IMAGE_SOURCE_BYTES = 32 * 1024 * 1024;
const MAX_REMOTE_IMAGE_PREVIEW_BYTES = 32 * 1024;
const IMAGE_PREVIEW_ATTEMPTS = [
    { size: 512, quality: 65 },
    { size: 384, quality: 55 },
    { size: 256, quality: 45 },
    { size: 160, quality: 35 }
] as const;

export const GATEWAY_CAPABILITIES = [
    'read_text_file',
    'write_file',
    'edit_file',
    'shell_execute',
    'start_process',
    'read_process_output',
    'interact_with_process',
    'terminate_process',
    'image_preview',
    'project_inspect'
] as const;

export function gatewayCapabilities(): string[] {
    return [...GATEWAY_CAPABILITIES, ...(isFeatureAuthorized('FEATURE_PUBLIC_GATEWAY') ? CONTEXT_TOOL_NAMES : [])];
}

export interface GatewayToolAdapterOptions {
    context?: DeviceContextOptions;
    /** Trusted runtime supplies an owner/repository-bound observer, never tool arguments. */
    observer?: CanonicalObserver;
    allowedRoots?: string[];
    pathValidator?: (requestedPath: string) => Promise<string>;
    /** Trusted host override for the Windows tree-kill command; never derived from remote tool arguments. */
    processTreeKill?: ProcessTreeKill;
}

function configuredGatewayRoots(): string[] {
    const raw = process.env.MCP_GATEWAY_ALLOWED_ROOTS || '';
    if (!raw.trim()) return [];
    return raw
        .split(path.delimiter)
        .map(entry => entry.trim())
        .filter(Boolean);
}

function isWithinRoot(candidate: string, root: string): boolean {
    const relative = path.relative(root, candidate);
    return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

function parsePid(result: any): number | null {
    if (!result || typeof result !== 'object') return null;
    const directPid = Number((result as any).pid);
    if (Number.isInteger(directPid) && directPid > 0) return directPid;
    for (const item of (result as any).content || []) {
        if (typeof item?.text !== 'string') continue;
        const match = item.text.match(/Process started with PID (\d+)/i)
            || item.text.match(/"pid"\s*:\s*(\d+)/i)
            || item.text.match(/\bPID\s*[:=]?\s*(\d+)\b/i);
        if (match) return Number(match[1]);
    }
    return null;
}

function assertSuccess(result: any, toolName: string): any {
    if (result && result.isError) {
        const message = (result.content || [])
            .map((item: any) => item?.text)
            .filter(Boolean)
            .join('\n') || `Tool execution failed: ${toolName}`;
        const error: Error & { code?: string } = new Error(message);
        error.code = 'TOOL_EXECUTION_FAILED';
        throw error;
    }
    return result;
}

function normalizeSafeProcessShell(value: unknown): string | undefined {
    if (value === undefined) return undefined;
    const shell = typeof value === 'string' ? value.trim().toLowerCase() : '';
    if (!SAFE_PROCESS_SHELLS.has(shell)) {
        throw Object.assign(new Error('shell must be one of: powershell, pwsh, cmd, bash, sh'), {
            code: 'UNSUPPORTED_SHELL'
        });
    }
    return shell;
}

async function runShell(
    args: any,
    processTreeKill?: ProcessTreeKill
): Promise<any> {
    const command = String(args.command || '');
    if (!command.trim()) throw new Error('command is required');
    const cwd = String(args.working_directory || process.cwd());
    const timeoutMs = Math.max(1000, Math.min(10 * 60 * 1000, Number(args.timeout_ms || 30000)));

    if (!(await validateWorkingDirectory(cwd))) {
        return {
            workingDirectoryResolved: cwd,
            exitCode: 1,
            errorCode: 'INVALID_CWD',
            stdout: '',
            stderr: `Working directory does not exist or is not a directory: ${cwd}`,
            timedOut: false,
            stdoutBytes: 0,
            stderrBytes: 0,
            stdoutCapturedBytes: 0,
            stderrCapturedBytes: 0,
            stdoutTruncated: false,
            stderrTruncated: false,
            sourceTruncated: false,
            sourceComplete: true,
            stdoutSpillPath: null,
            stderrSpillPath: null,
            stdoutEncodingLoss: false,
            stderrEncodingLoss: false,
            _meta: { output: { source_complete: true, source_truncated: false } }
        };
    }

    const config = await configManager.getConfig();
    const requestedExplicitShell = normalizeSafeProcessShell(args.shell);
    const configuredShell = String(requestedExplicitShell || config.defaultShell || '').trim();
    const requestedShell = configuredShell || (process.platform === 'win32' ? process.env.COMSPEC || 'cmd.exe' : process.env.SHELL || '/bin/sh');
    const shell = resolveExecutable(requestedShell);
    if (!shell) {
        return {
            workingDirectoryResolved: cwd,
            exitCode: 1,
            errorCode: 'MISSING_EXECUTABLE',
            stdout: '',
            stderr: `Configured shell executable was not found: ${requestedShell}`,
            timedOut: false,
            stdoutBytes: 0,
            stderrBytes: 0,
            stdoutCapturedBytes: 0,
            stderrCapturedBytes: 0,
            stdoutTruncated: false,
            stderrTruncated: false,
            sourceTruncated: false,
            sourceComplete: true,
            stdoutSpillPath: null,
            stderrSpillPath: null,
            stdoutEncodingLoss: false,
            stderrEncodingLoss: false,
            _meta: { output: { source_complete: true, source_truncated: false } }
        };
    }

    const shellName = path.basename(shell).toLowerCase();
    const shellArgs = shellName === 'powershell' || shellName === 'powershell.exe' || shellName === 'pwsh' || shellName === 'pwsh.exe'
        ? ['-NoProfile', '-NonInteractive', '-Command', command]
        : shellName === 'cmd' || shellName === 'cmd.exe'
            ? ['/d', '/s', '/c', command]
            : ['-lc', command];
    const spawnOptions: any = {
        cwd,
        windowsHide: true,
        env: buildSpawnEnv(),
        stdio: ['ignore', 'pipe', 'pipe'],
        ...(process.platform === 'win32' ? {} : { detached: true })
    };
    if (process.platform === 'win32' && (shellName === 'cmd' || shellName === 'cmd.exe')) {
        spawnOptions.windowsVerbatimArguments = true;
    }

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let stdoutCapturedBytes = 0;
    let stderrCapturedBytes = 0;
    let totalCapturedBytes = 0;
    let spawnError: any;
    let timedOut = false;

    const capture = (stream: 'stdout' | 'stderr', value: Buffer | string): void => {
        const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value);
        if (stream === 'stdout') stdoutBytes += chunk.length;
        else stderrBytes += chunk.length;

        // The output continuation store retains at most 16 MiB per adapter.
        // Drain every chunk from the child, but only keep a bounded prefix for
        // the caller. Raw byte totals remain exact even after the cap is reached.
        const remaining = Math.max(0, MAX_SHELL_CAPTURE_BYTES - totalCapturedBytes);
        const captured = Math.min(remaining, chunk.length);
        if (captured <= 0) return;
        const copy = Buffer.from(chunk.subarray(0, captured));
        if (stream === 'stdout') {
            stdoutChunks.push(copy);
            stdoutCapturedBytes += captured;
        } else {
            stderrChunks.push(copy);
            stderrCapturedBytes += captured;
        }
        totalCapturedBytes += captured;
    };

    try {
        const startedAt = Date.now();
        const child = spawn(shell, shellArgs, spawnOptions);
        const processTreeRootIdentity = await capturePosixProcessIdentity(child.pid);
        child.stdout?.on('data', chunk => capture('stdout', chunk));
        child.stderr?.on('data', chunk => capture('stderr', chunk));
        child.once('error', error => { spawnError = error; });

        let closeOutcome: { code: number | null; signal: NodeJS.Signals | null } | undefined;
        const closePromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve => {
            child.once('close', (code, signal) => {
                closeOutcome = { code, signal };
                resolve(closeOutcome);
            });
        });

        const execution = await new Promise<{
            outcome: { code: number | null; signal: NodeJS.Signals | null };
            timedOut: boolean;
            cleanup?: ProcessTreeCleanupResult;
        }>(resolve => {
            let settled = false;
            const timeout = setTimeout(() => {
                if (settled) return;
                timedOut = true;
                void terminateShellProcessTree(child, closePromise, processTreeKill, processTreeRootIdentity).then(cleanup => {
                    if (settled) return;
                    settled = true;
                    resolve({
                        outcome: closeOutcome || { code: child.exitCode, signal: child.signalCode },
                        timedOut: true,
                        cleanup
                    });
                }).catch(() => {
                    if (settled) return;
                    settled = true;
                    try { child.stdout?.destroy(); } catch {}
                    try { child.stderr?.destroy(); } catch {}
                    resolve({
                        outcome: closeOutcome || { code: child.exitCode, signal: child.signalCode },
                        timedOut: true,
                        cleanup: {
                            terminated: false,
                            status: 'UNKNOWN',
                            method: 'cleanup-error',
                            durationMs: 0,
                            fallbackPids: [],
                            pending: true,
                            recovery: {
                                platform: process.platform === 'win32' ? 'win32' : 'posix',
                                ...(process.platform === 'win32' ? {} : { processGroupId: child.pid || 0 }),
                                rootProcessId: child.pid || 0,
                                remainingProcessIds: [],
                                enumerationComplete: false,
                                retryable: true
                            }
                        }
                    });
                });
            }, timeoutMs);
            timeout.unref?.();

            closePromise.then(outcome => {
                if (settled || timedOut) return;
                settled = true;
                clearTimeout(timeout);
                resolve({ outcome, timedOut: false });
            });
        });

        timedOut = execution.timedOut;
        const outcome = execution.outcome;
        const cleanup = execution.cleanup;
        if (timedOut && cleanup?.terminated !== true) {
            // Stop retaining bytes if the owned process tree could not be
            // confirmed dead within the bounded cleanup window.
            try { child.stdout?.destroy(); } catch {}
            try { child.stderr?.destroy(); } catch {}
        }

        const stdoutDecoded = decodeUtf8Buffer(Buffer.concat(stdoutChunks, stdoutCapturedBytes));
        const stderrDecoded = decodeUtf8Buffer(Buffer.concat(stderrChunks, stderrCapturedBytes));
        const stdoutTruncated = stdoutBytes > stdoutCapturedBytes;
        const stderrTruncated = stderrBytes > stderrCapturedBytes;
        const sourceTruncated = stdoutTruncated || stderrTruncated;
        const sourceComplete = !sourceTruncated && !timedOut && !spawnError && Number.isInteger(outcome.code);
        const exitCode = timedOut ? 124 : Number.isInteger(outcome.code) ? outcome.code : 1;
        const stderr = stderrDecoded.text || (spawnError ? String(spawnError.message || spawnError) : '');

        return {
            workingDirectoryResolved: cwd,
            shellResolved: shell,
            shellProcessId: child.pid ?? null,
            exitCode,
            ...(spawnError ? { errorCode: String(spawnError.code || 'SHELL_SPAWN_FAILED') } : {}),
            ...(timedOut ? { errorCode: 'SHELL_TIMEOUT' } : {}),
            signal: outcome.signal,
            stdout: stdoutDecoded.text,
            stderr,
            timedOut,
            elapsedMs: Date.now() - startedAt,
            processTreeTerminated: cleanup?.terminated ?? null,
            cleanupStatus: cleanup?.status ?? 'NOT_REQUIRED',
            cleanupMethod: cleanup?.method ?? null,
            cleanupDurationMs: cleanup?.durationMs ?? 0,
            cleanupPending: cleanup?.pending ?? false,
            cleanupFallbackPids: cleanup?.fallbackPids ?? [],
            cleanupRecovery: cleanup?.recovery ?? null,
            stdoutBytes,
            stderrBytes,
            stdoutCapturedBytes,
            stderrCapturedBytes,
            stdoutTruncated,
            stderrTruncated,
            sourceTruncated,
            sourceComplete,
            stdoutSpillPath: null,
            stderrSpillPath: null,
            stdoutEncodingLoss: stdoutDecoded.encodingLoss,
            stderrEncodingLoss: stderrDecoded.encodingLoss,
            _meta: {
                output: {
                    source_complete: sourceComplete,
                    source_truncated: sourceTruncated,
                    stdout_bytes: stdoutBytes,
                    stderr_bytes: stderrBytes,
                    cleanup_status: cleanup?.status ?? 'NOT_REQUIRED'
                }
            }
        };
    } catch (error: any) {
        return {
            workingDirectoryResolved: cwd,
            shellResolved: shell,
            exitCode: 1,
            errorCode: String(error?.code || 'SHELL_SPAWN_FAILED'),
            stdout: '',
            stderr: String(error?.message || error),
            timedOut: false,
            stdoutBytes: 0,
            stderrBytes: 0,
            stdoutCapturedBytes: 0,
            stderrCapturedBytes: 0,
            stdoutTruncated: false,
            stderrTruncated: false,
            sourceTruncated: false,
            sourceComplete: false,
            stdoutSpillPath: null,
            stderrSpillPath: null,
            stdoutEncodingLoss: false,
            stderrEncodingLoss: false,
            _meta: { output: { source_complete: false, source_truncated: false } }
        };
    }
}

export class GatewayToolAdapter {
    private allowedRoots: string[];
    private pathValidator: (requestedPath: string) => Promise<string>;
    private canonicalRoots?: Promise<string[]>;
    private readonly observer?: CanonicalObserver;
    private readonly context?: DeviceContextOptions;
    private readonly outputContinuation = new OutputContinuationStore();
    private readonly outputBinding: string;
    private readonly processTreeKill?: ProcessTreeKill;

    constructor(_unusedEngine?: any, options: GatewayToolAdapterOptions = {}) {
        this.observer = options.observer;
        this.processTreeKill = options.processTreeKill;
        this.context = options.context;
        this.allowedRoots = options.allowedRoots ?? configuredGatewayRoots();
        this.pathValidator = options.pathValidator ?? validatePath;
        this.outputBinding = `${options.context?.deviceId ?? 'unbound-device'}:${randomUUID()}`;
    }

    private parseSessionPid(sessionId: unknown, tool: string): number {
        let pid = NaN;
        if (typeof sessionId === 'number') pid = sessionId;
        else if (typeof sessionId === 'string') pid = Number(sessionId);
        const validFormat = typeof sessionId === 'number'
            || (typeof sessionId === 'string' && /^[1-9]\d*$/.test(sessionId) && sessionId === String(pid));
        if (!validFormat || !Number.isSafeInteger(pid) || pid <= 0) {
            throw new Error(`Invalid session_id provided for ${tool}: must be a positive integer`);
        }
        return pid;
    }

    private assertProcessIdentity(pid: number, args: any, tool: string): void {
        const expectedExecutionId = String(args.expected_execution_id || '').trim();
        const expectedGeneration = String(args.expected_process_runtime_generation || '').trim();
        if (!expectedExecutionId && !expectedGeneration) return;
        const actual = terminalManager.processIdentity(pid);
        if (!actual
            || (expectedExecutionId && actual.execution_id !== expectedExecutionId)
            || (expectedGeneration && actual.runtime_generation !== expectedGeneration)) {
            throw Object.assign(new Error(`Process session is stale for ${tool}`), { code: 'PROCESS_SESSION_STALE' });
        }
    }

    private async guardPath(requestedPath: unknown): Promise<string> {
        const value = String(requestedPath || '').trim();
        if (!value) throw new Error('Remote device path/working_directory is required');
        const candidate = await this.pathValidator(value);
        if (!this.allowedRoots.length) return candidate;
        this.canonicalRoots ??= Promise.all(this.allowedRoots.map(root => this.pathValidator(root)));
        const roots = await this.canonicalRoots;
        if (!roots.some(root => isWithinRoot(candidate, root))) {
            throw Object.assign(new Error('Remote device path is outside MCP_GATEWAY_ALLOWED_ROOTS'), { code: 'ACCESS_DENIED' });
        }
        return candidate;
    }

    private async imagePreview(args: any): Promise<any> {
        const requestedPath = args.path || args.file || args.sourcePath;
        const filePath = await this.guardPath(requestedPath);
        const stat = await fs.stat(filePath);
        if (!stat.isFile()) throw new Error('Remote image preview path is not a file');
        const requestedMaxBytes = Number(args.maxBytes ?? 8 * 1024 * 1024);
        const maxBytes = Number.isFinite(requestedMaxBytes)
            ? Math.max(1, Math.min(MAX_REMOTE_IMAGE_SOURCE_BYTES, Math.floor(requestedMaxBytes)))
            : 8 * 1024 * 1024;
        if (stat.size > maxBytes) throw new Error(`Remote image source exceeds maxBytes (${stat.size} > ${maxBytes})`);

        const includeImage = Boolean(args.embed ?? args.includeImage ?? args.includeData ?? true);
        const source = sharp(filePath, { animated: false, limitInputPixels: 64 * 1024 * 1024 });
        const metadata = await source.metadata();
        const text = {
            ok: true,
            tool: 'image_preview',
            summary: includeImage ? 'Loaded bounded remote image preview.' : 'Loaded remote image metadata.',
            data: {
                path: filePath,
                bytes: stat.size,
                width: metadata.width ?? null,
                height: metadata.height ?? null,
                format: metadata.format ?? null,
                space: metadata.space ?? null,
                channels: metadata.channels ?? null,
                hasAlpha: metadata.hasAlpha ?? false
            }
        };

        if (!includeImage) {
            return {
                content: [{ type: 'text', text: JSON.stringify(text) }]
            };
        }

        let bestBuffer: Buffer | null = null;
        let bestFormat = 'jpeg';
        for (const attempt of IMAGE_PREVIEW_ATTEMPTS) {
            const buffer = await sharp(filePath, { animated: false, limitInputPixels: 64 * 1024 * 1024 })
                .resize({ width: attempt.size, height: attempt.size, fit: 'inside', withoutEnlargement: true })
                .jpeg({ quality: attempt.quality, mozjpeg: true })
                .toBuffer();
            if (buffer.length <= MAX_REMOTE_IMAGE_PREVIEW_BYTES) {
                bestBuffer = buffer;
                bestFormat = 'jpeg';
                break;
            }
        }

        if (!bestBuffer) {
            bestBuffer = await sharp(filePath, { animated: false, limitInputPixels: 64 * 1024 * 1024 })
                .resize({ width: 128, height: 128, fit: 'inside', withoutEnlargement: true })
                .webp({ quality: 25 })
                .toBuffer();
            bestFormat = 'webp';
        }

        return {
            content: [
                { type: 'text', text: JSON.stringify(text) },
                {
                    type: 'image',
                    data: bestBuffer.toString('base64'),
                    mimeType: `image/${bestFormat}`
                }
            ]
        };
    }

    async call(tool: string, args: any = {}): Promise<any> {
        if (tool.startsWith('local_')) {
            return executePublicGateway(() => this.context
                ? callDeviceContext(tool, args, this.context, requested => this.guardPath(requested))
                : Promise.resolve({ ok: false, error: { code: 'DEVICE_UNSUPPORTED' } }));
        }

        const continuationTools = new Set(['read_text_file', 'shell_execute', 'start_process', 'read_process_output']);
        const trustedContinuationBinding = String(args.__mcp_continuation_binding || '').trim();
        const publicArgs = { ...args };
        delete publicArgs.__mcp_continuation_binding;
        const baseContinuationBinding = trustedContinuationBinding
            ? `${this.outputBinding}:${trustedContinuationBinding}`
            : this.outputBinding;
        const processOutputStream = tool === 'read_process_output'
            ? String(publicArgs.stream || 'merged')
            : '';
        const continuationBinding = processOutputStream
            ? `${baseContinuationBinding}:stream=${processOutputStream}`
            : baseContinuationBinding;
        const hasCursor = Object.prototype.hasOwnProperty.call(publicArgs, 'cursor');
        if (hasCursor && tool === 'read_process_output' && Object.prototype.hasOwnProperty.call(publicArgs, 'offset')) {
            throw Object.assign(new Error('cursor cannot be combined with explicit offset, including offset=0'), {
                code: 'OUTPUT_CURSOR_CONFLICT',
            });
        }

        // Outermost public boundary: nested file/edit dispatches do not record again.
        return observePublicInvocation({ tool, args: publicArgs }, async () => {
            if (hasCursor) {
                if (!continuationTools.has(tool)) {
                    throw Object.assign(new Error(`Output continuation is not supported for ${tool}`), {
                        code: 'OUTPUT_CURSOR_UNSUPPORTED',
                    });
                }
                return this.outputContinuation.continue(tool, String(publicArgs.cursor), continuationBinding);
            }

            const result = await this.executeCall(tool, publicArgs);
            return continuationTools.has(tool)
                ? this.outputContinuation.bound(tool, result, continuationBinding)
                : result;
        }, this.observer);
    }

    private async executeCall(tool: string, args: any): Promise<any> {
        const dispatch = async (name: string, toolArgs: any) => {
            const res = await dispatchToolCall(name, toolArgs, { isRemote: true });
            return assertSuccess(res, name);
        };

        if (tool === 'read_text_file') {
            const request: Record<string, unknown> = {
                path: await this.guardPath(args.path),
            };
            if (args.head !== undefined) request.head = args.head;
            if (args.tail !== undefined) request.tail = args.tail;
            if (args.offset !== undefined) request.offset = args.offset;
            if (args.length !== undefined) request.length = args.length;
            if (args.head === undefined && args.tail === undefined && args.offset === undefined) request.offset = 0;
            if (args.head === undefined && args.tail === undefined && args.length === undefined) request.length = 200;
            return await dispatch('read_file', request);
        }
        if (tool === 'write_file') {
            return await dispatch('write_file', {
                path: await this.guardPath(args.path),
                content: args.content,
                mode: 'rewrite'
            });
        }
        if (tool === 'edit_file') return await this.editFile({ ...args, path: await this.guardPath(args.path) });
        if (tool === 'shell_execute') return await runShell({ ...args, working_directory: await this.guardPath(args.working_directory) }, this.processTreeKill);
        if (tool === 'start_process') {
            const workingDirectory = await this.guardPath(args.working_directory);
            const shell = normalizeSafeProcessShell(args.shell);
            const result = await dispatch('start_process', {
                command: args.command,
                timeout_ms: Number(args.timeout_ms || 10000),
                working_directory: workingDirectory,
                ...(shell ? { shell } : {})
            });
            return { ...result, pid: parsePid(result), session_id: String(parsePid(result)), shellResolved: result._meta?.shellResolved };
        }
        if (tool === 'read_process_output') {
            const parsedPid = this.parseSessionPid(args.session_id, tool);
            this.assertProcessIdentity(parsedPid, args, tool);
            return await dispatch('read_process_output', {
                pid: parsedPid,
                offset: args.offset,
                length: args.length,
                stream: args.stream,
                timeout_ms: 5000
            });
        }
        if (tool === 'interact_with_process') {
            const parsedPid = this.parseSessionPid(args.session_id, tool);
            this.assertProcessIdentity(parsedPid, args, tool);
            return await dispatch('interact_with_process', {
                pid: parsedPid,
                input: String(args.input ?? ''),
                timeout_ms: Number(args.timeout_ms || 8000)
            });
        }
        if (tool === 'terminate_process') {
            const parsedPid = this.parseSessionPid(args.session_id, tool);
            this.assertProcessIdentity(parsedPid, args, tool);
            return await dispatch('force_terminate', {
                pid: parsedPid
            });
        }
        if (tool === 'image_preview') return await this.imagePreview(args);
        if (tool === 'project_inspect') {
            return await inspectProjectOnDevice(await this.guardPath(args.path), args);
        }
        throw new Error(`Unsupported gateway capability: ${tool}`);
    }

    private async editFile(args: any): Promise<any> {
        if (typeof args.old_text !== 'string' || args.old_text.length === 0) throw new Error('old_text is required');
        if (typeof args.new_text !== 'string') throw new Error('new_text is required');
        const expectedReplacements = Number(args.expected_replacements ?? 1);
        if (!Number.isInteger(expectedReplacements) || expectedReplacements < 1) {
            throw new Error('expected_replacements must be a positive integer');
        }
        if (args.dry_run === true) {
            const read = assertSuccess(await dispatchToolCall('read_file', {
                path: args.path,
                offset: 0,
                length: 1
            }, { isRemote: true }), 'read_file');
            return {
                content: [{
                    type: 'text',
                    text: `Dry run successful: verified ${args.path} is accessible for remote editing`
                }]
            };
        }
        return assertSuccess(await dispatchToolCall('edit_block', {
            file_path: args.path,
            old_string: args.old_text,
            new_string: args.new_text,
            expected_replacements: expectedReplacements
        }, { isRemote: true }), 'edit_block');
    }
}
