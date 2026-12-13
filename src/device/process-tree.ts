import { spawn } from 'node:child_process';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';

export type ProcessTreeKill = (pid: number) => Promise<number | null>;

export interface ProcessTreeRecovery {
    platform: 'win32' | 'posix';
    processGroupId?: number;
    rootProcessId: number;
    remainingProcessIds: number[];
    enumerationComplete: boolean;
    processIdentities?: Array<{
        pid: number;
        startTimeTicks: string;
        processGroupId: number;
        sessionId: number;
    }>;
    retryable: true;
}

export interface ProcessTreeRootIdentity {
    pid: number;
    startTimeTicks: string;
    processGroupId: number;
    sessionId: number;
}

export interface ProcessTreeCleanupResult {
    terminated: boolean;
    status: 'TERMINATED' | 'UNKNOWN';
    method: string;
    durationMs: number;
    fallbackPids: number[];
    pending: boolean;
    recovery?: ProcessTreeRecovery;
}

interface CapturedCommandResult {
    exitCode: number | null;
    stdout: string;
    timedOut: boolean;
    truncated: boolean;
    errorCode?: string;
}

interface PosixProcessIdentity extends ProcessTreeRootIdentity {
    parentProcessId: number;
    state: string;
    depth: number;
}

interface PosixProcessSnapshot {
    complete: boolean;
    processes: PosixProcessIdentity[];
}

interface PosixOwnedTreeSnapshot {
    complete: boolean;
    root?: PosixProcessIdentity;
    identities: PosixProcessIdentity[];
}

type PosixSignalStatus = 'SIGNALED' | 'GONE' | 'DENIED' | 'UNKNOWN';

const MAX_PROCESS_TREE_MEMBERS = 512;
const MAX_LINUX_PROCESS_SNAPSHOT_ENTRIES = 32768;
const LINUX_PROCESS_SNAPSHOT_TIMEOUT_MS = 2000;
const MAX_POSIX_TREE_FREEZE_ROUNDS = 8;

function waitForCloseWithin(closePromise: Promise<unknown>, timeoutMs: number): Promise<boolean> {
    return new Promise(resolve => {
        const timer = setTimeout(() => resolve(false), timeoutMs);
        closePromise.then(() => {
            clearTimeout(timer);
            resolve(true);
        }, () => {
            clearTimeout(timer);
            resolve(false);
        });
    });
}

function waitForDelay(timeoutMs: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, timeoutMs));
}

async function runBoundedCapture(
    executable: string,
    args: string[],
    timeoutMs: number,
    maxBytes = 2 * 1024 * 1024
): Promise<CapturedCommandResult> {
    return await new Promise(resolve => {
        let child: ReturnType<typeof spawn>;
        try {
            child = spawn(executable, args, {
                windowsHide: true,
                stdio: ['ignore', 'pipe', 'ignore']
            });
        } catch (error: any) {
            resolve({
                exitCode: null,
                stdout: '',
                timedOut: false,
                truncated: false,
                errorCode: String(error?.code || 'PROCESS_HELPER_SPAWN_FAILED')
            });
            return;
        }

        const chunks: Buffer[] = [];
        let capturedBytes = 0;
        let truncated = false;
        let timedOut = false;
        let errorCode: string | undefined;
        let settled = false;
        const finish = (exitCode: number | null) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve({
                exitCode,
                stdout: Buffer.concat(chunks, capturedBytes).toString('utf8'),
                timedOut,
                truncated,
                ...(errorCode ? { errorCode } : {})
            });
        };
        const timer = setTimeout(() => {
            timedOut = true;
            try { child.kill('SIGKILL'); } catch {}
        }, timeoutMs);
        timer.unref?.();

        child.stdout?.on('data', (chunk: Buffer) => {
            const remaining = maxBytes - capturedBytes;
            if (remaining > 0) {
                const copy = Buffer.from(chunk.subarray(0, remaining));
                chunks.push(copy);
                capturedBytes += copy.length;
            }
            if (chunk.length > remaining) {
                truncated = true;
                try { child.kill('SIGKILL'); } catch {}
            }
        });
        child.once('error', error => {
            errorCode = String((error as any)?.code || 'PROCESS_HELPER_FAILED');
        });
        child.once('close', code => finish(Number.isInteger(code) ? code : null));
    });
}

function parseLinuxProcessStat(raw: string): PosixProcessIdentity | undefined {
    const close = raw.lastIndexOf(')');
    const open = raw.indexOf('(');
    if (open < 0 || close <= open) return undefined;
    const pid = Number(raw.slice(0, open).trim());
    const fields = raw.slice(close + 2).trim().split(/\s+/);
    if (!Number.isSafeInteger(pid) || pid <= 0 || fields.length < 20) return undefined;
    const parentProcessId = Number(fields[1]);
    const processGroupId = Number(fields[2]);
    const sessionId = Number(fields[3]);
    const startTimeTicks = fields[19];
    if (!Number.isSafeInteger(parentProcessId) || parentProcessId < 0 ||
        !Number.isSafeInteger(processGroupId) || processGroupId < 0 ||
        !Number.isSafeInteger(sessionId) || sessionId < 0 ||
        !/^\d+$/.test(startTimeTicks)) return undefined;
    return {
        pid,
        parentProcessId,
        processGroupId,
        sessionId,
        state: fields[0],
        startTimeTicks,
        depth: 0
    };
}

async function readLinuxProcessIdentity(pid: number): Promise<PosixProcessIdentity | undefined> {
    try {
        const raw = await readFile('/proc/' + pid + '/stat', 'utf8');
        const identity = parseLinuxProcessStat(raw);
        if (!identity) throw new Error('Unable to parse Linux process stat for PID ' + pid);
        return identity;
    } catch (error: any) {
        if (error?.code === 'ENOENT' || error?.code === 'ESRCH') return undefined;
        throw error;
    }
}

/** Capture the root's kernel start-time identity immediately after spawn. */
export async function capturePosixProcessIdentity(pid: number | undefined): Promise<ProcessTreeRootIdentity | undefined> {
    if (process.platform !== 'linux' || !pid || !Number.isSafeInteger(pid) || pid <= 0) return undefined;
    try {
        const identity = await readLinuxProcessIdentity(pid);
        if (!identity || identity.state === 'Z' ||
            identity.processGroupId !== pid || identity.sessionId !== pid) return undefined;
        return {
            pid: identity.pid,
            startTimeTicks: identity.startTimeTicks,
            processGroupId: identity.processGroupId,
            sessionId: identity.sessionId
        };
    } catch {
        return undefined;
    }
}

async function listLinuxProcessSnapshot(): Promise<PosixProcessSnapshot> {
    const startedAt = Date.now();
    let entries: string[];
    try {
        entries = await readdir('/proc');
    } catch {
        return { complete: false, processes: [] };
    }
    const pids = entries.filter(entry => /^\d+$/.test(entry)).map(Number);
    if (pids.length > MAX_LINUX_PROCESS_SNAPSHOT_ENTRIES) {
        return { complete: false, processes: [] };
    }

    const processes: PosixProcessIdentity[] = [];
    let complete = true;
    for (let offset = 0; offset < pids.length; offset += 128) {
        const batch = pids.slice(offset, offset + 128);
        const results = await Promise.all(batch.map(async pid => {
            try {
                const raw = await readFile('/proc/' + pid + '/stat', 'utf8');
                const identity = parseLinuxProcessStat(raw);
                if (!identity) complete = false;
                return identity;
            } catch (error: any) {
                if (error?.code === 'ENOENT' || error?.code === 'ESRCH') return undefined;
                complete = false;
                return undefined;
            }
        }));
        for (const identity of results) {
            if (identity) processes.push(identity);
        }
        if (Date.now() - startedAt > LINUX_PROCESS_SNAPSHOT_TIMEOUT_MS) {
            complete = false;
            break;
        }
    }
    return { complete, processes };
}

function posixIdentityKey(identity: Pick<PosixProcessIdentity, 'pid' | 'startTimeTicks'>): string {
    return identity.pid + ':' + identity.startTimeTicks;
}

function captureOwnedLinuxTree(snapshot: PosixProcessSnapshot, rootIdentity: ProcessTreeRootIdentity): PosixOwnedTreeSnapshot {
    const root = snapshot.processes.find(identity =>
        identity.pid === rootIdentity.pid && identity.startTimeTicks === rootIdentity.startTimeTicks
    );
    if (!root) return { complete: false, identities: [] };

    const rootMatchesOwner = root.processGroupId === rootIdentity.processGroupId &&
        root.sessionId === rootIdentity.sessionId &&
        root.processGroupId === root.pid &&
        root.sessionId === root.pid;
    const byParent = new Map<number, PosixProcessIdentity[]>();
    for (const identity of snapshot.processes) {
        const children = byParent.get(identity.parentProcessId) || [];
        children.push(identity);
        byParent.set(identity.parentProcessId, children);
    }

    const selected = new Map<string, PosixProcessIdentity>();
    const queue: PosixProcessIdentity[] = [];
    const add = (identity: PosixProcessIdentity, depth: number) => {
        const key = posixIdentityKey(identity);
        if (selected.has(key)) return;
        const selectedIdentity = { ...identity, depth };
        selected.set(key, selectedIdentity);
        queue.push(selectedIdentity);
    };

    add(root, 0);
    // The detached shell owns its original process group/session. Include all
    // remaining group members even if an intermediate parent has already exited.
    for (const identity of snapshot.processes) {
        if (identity.processGroupId === root.processGroupId && identity.sessionId === root.sessionId) {
            add(identity, identity.pid === root.pid ? 0 : 1);
        }
    }

    while (queue.length > 0) {
        const parent = queue.shift()!;
        for (const child of byParent.get(parent.pid) || []) {
            add(child, parent.depth + 1);
            if (selected.size > MAX_PROCESS_TREE_MEMBERS) {
                return { complete: false, root, identities: [...selected.values()] };
            }
        }
    }

    return {
        complete: snapshot.complete && rootMatchesOwner && selected.size <= MAX_PROCESS_TREE_MEMBERS,
        root,
        identities: [...selected.values()]
    };
}

async function capturePosixOwnedTree(rootIdentity: ProcessTreeRootIdentity): Promise<PosixOwnedTreeSnapshot> {
    return captureOwnedLinuxTree(await listLinuxProcessSnapshot(), rootIdentity);
}

async function signalPosixProcessIdentity(
    identity: PosixProcessIdentity,
    signal: NodeJS.Signals
): Promise<PosixSignalStatus> {
    let current: PosixProcessIdentity | undefined;
    try {
        current = await readLinuxProcessIdentity(identity.pid);
    } catch {
        return 'UNKNOWN';
    }
    // PID plus kernel start-time ticks prevents signaling a later process
    // that reused the numeric PID after this invocation's child exited.
    if (!current || current.startTimeTicks !== identity.startTimeTicks || current.state === 'Z') return 'GONE';
    try {
        process.kill(identity.pid, signal);
        return 'SIGNALED';
    } catch (error: any) {
        if (error?.code === 'ESRCH') return 'GONE';
        if (error?.code === 'EPERM') return 'DENIED';
        return 'UNKNOWN';
    }
}

async function signalPosixProcessGroup(
    processGroupId: number,
    signal: NodeJS.Signals,
    groupMembers: PosixProcessIdentity[]
): Promise<{ method: string; fallbackPids: number[]; snapshotComplete: boolean }> {
    try {
        process.kill(-processGroupId, signal);
        return { method: 'process-group-' + signal.toLowerCase(), fallbackPids: [], snapshotComplete: true };
    } catch (error: any) {
        if (error?.code === 'ESRCH') {
            return { method: 'process-group-already-exited', fallbackPids: [], snapshotComplete: true };
        }
        const fallbackPids: number[] = [];
        let snapshotComplete = true;
        for (const identity of groupMembers) {
            const status = await signalPosixProcessIdentity(identity, signal);
            if (status !== 'GONE') fallbackPids.push(identity.pid);
            if (status === 'DENIED' || status === 'UNKNOWN') snapshotComplete = false;
        }
        return {
            method: snapshotComplete
                ? 'process-group-pid-fallback-' + signal.toLowerCase()
                : 'process-group-pid-fallback-unconfirmed',
            fallbackPids,
            snapshotComplete
        };
    }
}

async function freezePosixProcessTree(
    rootIdentity: ProcessTreeRootIdentity
): Promise<PosixOwnedTreeSnapshot> {
    const known = new Map<string, PosixProcessIdentity>();
    let root: PosixProcessIdentity | undefined;
    for (let round = 0; round < MAX_POSIX_TREE_FREEZE_ROUNDS; round += 1) {
        const current = await capturePosixOwnedTree(rootIdentity);
        if (current.root) root = current.root;
        if (!current.complete || !current.root) {
            return { complete: false, root, identities: [...known.values(), ...current.identities] };
        }
        for (const identity of current.identities) {
            known.set(posixIdentityKey(identity), identity);
        }
        if (known.size > MAX_PROCESS_TREE_MEMBERS) {
            return { complete: false, root, identities: [...known.values()] };
        }

        // Stop the root first, then every observed descendant. Re-snapshot
        // after stopping: any child forked during enumeration is found on the
        // next pass while its parent is already stopped.
        const ordered = [...known.values()].sort((left, right) => left.depth - right.depth);
        for (const identity of ordered) {
            const status = await signalPosixProcessIdentity(identity, 'SIGSTOP');
            if (status === 'DENIED' || status === 'UNKNOWN') {
                return { complete: false, root, identities: [...known.values()] };
            }
        }

        const verified = await capturePosixOwnedTree(rootIdentity);
        if (!verified.complete || !verified.root) {
            return { complete: false, root: verified.root || root, identities: [...known.values(), ...verified.identities] };
        }
        const newIdentities = verified.identities.filter(identity => !known.has(posixIdentityKey(identity)));
        for (const identity of verified.identities) {
            known.set(posixIdentityKey(identity), identity);
        }
        if (known.size > MAX_PROCESS_TREE_MEMBERS) {
            return { complete: false, root: verified.root, identities: [...known.values()] };
        }
        const allStopped = verified.identities.every(identity =>
            identity.state === 'T' || identity.state === 't' || identity.state === 'Z'
        );
        if (newIdentities.length === 0 && allStopped) {
            return { complete: true, root: verified.root, identities: [...known.values()] };
        }
    }
    return { complete: false, root, identities: [...known.values()] };
}

async function inspectPosixTreeRemainder(
    identities: PosixProcessIdentity[]
): Promise<{ complete: boolean; remaining: PosixProcessIdentity[] }> {
    const snapshot = await listLinuxProcessSnapshot();
    if (!snapshot.complete) return { complete: false, remaining: identities };
    const byPid = new Map(snapshot.processes.map(identity => [identity.pid, identity]));
    const remaining = identities.filter(identity => {
        const current = byPid.get(identity.pid);
        return Boolean(current && current.startTimeTicks === identity.startTimeTicks && current.state !== 'Z');
    });
    return { complete: true, remaining };
}

async function waitForPosixTreeGone(
    identities: PosixProcessIdentity[],
    timeoutMs: number
): Promise<{ complete: boolean; remaining: PosixProcessIdentity[] }> {
    const deadline = Date.now() + timeoutMs;
    let last = { complete: false, remaining: identities };
    do {
        last = await inspectPosixTreeRemainder(identities);
        if (last.complete && last.remaining.length === 0) return last;
        if (Date.now() >= deadline) break;
        await waitForDelay(25);
    } while (Date.now() < deadline);
    return last;
}

function posixRecovery(
    pid: number,
    root: PosixProcessIdentity | undefined,
    identities: PosixProcessIdentity[],
    enumerationComplete: boolean
): ProcessTreeRecovery {
    return {
        platform: 'posix',
        processGroupId: root?.processGroupId ?? pid,
        rootProcessId: pid,
        remainingProcessIds: [...new Set(identities.map(identity => identity.pid))],
        enumerationComplete,
        processIdentities: identities.map(identity => ({
            pid: identity.pid,
            startTimeTicks: identity.startTimeTicks,
            processGroupId: identity.processGroupId,
            sessionId: identity.sessionId
        })),
        retryable: true
    };
}

async function terminatePosixProcessTree(
    pid: number,
    startedAt: number,
    suppliedRootIdentity?: ProcessTreeRootIdentity
): Promise<ProcessTreeCleanupResult> {
    if (process.platform !== 'linux') {
        return {
            terminated: false,
            status: 'UNKNOWN',
            method: 'posix-descendant-enumeration-unavailable',
            durationMs: Date.now() - startedAt,
            fallbackPids: [],
            pending: true,
            recovery: posixRecovery(pid, undefined, [], false)
        };
    }

    const rootIdentity = suppliedRootIdentity || await capturePosixProcessIdentity(pid);
    if (!rootIdentity || rootIdentity.pid !== pid) {
        return {
            terminated: false,
            status: 'UNKNOWN',
            method: 'posix-root-identity-unavailable',
            durationMs: Date.now() - startedAt,
            fallbackPids: [],
            pending: true,
            recovery: posixRecovery(pid, undefined, [], false)
        };
    }

    const frozen = await freezePosixProcessTree(rootIdentity);
    const root = frozen.root;
    const identities = frozen.identities;
    if (!root || identities.length === 0) {
        return {
            terminated: false,
            status: 'UNKNOWN',
            method: 'posix-descendant-snapshot-incomplete',
            durationMs: Date.now() - startedAt,
            fallbackPids: [],
            pending: true,
            recovery: posixRecovery(pid, root, identities, false)
        };
    }

    const groupMembers = identities.filter(identity =>
        identity.processGroupId === root.processGroupId && identity.sessionId === root.sessionId
    );
    const escapedMembers = identities.filter(identity =>
        identity.processGroupId !== root.processGroupId || identity.sessionId !== root.sessionId
    );
    const fallbackPids = new Set<number>();

    const termGroup = await signalPosixProcessGroup(root.processGroupId, 'SIGTERM', groupMembers);
    termGroup.fallbackPids.forEach(value => fallbackPids.add(value));
    for (const identity of escapedMembers) {
        const status = await signalPosixProcessIdentity(identity, 'SIGTERM');
        if (status !== 'GONE') fallbackPids.add(identity.pid);
    }

    // Every captured process is stopped before signaling. SIGKILL is sent to
    // escaped sessions by stable PID/start-time identity and to the original
    // group while its leader identity is still owned by this invocation.
    for (const identity of escapedMembers) {
        const status = await signalPosixProcessIdentity(identity, 'SIGKILL');
        if (status !== 'GONE') fallbackPids.add(identity.pid);
    }
    const killGroup = await signalPosixProcessGroup(root.processGroupId, 'SIGKILL', groupMembers);
    killGroup.fallbackPids.forEach(value => fallbackPids.add(value));

    const verification = await waitForPosixTreeGone(identities, 1500);
    const terminated = frozen.complete && killGroup.snapshotComplete &&
        verification.complete && verification.remaining.length === 0;
    if (terminated) {
        return {
            terminated: true,
            status: 'TERMINATED',
            method: fallbackPids.size ? 'posix-descendant-pid-fallback' : 'posix-descendant-tree-kill',
            durationMs: Date.now() - startedAt,
            fallbackPids: [...fallbackPids],
            pending: false
        };
    }

    const remaining = verification.complete ? verification.remaining : identities;
    const recovery = posixRecovery(pid, root, remaining, frozen.complete && verification.complete);
    return {
        terminated: false,
        status: 'UNKNOWN',
        method: fallbackPids.size ? 'posix-descendant-pid-fallback-unconfirmed' : 'posix-descendant-tree-kill-unconfirmed',
        durationMs: Date.now() - startedAt,
        fallbackPids: [...fallbackPids],
        pending: true,
        recovery
    };
}
function windowsPowerShellPath(): string {
    const systemRoot = process.env.SystemRoot || 'C:\\Windows';
    return path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

async function killWindowsProcessTreeFallback(rootProcessId: number): Promise<{
    killedPids: number[];
    remainingPids: number[] | null;
}> {
    const script = [
        "$ErrorActionPreference='Stop'",
        `$rootProcessId=${rootProcessId}`,
        `$expectedParentProcessId=${process.pid}`,
        "$all=@(Get-CimInstance Win32_Process -ErrorAction Stop | Select-Object ProcessId,ParentProcessId)",
        "$rootEntry=@($all | Where-Object { [int]$_.ProcessId -eq $rootProcessId } | Select-Object -First 1)",
        "$rootOwned=($rootEntry.Count -gt 0 -and [int]$rootEntry[0].ParentProcessId -eq $expectedParentProcessId)",
        "$depth=@{}",
        "$depth[$rootProcessId]=0",
        "do {",
        "  $changed=$false",
        "  foreach($entry in $all) {",
        "    $processId=[int]$entry.ProcessId",
        "    $parentId=[int]$entry.ParentProcessId",
        "    if($depth.ContainsKey($parentId) -and -not $depth.ContainsKey($processId)) {",
        "      $depth[$processId]=$depth[$parentId]+1",
        "      $changed=$true",
        "    }",
        "  }",
        "} while($changed)",
        "$ordered=@($all | Where-Object { $depth.ContainsKey([int]$_.ProcessId) -and [int]$_.ProcessId -ne $rootProcessId } | Sort-Object { $depth[[int]$_.ProcessId] } -Descending | Select-Object -ExpandProperty ProcessId)",
        "if($ordered.Count -gt 512) { throw 'Process tree member limit exceeded' }",
        "$killed=@()",
        "if($rootOwned) { try { Stop-Process -Id $rootProcessId -Force -ErrorAction Stop; $killed += $rootProcessId } catch {} }",
        "foreach($processId in $ordered) {",
        "  try { Stop-Process -Id $processId -Force -ErrorAction Stop; $killed += $processId } catch {}",
        "}",
        "Start-Sleep -Milliseconds 100",
        "$current=@(Get-CimInstance Win32_Process -ErrorAction Stop | Select-Object ProcessId,ParentProcessId)",
        "$remaining=@($current | Where-Object { $depth.ContainsKey([int]$_.ProcessId) -and [int]$_.ProcessId -ne $rootProcessId } | Select-Object -ExpandProperty ProcessId)",
        "if($rootOwned -and @($current | Where-Object { [int]$_.ProcessId -eq $rootProcessId }).Count -gt 0) { $remaining += $rootProcessId }",
        "$result=[ordered]@{killed=$killed;remaining=$remaining}",
        "ConvertTo-Json -InputObject $result -Compress"
    ].join(String.fromCharCode(10));
    const result = await runBoundedCapture(
        windowsPowerShellPath(),
        ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
        6000
    );
    if (result.exitCode !== 0 || result.timedOut || result.truncated || result.errorCode) {
        return { killedPids: [], remainingPids: null };
    }
    try {
        const parsed = JSON.parse(result.stdout.trim());
        const killed = Array.isArray(parsed?.killed) ? parsed.killed : parsed?.killed ? [parsed.killed] : [];
        const remaining = Array.isArray(parsed?.remaining) ? parsed.remaining : parsed?.remaining ? [parsed.remaining] : [];
        return {
            killedPids: killed.map((value: unknown) => Number(value)).filter((value: number) => Number.isSafeInteger(value) && value > 0),
            remainingPids: remaining.map((value: unknown) => Number(value)).filter((value: number) => Number.isSafeInteger(value) && value > 0)
        };
    } catch {
        return { killedPids: [], remainingPids: null };
    }
}

async function killWindowsProcessTree(pid: number): Promise<number | null> {
    const systemRoot = process.env.SystemRoot || 'C:\\Windows';
    const taskkill = path.join(systemRoot, 'System32', 'taskkill.exe');
    return await new Promise(resolve => {
        let settled = false;
        let child: ReturnType<typeof spawn> | undefined;
        const finish = (code: number | null) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve(code);
        };
        const timer = setTimeout(() => {
            try { child?.kill('SIGKILL'); } catch {}
            finish(null);
        }, 1500);
        try {
            child = spawn(taskkill, ['/PID', String(pid), '/T', '/F'], {
                windowsHide: true,
                stdio: 'ignore'
            });
            child.once('error', () => finish(null));
            child.once('close', code => finish(Number.isInteger(code) ? code : null));
        } catch {
            finish(null);
        }
    });
}

async function terminateWindowsProcessTree(
    pid: number,
    closePromise: Promise<unknown>,
    processTreeKill?: ProcessTreeKill,
    rootIdentity?: ProcessTreeRootIdentity
): Promise<ProcessTreeCleanupResult> {
    const startedAt = Date.now();
    const taskkillExitCode = processTreeKill
        ? await processTreeKill(pid)
        : await killWindowsProcessTree(pid);
    // taskkill /T /F is the OS tree-scoped termination operation, not a root
    // PID kill. Require its success receipt and root close. If the first call
    // times out or returns nonzero, retry the same tree-scoped operation once
    // before using the bounded exact-descendant fallback.
    if (taskkillExitCode === 0 && await waitForCloseWithin(closePromise, 500)) {
        return {
            terminated: true,
            status: 'TERMINATED',
            method: 'taskkill-tree',
            durationMs: Date.now() - startedAt,
            fallbackPids: [],
            pending: false
        };
    }
    const retryExitCode = processTreeKill
        ? await processTreeKill(pid)
        : await killWindowsProcessTree(pid);
    if (retryExitCode === 0 && await waitForCloseWithin(closePromise, 500)) {
        return {
            terminated: true,
            status: 'TERMINATED',
            method: 'taskkill-tree-retry',
            durationMs: Date.now() - startedAt,
            fallbackPids: [],
            pending: false
        };
    }
    const fallback = await killWindowsProcessTreeFallback(pid);
    const fallbackPids = fallback.killedPids;
    const closed = await waitForCloseWithin(closePromise, 500);
    const remainingPids = fallback.remainingPids ?? [pid];
    const terminated = Boolean(closed && fallback.remainingPids && fallback.remainingPids.length === 0);
    if (terminated) {
        return {
            terminated: true,
            status: 'TERMINATED',
            method: taskkillExitCode === 0 && fallbackPids.length === 0
                ? 'taskkill-tree'
                : 'windows-descendant-fallback',
            durationMs: Date.now() - startedAt,
            fallbackPids,
            pending: false
        };
    }

    const recovery: ProcessTreeRecovery = {
        platform: 'win32',
        rootProcessId: pid,
        remainingProcessIds: remainingPids,
        enumerationComplete: fallback.remainingPids !== null,
        retryable: true
    };
    return {
        terminated: false,
        status: 'UNKNOWN',
        method: 'windows-descendant-fallback-unconfirmed',
        durationMs: Date.now() - startedAt,
        fallbackPids,
        pending: true,
        recovery
    };
}

/**
 * Terminate only the process tree rooted at the shell process started for this
 * invocation. POSIX uses the detached process group; Windows verifies taskkill
 * against the root PID and falls back to exact descendant PIDs when needed.
 */
export async function terminateShellProcessTree(
    child: ReturnType<typeof spawn>,
    closePromise: Promise<unknown>,
    processTreeKill?: ProcessTreeKill,
    rootIdentity?: ProcessTreeRootIdentity
): Promise<ProcessTreeCleanupResult> {
    const startedAt = Date.now();
    const pid = child.pid;
    if (!pid) {
        try { child.kill('SIGKILL'); } catch {}
        await waitForCloseWithin(closePromise, 500);
        return {
            terminated: false,
            status: 'UNKNOWN',
            method: 'missing-root-pid',
            durationMs: Date.now() - startedAt,
            fallbackPids: [],
            pending: true,
            recovery: {
                platform: process.platform === 'win32' ? 'win32' : 'posix',
                rootProcessId: 0,
                remainingProcessIds: [],
                enumerationComplete: false,
                retryable: true
            }
        };
    }
    if (process.platform === 'win32') {
        return await terminateWindowsProcessTree(pid, closePromise, processTreeKill);
    }
    return await terminatePosixProcessTree(pid, startedAt, rootIdentity);
}
