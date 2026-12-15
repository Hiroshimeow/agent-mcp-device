import type { Agent } from 'http';
import { randomUUID } from 'crypto';
import os from 'os';
import type tls from 'tls';
import WebSocket from 'ws';

import { GatewayDeviceIdentity } from './gateway-identity.js';
import {
    DEVICE_INNER_TLS_SUBPROTOCOL,
    createClientInnerTls,
    createJsonFrameParser,
    encodeJsonFrame,
    exportDeviceAuthKeyingMaterial
} from './gateway-secure-transport.js';
import { gatewayCapabilities, GatewayToolAdapter } from './gateway-tool-adapter.js';
import { gatewaySocketUrl } from './gateway-url-policy.js';
import { VERSION } from '../version.js';

const PROTOCOL_VERSION = 1;
const PROTOCOL_VERSION_V2 = 2;
const HEARTBEAT_MS = 20_000;
const MAX_OUTBOUND_MESSAGE_BYTES = 56 * 1024;

export function reconnectDelayMs(attempt: number, random: () => number = Math.random): number {
    const boundedAttempt = Math.max(0, Math.min(5, Math.floor(attempt)));
    const base = Math.min(30_000, 1000 * 2 ** boundedAttempt);
    const jitter = 0.8 + Math.max(0, Math.min(1, Number(random()) || 0)) * 0.4;
    return Math.max(100, Math.min(30_000, Math.round(base * jitter)));
}

const RETRYABLE_SOCKET_ERROR_CODES = new Set([
    'ECONNABORTED', 'ECONNREFUSED', 'ECONNRESET', 'EPIPE', 'ETIMEDOUT',
    'ENETDOWN', 'ENETUNREACH', 'EHOSTDOWN', 'EHOSTUNREACH',
    'EAI_AGAIN', 'EAI_FAIL', 'ENOTFOUND', 'EADDRNOTAVAIL', 'GATEWAY_STALE_EPOCH'
]);
const RETRYABLE_CLOSE_CODES = new Set([1001, 1006, 1011, 1012, 1013, 1014]);

export function isRetryableGatewayConnectionError(error: unknown): boolean {
    const value = error as { code?: unknown; statusCode?: unknown; status?: unknown; closeCode?: unknown; message?: unknown } | null;
    if (!value) return false;
    const code = String(value.code || '').toUpperCase();
    if (RETRYABLE_SOCKET_ERROR_CODES.has(code)) return true;
    if (RETRYABLE_CLOSE_CODES.has(Number(value.closeCode))) return true;

    const message = String(value.message || '');
    const statusMatch = message.match(/(?:unexpected server response|HTTP(?: status)?)\s*:?\s*(\d{3})/i);
    const status = Number(value.statusCode || value.status || statusMatch?.[1] || 0);
    if (status === 429 || (status >= 500 && status <= 599 && ![501, 505].includes(status))) return true;
    return /Gateway socket is not open/i.test(message);
}

export type GatewayUpdateRequestOutcome =
    { mode: 'detached'; handoff: () => Promise<void> };

export interface GatewayConnectionRetryStatus {
    /** Consecutive retry number for this GatewayChannel start/reconnect cycle (1-based). */
    attempt: number;
    /** Delay before the next connection attempt, bounded by reconnectDelayMs. */
    delayMs: number;
    /** Stable error code only; raw server messages and credentials are not exposed. */
    errorCode: string;
}

export interface GatewayStatusCallbackContext {
    /** Monotonic local generation for the socket that produced this status. */
    generation: number;
    /** Re-check immediately before committing asynchronous status side effects. */
    isCurrent: () => boolean;
}

interface GatewayConnectionContext {
    generation: number;
    socket: WebSocket;
    protocolVersion: number;
    secureSocket?: tls.TLSSocket;
    authMode: 'reconnect' | 'enroll' | 'pair';
    authenticatedDeviceId?: string;
    connectionEpoch?: string | number;
    readyResolve?: () => void;
    readyReject?: (error: Error) => void;
    lastFailure?: Error;
    accountLogoutResolve?: (payload: any) => void;
    accountLogoutReject?: (error: Error) => void;
    updateInFlight?: string;
    pendingHeartbeatId?: string;
    lastHeartbeatAckAt?: number;
    heartbeatAckSupported?: boolean;
    heartbeatDeadline?: NodeJS.Timeout;
}

export interface GatewayChannelOptions {
    gatewayUrl: string;
    /** Called synchronously for each retryable cold-start or reconnect failure. */
    onConnectionRetry?: (status: GatewayConnectionRetryStatus) => void;
    enrollmentToken?: string;
    pairingGrant?: string;
    identity?: GatewayDeviceIdentity;
    proxyAgent?: Agent;
    securityProtocolFloor?: number;
    appCaPem?: string;
    /** Maximum time to complete the WebSocket authentication handshake. */
    connectTimeoutMs?: number;
    /** Experimental and disabled by default until isolated end-to-end acceptance. */
    enableHeartbeatWatchdog?: boolean;
    heartbeatAckTimeoutMs?: number;
    adapter: Pick<GatewayToolAdapter, 'call'>;
    /** Healthy current capabilities, including optional extensions. */
    capabilities?: () => string[];
    runtimeState?: () => {
        runtime_ready: boolean;
        runtime_reason: string | null;
        execution_runtime_generation: string | null;
    };
    agentVersion?: string;
    /** Async status handlers must re-check isCurrent after awaits and guard their persisted writes with it. */
    onStatus?: (payload: any, context: GatewayStatusCallbackContext) => void | Promise<void>;
    onUpdateRequest?: (
        targetVersion: string,
        context: { requestId: string }
    ) => GatewayUpdateRequestOutcome | Promise<GatewayUpdateRequestOutcome>;
}

export class GatewayDeviceChannel {
    private socket?: WebSocket;
    private heartbeat?: NodeJS.Timeout;
    private shuttingDown = false;
    private identity: GatewayDeviceIdentity;
    private connectionGeneration = 0;
    private connectionContext?: GatewayConnectionContext;
    private reconnectTimer?: NodeJS.Timeout;
    private retryWaitTimer?: NodeJS.Timeout;
    private retryWaitResolve?: () => void;
    private startPromise?: Promise<void>;
    private startLoopActive = false;
    private reconnectAttempt = 0;
    private authenticatedDeviceId?: string;
    private connectionEpoch?: string | number;
    private messageQueue: Promise<void> = Promise.resolve();
    private protocolVersion = PROTOCOL_VERSION;
    private secureSocket?: tls.TLSSocket;
    private lastAdvertisedCapabilities?: string;

    constructor(private options: GatewayChannelOptions) {
        this.identity = options.identity || new GatewayDeviceIdentity();
    }

    private isCurrentConnection(connection: GatewayConnectionContext): boolean {
        if (this.connectionContext !== connection || this.connectionGeneration !== connection.generation ||
            this.socket !== connection.socket) return false;
        if (connection.protocolVersion === PROTOCOL_VERSION_V2) {
            return connection.secureSocket
                ? this.secureSocket === connection.secureSocket
                : this.secureSocket === undefined;
        }
        return true;
    }

    private isActiveConnection(connection: GatewayConnectionContext): boolean {
        return this.isCurrentConnection(connection) &&
            connection.socket.readyState !== WebSocket.CLOSING &&
            connection.socket.readyState !== WebSocket.CLOSED;
    }

    private statusCallbackContext(connection: GatewayConnectionContext): GatewayStatusCallbackContext {
        return {
            generation: connection.generation,
            isCurrent: () => this.isActiveConnection(connection)
        };
    }

    private retireConnection(connection: GatewayConnectionContext): boolean {
        if (!this.isCurrentConnection(connection)) return false;
        this.clearHeartbeatDeadline(connection);
        this.connectionGeneration += 1;
        this.connectionContext = undefined;
        this.socket = undefined;
        this.secureSocket = undefined;
        this.authenticatedDeviceId = undefined;
        this.connectionEpoch = undefined;
        this.lastAdvertisedCapabilities = undefined;
        connection.readyResolve = undefined;
        connection.readyReject = undefined;
        connection.accountLogoutResolve = undefined;
        connection.accountLogoutReject?.(new Error('Gateway connection closed before account logout completed.'));
        connection.accountLogoutReject = undefined;
        this.stopHeartbeat();
        return true;
    }

    private currentCapabilities(): string[] {
        try {
            const supplied = this.options.capabilities?.() ?? gatewayCapabilities();
            return [...new Set(supplied.filter(value => typeof value === 'string' && value.length > 0 && value.length <= 128))];
        } catch {
            // Extension metadata must not take ordinary Device execution offline.
            return gatewayCapabilities();
        }
    }

    private capabilityPayload() {
        const capabilities = this.currentCapabilities();
        this.lastAdvertisedCapabilities = JSON.stringify(capabilities);
        return { capabilities, context_version: capabilities.includes('local_status') ? 1 : undefined };
    }

    /** Uses the existing authenticated v11 capability_sync frame. No reconnect. */
    updateCapabilities(connection = this.connectionContext): boolean {
        if (!connection || !this.isCurrentConnection(connection) ||
            !connection.authenticatedDeviceId || connection.connectionEpoch === undefined ||
            connection.socket.readyState !== WebSocket.OPEN) return false;
        const capabilities = this.currentCapabilities();
        const serialized = JSON.stringify(capabilities);
        if (serialized === this.lastAdvertisedCapabilities) return false;
        try {
            this.send({
                protocol_version: connection.protocolVersion,
                type: 'capability_sync',
                device_id: connection.authenticatedDeviceId,
                connection_epoch: connection.connectionEpoch,
                timestamp: Date.now(),
                payload: {
                    capabilities,
                    agent_version: this.options.agentVersion || 'mcp-device-1',
                    package_version: VERSION
                }
            }, connection);
            this.lastAdvertisedCapabilities = serialized;
            return true;
        } catch {
            // A reconnect will advertise the current getter in its normal hello.
            return false;
        }
    }

    private runtimePayload(): Record<string, unknown> {
        if (!this.options.runtimeState) return {};
        const state = this.options.runtimeState();
        const ready = state?.runtime_ready === true;
        const reason = ready ? null : String(state?.runtime_reason || 'LOCAL_EXECUTION_ENGINE_UNAVAILABLE').slice(0, 96);
        const generation = String(state?.execution_runtime_generation || '').trim().slice(0, 128) || null;
        return {
            runtime_ready: ready,
            runtime_reason: reason,
            execution_runtime_generation: generation
        };
    }

    start(): Promise<void> {
        if (this.startPromise) return this.startPromise;
        if (this.shuttingDown) return Promise.resolve();
        const existing = this.connectionContext;
        if (existing && this.isActiveConnection(existing) &&
            existing.socket.readyState === WebSocket.OPEN && existing.authenticatedDeviceId) {
            return Promise.resolve();
        }

        this.startLoopActive = true;
        const running = this.startWithRetry();
        const tracked = running.finally(() => {
            if (this.startPromise === tracked) this.startPromise = undefined;
            this.startLoopActive = false;
        });
        this.startPromise = tracked;
        return tracked;
    }

    /**
     * This is a long-running daemon connection owner: retry transient failures
     * until stop(), rather than exiting during a temporary Gateway outage.
     * Each handshake has a finite timeout and reconnectDelayMs caps each wait
     * at 30 seconds. Every retry is observable through a bounded status event
     * and a credential-free warning log.
     */
    private async startWithRetry(): Promise<void> {
        let attempt = 0;
        while (!this.shuttingDown) {
            try {
                await this.connectOnce();
                return;
            } catch (error) {
                if (this.shuttingDown) return;
                if (!isRetryableGatewayConnectionError(error)) throw error;
                const delayMs = reconnectDelayMs(attempt);
                const errorCode = String((error as { code?: unknown })?.code || 'GATEWAY_CONNECTION_FAILED').slice(0, 64);
                const status: GatewayConnectionRetryStatus = {
                    attempt: attempt + 1,
                    delayMs,
                    errorCode
                };
                try {
                    this.options.onConnectionRetry?.(status);
                } catch {
                    // An observer must never become a second failure source for the connection owner.
                }
                console.warn(
                    `[mcp-device] Gateway connection failed; retrying in ${delayMs}ms`,
                    { attempt: status.attempt, errorCode }
                );
                await this.waitForRetry(delayMs);
                attempt += 1;
            }
        }
    }

    private waitForRetry(delayMs: number): Promise<void> {
        if (this.shuttingDown) return Promise.resolve();
        return new Promise(resolve => {
            this.retryWaitResolve = resolve;
            this.retryWaitTimer = setTimeout(() => {
                this.retryWaitTimer = undefined;
                this.retryWaitResolve = undefined;
                resolve();
            }, delayMs);
        });
    }

    private async connectOnce(): Promise<void> {
        const generation = ++this.connectionGeneration;
        this.connectionContext = undefined;
        this.socket = undefined;
        this.secureSocket = undefined;
        this.authenticatedDeviceId = undefined;
        this.connectionEpoch = undefined;
        this.lastAdvertisedCapabilities = undefined;
        this.messageQueue = Promise.resolve();

        const record = await this.identity.loadOrCreate();
        if (this.shuttingDown || generation !== this.connectionGeneration) return;
        this.protocolVersion = Number(this.options.securityProtocolFloor || 1) >= 2 ? PROTOCOL_VERSION_V2 : PROTOCOL_VERSION;
        if (this.protocolVersion === PROTOCOL_VERSION_V2 && !String(this.options.appCaPem || '').trim()) {
            throw new Error('Protocol v2 requires a provisioned gateway application CA.');
        }
        const credential = this.options.pairingGrant || (!record.enrolled ? this.options.enrollmentToken : undefined);
        const webSocketOptions = this.options.proxyAgent ? { agent: this.options.proxyAgent } : {};
        const socket = this.protocolVersion === PROTOCOL_VERSION_V2
            ? new WebSocket(gatewaySocketUrl(this.options.gatewayUrl), DEVICE_INNER_TLS_SUBPROTOCOL, webSocketOptions)
            : new WebSocket(gatewaySocketUrl(this.options.gatewayUrl), {
                ...(credential ? { headers: { authorization: `Bearer ${credential}` } } : {}),
                ...webSocketOptions
            });
        const connection: GatewayConnectionContext = {
            generation,
            socket,
            protocolVersion: this.protocolVersion,
            authMode: 'reconnect'
        };
        this.connectionContext = connection;
        this.socket = socket;
        const ready = new Promise<void>((resolve, reject) => {
            connection.readyResolve = resolve;
            connection.readyReject = reject;
        });
        const connectTimeoutMs = Math.max(100, Math.min(60_000, Number(this.options.connectTimeoutMs || 15_000)));
        const connectTimeout = setTimeout(() => {
            const error = Object.assign(new Error(`Gateway connection/authentication timed out after ${connectTimeoutMs}ms`), {
                code: 'ETIMEDOUT'
            });
            this.fail(error, connection);
        }, connectTimeoutMs);

        if (connection.protocolVersion === PROTOCOL_VERSION_V2) {
            socket.once('open', () => {
                if (this.isCurrentConnection(connection)) {
                    this.startV2Transport(connection).catch(error => {
                        if (this.isCurrentConnection(connection)) this.fail(error, connection);
                    });
                }
            });
        } else {
            socket.once('open', () => {
                if (this.isCurrentConnection(connection)) {
                    this.sendHello(connection).catch(error => {
                        if (this.isCurrentConnection(connection)) this.fail(error, connection);
                    });
                }
            });
            socket.on('message', raw => {
                if (!this.isActiveConnection(connection)) return;
                this.messageQueue = this.messageQueue
                    .then(() => this.isActiveConnection(connection)
                        ? this.handleMessage(raw.toString(), connection)
                        : undefined)
                    .catch(error => {
                        if (this.isActiveConnection(connection)) this.fail(error, connection);
                    });
            });
        }
        socket.once('error', error => {
            if (this.isCurrentConnection(connection)) this.fail(error, connection);
        });
        socket.once('close', (code, reason) => {
            if (!this.isCurrentConnection(connection)) return;
            this.stopHeartbeat();
            const reasonText = reason.toString();
            const forgotten = (code === 4003 && /(?:unknown or revoked device|revoked device|device revoked)/i.test(reasonText)) || code === 4004;
            const closeError: Error & { code?: string; closeCode?: number } = new Error(`Gateway connection closed (${code}): ${reasonText}`);
            closeError.closeCode = code;
            if (forgotten) closeError.code = 'DEVICE_FORGOTTEN';
            else if (code === 4003 || code === 4000 || code === 4002) closeError.code = 'GATEWAY_AUTH_REJECTED';
            // 4001 means this identity was replaced by another connection. Retrying
            // can create two competing channel owners, so it is deliberately terminal.
            else if (code === 4001) closeError.code = 'GATEWAY_CONNECTION_REPLACED';
            const error = connection.lastFailure || closeError;
            connection.lastFailure = undefined;
            if (!this.shuttingDown && connection.readyReject) {
                this.fail(error, connection);
                return;
            }
            const shouldReconnect = !this.shuttingDown &&
                (!this.startLoopActive || Boolean(connection.authenticatedDeviceId)) &&
                isRetryableGatewayConnectionError(error);
            if (this.retireConnection(connection) && shouldReconnect) {
                this.scheduleReconnect(this.connectionGeneration);
            }
        });
        try {
            await ready;
        } finally {
            clearTimeout(connectTimeout);
        }
    }

    private async startV2Transport(connection: GatewayConnectionContext): Promise<void> {
        const socket = connection.socket;
        if (!this.isCurrentConnection(connection) || socket.readyState !== WebSocket.OPEN) return;
        if (socket.protocol !== DEVICE_INNER_TLS_SUBPROTOCOL) {
            throw new Error('Gateway did not negotiate the required v2 inner TLS subprotocol.');
        }
        const url = new URL(gatewaySocketUrl(this.options.gatewayUrl));
        const secure = createClientInnerTls(socket, {
            ca: String(this.options.appCaPem || ''),
            servername: url.hostname
        });
        connection.secureSocket = secure;
        this.secureSocket = secure;
        const parser = createJsonFrameParser({
            onMessage: message => {
                if (!this.isActiveConnection(connection)) return;
                this.messageQueue = this.messageQueue
                    .then(() => this.isActiveConnection(connection)
                        ? this.handleMessage(message, connection)
                        : undefined)
                    .catch(error => {
                        if (this.isActiveConnection(connection)) this.fail(error, connection);
                    });
            }
        });
        secure.on('data', chunk => {
            if (!this.isActiveConnection(connection)) return;
            try { parser.push(chunk); }
            catch (error: any) {
                if (this.isActiveConnection(connection)) {
                    this.fail(error instanceof Error ? error : new Error(String(error)), connection);
                }
            }
        });
        secure.once('error', error => {
            if (this.isCurrentConnection(connection)) this.fail(error, connection);
        });
        await new Promise<void>((resolve, reject) => {
            secure.once('secureConnect', resolve);
            secure.once('error', reject);
        });
        if (!this.isActiveConnection(connection)) return;
        await this.sendHelloV2(connection);
    }

    async stop(): Promise<void> {
        this.shuttingDown = true;
        this.stopHeartbeat();
        if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
        this.reconnectTimer = undefined;
        if (this.retryWaitTimer) clearTimeout(this.retryWaitTimer);
        this.retryWaitTimer = undefined;
        const resolveRetry = this.retryWaitResolve;
        this.retryWaitResolve = undefined;
        resolveRetry?.();

        const connection = this.connectionContext;
        if (connection) this.clearHeartbeatDeadline(connection);
        this.connectionGeneration += 1;
        this.connectionContext = undefined;
        const rejectReady = connection?.readyReject;
        if (connection) {
            connection.readyResolve = undefined;
            connection.readyReject = undefined;
            connection.accountLogoutResolve = undefined;
            connection.accountLogoutReject?.(new Error('Gateway channel stopped during account logout.'));
            connection.accountLogoutReject = undefined;
        }
        rejectReady?.(Object.assign(new Error('Gateway channel stopped during connection startup'), {
            code: 'GATEWAY_CHANNEL_STOPPED'
        }));

        const secure = connection?.secureSocket || this.secureSocket;
        this.secureSocket = undefined;
        if (secure && !secure.destroyed) secure.destroy();
        const socket = connection?.socket || this.socket;
        this.socket = undefined;
        this.authenticatedDeviceId = undefined;
        this.connectionEpoch = undefined;
        if (!socket || socket.readyState === WebSocket.CLOSED) return;
        await new Promise<void>(resolve => {
            const timer = setTimeout(() => {
                try { socket.terminate(); } catch {}
                resolve();
            }, 1500);
            socket.once('close', () => {
                clearTimeout(timer);
                resolve();
            });
            socket.close(1000, 'device shutdown');
        });
    }

    private async sendHello(connection: GatewayConnectionContext): Promise<void> {
        const record = await this.identity.loadOrCreate();
        if (!this.isActiveConnection(connection)) return;
        const pairing = record.enrolled && Boolean(this.options.pairingGrant);
        const enrolling = !record.enrolled && Boolean(this.options.pairingGrant || this.options.enrollmentToken);
        this.send({
            protocol_version: connection.protocolVersion,
            type: pairing ? 'pair_hello' : enrolling ? 'enroll_hello' : 'auth_hello',
            device_id: record.deviceId,
            timestamp: Date.now(),
            payload: {
                agent_version: this.options.agentVersion || 'mcp-device-1',
                package_version: VERSION,
                hostname: os.hostname(),
                platform: process.platform,
                arch: process.arch,
                path_style: process.platform === 'win32' ? 'windows' : 'posix',
                ...this.capabilityPayload(),
                ...this.runtimePayload(),
                ...(enrolling || pairing ? { public_key_pem: record.publicKeyPem } : {})
            }
        }, connection);
    }

    private async sendHelloV2(connection: GatewayConnectionContext): Promise<void> {
        const record = await this.identity.loadOrCreate();
        if (!this.isActiveConnection(connection)) return;
        const pairing = record.enrolled && Boolean(this.options.pairingGrant);
        const enrolling = !record.enrolled && Boolean(this.options.pairingGrant || this.options.enrollmentToken);
        connection.authMode = pairing ? 'pair' : enrolling ? 'enroll' : 'reconnect';
        const grant = pairing || enrolling ? String(this.options.pairingGrant || this.options.enrollmentToken || '') : '';
        this.send({
            protocol_version: connection.protocolVersion,
            type: pairing ? 'pair_hello' : enrolling ? 'enroll_hello' : 'auth_hello',
            device_id: record.deviceId,
            timestamp: Date.now(),
            payload: {
                agent_version: this.options.agentVersion || 'mcp-device-1',
                package_version: VERSION,
                hostname: os.hostname(),
                platform: process.platform,
                arch: process.arch,
                path_style: process.platform === 'win32' ? 'windows' : 'posix',
                ...this.capabilityPayload(),
                ...this.runtimePayload(),
                ...(pairing || enrolling ? { public_key_pem: record.publicKeyPem, enrollment_grant: grant } : {})
            }
        }, connection);
    }

    private async handleMessage(raw: string | any, connection: GatewayConnectionContext): Promise<void> {
        if (!this.isActiveConnection(connection)) return;
        const message = typeof raw === 'string' ? JSON.parse(raw) : raw;
        if (message?.protocol_version !== connection.protocolVersion) throw new Error('Unsupported gateway protocol version');

        let identityRecord: Awaited<ReturnType<GatewayDeviceIdentity['loadOrCreate']>> | undefined;
        if (['auth_challenge', 'auth_ok', 'tool_call', 'device_update'].includes(String(message?.type || ''))) {
            identityRecord = await this.identity.loadOrCreate();
            if (!this.isActiveConnection(connection)) return;
            if (String(message?.device_id || '') !== identityRecord.deviceId) throw new Error('Gateway message device_id mismatch');
        }

        if (message.type === 'auth_challenge') {
            const nonce = String(message.payload?.nonce || '');
            if (!nonce) throw new Error('Gateway authentication challenge is missing a nonce');
            const record = identityRecord || await this.identity.loadOrCreate();
            if (!this.isActiveConnection(connection)) return;

            if (connection.protocolVersion === PROTOCOL_VERSION_V2) {
                const mode = String(message.payload?.mode || '');
                if (mode !== connection.authMode) throw new Error('Gateway authentication challenge mode mismatch');
                const nonceBytes = Buffer.from(nonce, 'base64url');
                if (nonceBytes.length !== 32) throw new Error('Gateway v2 authentication challenge nonce must be exactly 32 bytes');
                const secure = connection.secureSocket;
                if (!secure || secure.destroyed) throw new Error('Gateway v2 inner TLS socket is unavailable');
                const exporter = exportDeviceAuthKeyingMaterial(secure, record.deviceId, connection.authMode);
                const grant = connection.authMode === 'reconnect' ? null : String(this.options.pairingGrant || this.options.enrollmentToken || '');
                const signature = await this.identity.signChallengeV2({
                    mode: connection.authMode,
                    nonce: nonceBytes,
                    exporter,
                    grant
                });
                if (!this.isActiveConnection(connection)) return;
                this.send({
                    protocol_version: connection.protocolVersion,
                    type: 'auth_response',
                    device_id: record.deviceId,
                    timestamp: Date.now(),
                    payload: { signature }
                }, connection);
                return;
            }

            const signature = await this.identity.signChallenge(nonce);
            if (!this.isActiveConnection(connection)) return;
            this.send({
                protocol_version: connection.protocolVersion,
                type: 'auth_response',
                device_id: record.deviceId,
                timestamp: Date.now(),
                payload: { signature }
            }, connection);
            return;
        }

        if (message.type === 'auth_ok') {
            if (message.connection_epoch === undefined || message.connection_epoch === null ||
                String(message.connection_epoch).trim() === '') {
                throw new Error('Gateway auth_ok is missing connection_epoch');
            }
            const record = identityRecord || await this.identity.loadOrCreate();
            if (!this.isActiveConnection(connection)) return;
            await this.identity.markEnrolled();
            if (!this.isActiveConnection(connection)) return;

            connection.authenticatedDeviceId = record.deviceId;
            connection.connectionEpoch = message.connection_epoch;
            connection.heartbeatAckSupported = message.payload?.heartbeat_ack_supported === true;
            this.authenticatedDeviceId = record.deviceId;
            this.connectionEpoch = message.connection_epoch;
            this.options.pairingGrant = undefined;

            if (this.options.onStatus && message.payload) {
                await this.options.onStatus(message.payload, this.statusCallbackContext(connection));
                if (!this.isActiveConnection(connection)) return;
            }
            if (!this.isActiveConnection(connection)) return;
            this.updateCapabilities(connection);
            this.startHeartbeat(connection);
            this.reconnectAttempt = 0;
            connection.readyResolve?.();
            connection.readyResolve = undefined;
            connection.readyReject = undefined;
            return;
        }

        if (message.type === 'heartbeat_ack') {
            if (!this.isActiveConnection(connection) || connection.connectionEpoch === undefined ||
                !connection.authenticatedDeviceId || message.device_id !== connection.authenticatedDeviceId ||
                String(message.connection_epoch) !== String(connection.connectionEpoch) ||
                !connection.pendingHeartbeatId || message.payload?.heartbeat_id !== connection.pendingHeartbeatId) return;
            connection.pendingHeartbeatId = undefined;
            connection.lastHeartbeatAckAt = Date.now();
            this.clearHeartbeatDeadline(connection);
            return;
        }

        if (message.type === 'status_snapshot') {
            if (!this.isActiveConnection(connection) ||
                connection.connectionEpoch === undefined || connection.authenticatedDeviceId === undefined) return;
            if (String(message.connection_epoch) !== String(connection.connectionEpoch)) return;
            if (this.options.onStatus && message.payload) {
                await this.options.onStatus(message.payload, this.statusCallbackContext(connection));
                if (!this.isActiveConnection(connection)) return;
            }
            if (message.payload?.account?.connected === false && connection.accountLogoutResolve) {
                connection.accountLogoutResolve(message.payload);
                connection.accountLogoutResolve = undefined;
                connection.accountLogoutReject = undefined;
            }
            return;
        }

        if (message.type === 'device_update') {
            if (connection.connectionEpoch === undefined || connection.authenticatedDeviceId === undefined) {
                throw new Error('Gateway device_update arrived before authentication');
            }
            if (String(message.connection_epoch) !== String(connection.connectionEpoch)) {
                throw Object.assign(new Error('Gateway device_update connection_epoch mismatch'), { code: 'GATEWAY_STALE_EPOCH' });
            }
            void this.handleUpdateRequest(message, connection);
            return;
        }

        if (message.type !== 'tool_call') return;
        if (connection.connectionEpoch === undefined || connection.authenticatedDeviceId === undefined) {
            throw new Error('Gateway tool_call arrived before authentication');
        }
        if (String(message.connection_epoch) !== String(connection.connectionEpoch)) {
            throw Object.assign(new Error('Gateway tool_call connection_epoch mismatch'), { code: 'GATEWAY_STALE_EPOCH' });
        }
        this.dispatchToolCall(message, connection);
    }

    async logoutAccount(timeoutMs = 5000): Promise<any> {
        const connection = this.connectionContext;
        if (!connection || !this.isCurrentConnection(connection) ||
            connection.socket.readyState !== WebSocket.OPEN ||
            connection.connectionEpoch === undefined || !connection.authenticatedDeviceId) {
            throw new Error('Gateway device is not authenticated.');
        }
        if (connection.accountLogoutResolve) throw new Error('Account logout is already pending.');
        const result = new Promise<any>((resolve, reject) => {
            connection.accountLogoutResolve = resolve;
            connection.accountLogoutReject = reject;
        });
        this.send({
            protocol_version: connection.protocolVersion,
            type: 'account_logout',
            device_id: connection.authenticatedDeviceId,
            connection_epoch: connection.connectionEpoch,
            timestamp: Date.now(),
            payload: {}
        }, connection);
        const timer = setTimeout(() => {
            if (!connection.accountLogoutReject) return;
            const reject = connection.accountLogoutReject;
            connection.accountLogoutResolve = undefined;
            connection.accountLogoutReject = undefined;
            reject(new Error('Timed out waiting for account logout status.'));
        }, timeoutMs);
        try { return await result; }
        finally { clearTimeout(timer); }
    }

    private updateStatusMessage(
        requestId: string,
        targetVersion: string,
        state: 'accepted' | 'failed',
        extra: any = {},
        connection = this.connectionContext
    ): any {
        if (!connection || !this.isCurrentConnection(connection) ||
            connection.connectionEpoch === undefined || !connection.authenticatedDeviceId) {
            throw new Error('Gateway update status cannot be sent before authentication.');
        }
        return {
            protocol_version: connection.protocolVersion,
            type: 'device_update_status',
            request_id: requestId,
            device_id: connection.authenticatedDeviceId,
            connection_epoch: connection.connectionEpoch,
            timestamp: Date.now(),
            payload: { state, target_version: targetVersion, package_version: VERSION, ...extra }
        };
    }

    private sendUpdateStatus(
        requestId: string,
        targetVersion: string,
        state: 'accepted' | 'failed',
        extra: any = {},
        connection = this.connectionContext
    ): void {
        try {
            this.send(this.updateStatusMessage(requestId, targetVersion, state, extra, connection), connection);
        } catch {
            // Best-effort path used only when the socket may already be closing.
        }
    }

    private async sendUpdateStatusFlushed(
        requestId: string,
        targetVersion: string,
        state: 'accepted' | 'failed',
        extra: any = {},
        connection = this.connectionContext
    ): Promise<void> {
        await this.sendFlushed(this.updateStatusMessage(requestId, targetVersion, state, extra, connection), connection);
    }

    async reportUpdateFailure(
        requestId: string,
        targetVersion: string,
        code: string,
        message: string
    ): Promise<void> {
        // Failed update state is retired only after this awaited send succeeds.
        await this.sendUpdateStatusFlushed(requestId, targetVersion, 'failed', {
            code: String(code || 'DEVICE_UPDATE_FAILED').slice(0, 64),
            message: String(message || 'Device update failed.').slice(0, 240)
        });
    }

    private async handleUpdateRequest(message: any, connection: GatewayConnectionContext): Promise<void> {
        if (!this.isActiveConnection(connection) ||
            connection.connectionEpoch === undefined || !connection.authenticatedDeviceId) return;
        const requestId = String(message.request_id || '').trim();
        const targetVersion = String(message.payload?.target_version || '').trim();

        if (!requestId || !/^\d+\.\d+\.\d+$/.test(targetVersion) || typeof this.options.onUpdateRequest !== 'function') {
            this.sendUpdateStatus(requestId, targetVersion, 'failed', {
                code: 'DEVICE_UPDATE_UNSUPPORTED',
                message: 'Device update request is unsupported or invalid.'
            }, connection);
            return;
        }

        if (connection.updateInFlight) {
            if (connection.updateInFlight !== requestId) {
                this.sendUpdateStatus(requestId, targetVersion, 'failed', {
                    code: 'DEVICE_UPDATE_IN_PROGRESS',
                    message: 'Another MCP Device update is already in progress.'
                }, connection);
            }
            return;
        }

        connection.updateInFlight = requestId;
        try {
            // Pre-stage and verify the target before acknowledging the update.
            // If this throws, the currently running device stays healthy.
            const outcome = await this.options.onUpdateRequest(targetVersion, { requestId });
            if (!this.isActiveConnection(connection)) return;
            if (!outcome || outcome.mode !== 'detached') {
                throw Object.assign(
                    new Error('Device update handler did not provide a detached handoff.'),
                    { code: 'DEVICE_UPDATE_INVALID_HANDOFF' }
                );
            }

            // Do not tear down the socket until the gateway has accepted
            // the frame into the transport write path.
            await this.sendUpdateStatusFlushed(requestId, targetVersion, 'accepted', {}, connection);
            if (!this.isActiveConnection(connection)) return;
            await outcome.handoff();
            return;
        } catch (error: any) {
            if (!this.isActiveConnection(connection)) return;
            this.sendUpdateStatus(requestId, targetVersion, 'failed', {
                code: String(error?.code || 'DEVICE_UPDATE_FAILED').slice(0, 64),
                message: String(error?.message || error).slice(0, 240)
            }, connection);
        } finally {
            if (connection.updateInFlight === requestId) connection.updateInFlight = undefined;
        }
    }

    private dispatchToolCall(message: any, connection: GatewayConnectionContext): void {
        void this.handleToolCall(message, connection).catch(error => {
            if (!this.shuttingDown && this.isActiveConnection(connection)) {
                this.fail(error instanceof Error ? error : new Error(String(error)), connection);
            }
        });
    }

    private async handleToolCall(message: any, connection: GatewayConnectionContext): Promise<void> {
        if (!this.isActiveConnection(connection) ||
            connection.connectionEpoch === undefined || !connection.authenticatedDeviceId) {
            throw new Error('Gateway tool_call arrived before authentication');
        }
        const requestId = String(message.request_id || '');
        const tool = String(message.payload?.tool || '');
        const deviceId = connection.authenticatedDeviceId;
        const connectionEpoch = connection.connectionEpoch;
        const connectionIsCurrent = () => this.isActiveConnection(connection) &&
            connection.socket.readyState === WebSocket.OPEN &&
            connection.authenticatedDeviceId === deviceId &&
            String(connection.connectionEpoch) === String(connectionEpoch);
        try {
            const result = await this.options.adapter.call(tool, message.payload?.arguments || {});
            if (!connectionIsCurrent()) return;
            this.send({
                protocol_version: connection.protocolVersion,
                type: 'tool_result',
                request_id: requestId,
                device_id: deviceId,
                connection_epoch: connectionEpoch,
                timestamp: Date.now(),
                payload: result
            }, connection);
        } catch (error: any) {
            if (!connectionIsCurrent()) return;
            this.send({
                protocol_version: connection.protocolVersion,
                type: 'tool_error',
                request_id: requestId,
                device_id: deviceId,
                connection_epoch: connectionEpoch,
                timestamp: Date.now(),
                payload: {
                    message: String(error?.message || error),
                    code: String(error?.code || 'REMOTE_DEVICE_ERROR').slice(0, 64)
                }
            }, connection);
        }
    }

    private scheduleReconnect(expectedGeneration: number): void {
        if (this.shuttingDown || this.reconnectTimer || this.connectionContext) return;
        const delay = reconnectDelayMs(this.reconnectAttempt);
        this.reconnectAttempt += 1;
        this.reconnectTimer = setTimeout(() => {
            this.reconnectTimer = undefined;
            if (this.shuttingDown || this.connectionContext ||
                this.connectionGeneration !== expectedGeneration) return;
            this.start().catch(error => {
                if (!this.shuttingDown) {
                    console.error('Gateway reconnect stopped after a terminal connection error:', error?.message || error);
                }
            });
        }, delay);
        this.reconnectTimer.unref?.();
    }

    private startHeartbeat(connection: GatewayConnectionContext): void {
        this.stopHeartbeat();
        this.heartbeat = setInterval(() => this.sendHeartbeat(connection), HEARTBEAT_MS);
        this.heartbeat.unref?.();
    }

    private sendHeartbeat(connection: GatewayConnectionContext): void {
        if (!this.isActiveConnection(connection) || connection.socket.readyState !== WebSocket.OPEN ||
            !connection.authenticatedDeviceId || connection.connectionEpoch === undefined) return;
        const watchAck = this.options.enableHeartbeatWatchdog === true && connection.heartbeatAckSupported === true;
        if (watchAck && connection.pendingHeartbeatId) return;
        this.updateCapabilities(connection);
        if (!this.isActiveConnection(connection)) return;
        const heartbeatId = randomUUID();
        connection.pendingHeartbeatId = heartbeatId;
        this.send({
            protocol_version: connection.protocolVersion, type: 'heartbeat',
            device_id: connection.authenticatedDeviceId, connection_epoch: connection.connectionEpoch,
            timestamp: Date.now(), payload: { ...this.runtimePayload(), heartbeat_id: heartbeatId }
        }, connection);
        if (watchAck) {
            const requested = Number(this.options.heartbeatAckTimeoutMs ?? 15000);
            const timeoutMs = Number.isFinite(requested) ? Math.max(100, Math.min(60000, requested)) : 15000;
            connection.heartbeatDeadline = setTimeout(() => {
                connection.heartbeatDeadline = undefined;
                if (this.isActiveConnection(connection) && connection.pendingHeartbeatId === heartbeatId) connection.socket.terminate();
            }, timeoutMs);
            connection.heartbeatDeadline.unref?.();
        }
    }

    private clearHeartbeatDeadline(connection: GatewayConnectionContext): void {
        if (connection.heartbeatDeadline) clearTimeout(connection.heartbeatDeadline);
        connection.heartbeatDeadline = undefined;
    }
    private stopHeartbeat(): void {
        if (this.heartbeat) clearInterval(this.heartbeat);
        this.heartbeat = undefined;
    }

    private send(message: any, connection = this.connectionContext): void {
        if (!connection || !this.isCurrentConnection(connection) ||
            connection.socket.readyState !== WebSocket.OPEN) {
            throw new Error('Gateway socket is not open for the current connection.');
        }
        const encoded = JSON.stringify(message);
        if (Buffer.byteLength(encoded, 'utf8') > MAX_OUTBOUND_MESSAGE_BYTES) {
            const error: any = new Error('Gateway device response exceeds the outbound message limit');
            error.code = 'DEVICE_OUTPUT_TOO_LARGE';
            throw error;
        }
        if (connection.protocolVersion === PROTOCOL_VERSION_V2) {
            const secure = connection.secureSocket;
            if (!secure || secure.destroyed) throw new Error('Gateway v2 inner TLS socket is not open');
            secure.write(encodeJsonFrame(message));
            return;
        }
        connection.socket.send(encoded);
    }

    private async sendFlushed(message: any, connection = this.connectionContext): Promise<void> {
        if (!connection || !this.isCurrentConnection(connection) ||
            connection.socket.readyState !== WebSocket.OPEN) {
            throw new Error('Gateway socket is not open for the current connection.');
        }
        const encoded = JSON.stringify(message);
        if (Buffer.byteLength(encoded, 'utf8') > MAX_OUTBOUND_MESSAGE_BYTES) {
            const error: any = new Error('Gateway device response exceeds the outbound message limit');
            error.code = 'DEVICE_OUTPUT_TOO_LARGE';
            throw error;
        }

        if (connection.protocolVersion === PROTOCOL_VERSION_V2) {
            const secure = connection.secureSocket;
            if (!secure || secure.destroyed) throw new Error('Gateway v2 inner TLS socket is not open');
            await new Promise<void>((resolve, reject) => {
                secure.write(encodeJsonFrame(message), error => error ? reject(error) : resolve());
            });
            return;
        }

        const socket = connection.socket;
        await new Promise<void>((resolve, reject) => {
            socket.send(encoded, error => error ? reject(error) : resolve());
        });
    }

    private fail(error: Error, connection = this.connectionContext): void {
        if (!connection || !this.isCurrentConnection(connection)) return;
        connection.lastFailure ??= error;
        const startupPending = Boolean(connection.readyReject);
        const reject = connection.readyReject;
        connection.readyResolve = undefined;
        connection.readyReject = undefined;
        reject?.(error);

        const shouldReconnect = !startupPending && !this.shuttingDown &&
            (!this.startLoopActive || Boolean(connection.authenticatedDeviceId)) &&
            isRetryableGatewayConnectionError(error);
        const socket = connection.socket;
        if (this.retireConnection(connection) && shouldReconnect) {
            this.scheduleReconnect(this.connectionGeneration);
        }
        if (socket.readyState !== WebSocket.CLOSED) {
            try { socket.terminate(); } catch {}
        }
    }
}
