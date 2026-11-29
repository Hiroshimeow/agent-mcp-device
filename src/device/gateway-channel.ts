import type { Agent } from 'http';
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

export type GatewayUpdateRequestOutcome =
    { mode: 'detached'; handoff: () => Promise<void> };

export interface GatewayChannelOptions {
    gatewayUrl: string;
    enrollmentToken?: string;
    pairingGrant?: string;
    identity?: GatewayDeviceIdentity;
    proxyAgent?: Agent;
    securityProtocolFloor?: number;
    appCaPem?: string;
    adapter: Pick<GatewayToolAdapter, 'call'>;
    /** Healthy current capabilities, including optional extensions. */
    capabilities?: () => string[];
    runtimeState?: () => {
        runtime_ready: boolean;
        runtime_reason: string | null;
        execution_runtime_generation: string | null;
    };
    agentVersion?: string;
    onStatus?: (payload: any) => void | Promise<void>;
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
    private readyResolve?: () => void;
    private readyReject?: (error: Error) => void;
    private reconnectTimer?: NodeJS.Timeout;
    private reconnectAttempt = 0;
    private authenticatedDeviceId?: string;
    private connectionEpoch?: string | number;
    private accountLogoutResolve?: (payload: any) => void;
    private accountLogoutReject?: (error: Error) => void;
    private messageQueue: Promise<void> = Promise.resolve();
    private protocolVersion = PROTOCOL_VERSION;
    private secureSocket?: tls.TLSSocket;
    private authMode: 'reconnect' | 'enroll' | 'pair' = 'reconnect';
    private updateInFlight?: string;
    private lastAdvertisedCapabilities?: string;

    constructor(private options: GatewayChannelOptions) {
        this.identity = options.identity || new GatewayDeviceIdentity();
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
    updateCapabilities(): boolean {
        if (!this.authenticatedDeviceId || this.connectionEpoch === undefined ||
            !this.socket || this.socket.readyState !== WebSocket.OPEN) return false;
        const capabilities = this.currentCapabilities();
        const serialized = JSON.stringify(capabilities);
        if (serialized === this.lastAdvertisedCapabilities) return false;
        try {
            this.send({
                protocol_version: this.protocolVersion,
                type: 'capability_sync',
                device_id: this.authenticatedDeviceId,
                connection_epoch: this.connectionEpoch,
                timestamp: Date.now(),
                payload: {
                    capabilities,
                    agent_version: this.options.agentVersion || 'mcp-device-1',
                    package_version: VERSION
                }
            });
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

    async start(): Promise<void> {
        this.authenticatedDeviceId = undefined;
        this.connectionEpoch = undefined;
        this.lastAdvertisedCapabilities = undefined;
        this.messageQueue = Promise.resolve();
        const record = await this.identity.loadOrCreate();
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
        this.socket = socket;
        const ready = new Promise<void>((resolve, reject) => {
            this.readyResolve = resolve;
            this.readyReject = reject;
        });
        if (this.protocolVersion === PROTOCOL_VERSION_V2) {
            socket.once('open', () => this.startV2Transport().catch(error => this.fail(error)));
        } else {
            socket.once('open', () => this.sendHello().catch(error => this.fail(error)));
            socket.on('message', raw => {
                this.messageQueue = this.messageQueue
                    .then(() => this.handleMessage(raw.toString()))
                    .catch(error => this.fail(error));
            });
        }
        socket.once('error', error => this.fail(error));
        socket.once('close', (code, reason) => {
            this.stopHeartbeat();
            const reasonText = reason.toString();
            const forgotten = code === 4003 && /(?:unknown or revoked device|revoked device|device revoked)/i.test(reasonText);
            const error: Error & { code?: string } = new Error(`Gateway connection closed (${code}): ${reasonText}`);
            if (forgotten) error.code = 'DEVICE_FORGOTTEN';
            if (!this.shuttingDown && this.readyReject) {
                this.fail(error);
            } else if (!this.shuttingDown && !forgotten) {
                this.scheduleReconnect();
            }
        });
        await ready;
    }

    private async startV2Transport(): Promise<void> {
        const socket = this.socket;
        if (!socket || socket.readyState !== WebSocket.OPEN) throw new Error('Gateway socket is not open');
        if (socket.protocol !== DEVICE_INNER_TLS_SUBPROTOCOL) {
            throw new Error('Gateway did not negotiate the required v2 inner TLS subprotocol.');
        }
        const url = new URL(gatewaySocketUrl(this.options.gatewayUrl));
        const secure = createClientInnerTls(socket, {
            ca: String(this.options.appCaPem || ''),
            servername: url.hostname
        });
        this.secureSocket = secure;
        const parser = createJsonFrameParser({
            onMessage: message => {
                this.messageQueue = this.messageQueue
                    .then(() => this.handleMessage(message))
                    .catch(error => this.fail(error));
            }
        });
        secure.on('data', chunk => {
            try { parser.push(chunk); }
            catch (error: any) { this.fail(error instanceof Error ? error : new Error(String(error))); }
        });
        secure.once('error', error => this.fail(error));
        await new Promise<void>((resolve, reject) => {
            secure.once('secureConnect', resolve);
            secure.once('error', reject);
        });
        await this.sendHelloV2();
    }

    async stop(): Promise<void> {
        this.shuttingDown = true;
        this.stopHeartbeat();
        if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
        this.reconnectTimer = undefined;
        const secure = this.secureSocket;
        this.secureSocket = undefined;
        if (secure && !secure.destroyed) secure.destroy();
        const socket = this.socket;
        this.socket = undefined;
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

    private async sendHello(): Promise<void> {
        const record = await this.identity.loadOrCreate();
        const pairing = record.enrolled && Boolean(this.options.pairingGrant);
        const enrolling = !record.enrolled && Boolean(this.options.pairingGrant || this.options.enrollmentToken);
        this.send({
            protocol_version: PROTOCOL_VERSION,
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
        });
    }

    private async sendHelloV2(): Promise<void> {
        const record = await this.identity.loadOrCreate();
        const pairing = record.enrolled && Boolean(this.options.pairingGrant);
        const enrolling = !record.enrolled && Boolean(this.options.pairingGrant || this.options.enrollmentToken);
        this.authMode = pairing ? 'pair' : enrolling ? 'enroll' : 'reconnect';
        const grant = pairing || enrolling ? String(this.options.pairingGrant || this.options.enrollmentToken || '') : '';
        this.send({
            protocol_version: PROTOCOL_VERSION_V2,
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
        });
    }

    private async handleMessage(raw: string | any): Promise<void> {
        const message = typeof raw === 'string' ? JSON.parse(raw) : raw;
        if (message?.protocol_version !== this.protocolVersion) throw new Error('Unsupported gateway protocol version');
        if (['auth_challenge', 'auth_ok', 'tool_call', 'device_update'].includes(String(message?.type || ''))) {
            const record = await this.identity.loadOrCreate();
            if (String(message?.device_id || '') !== record.deviceId) throw new Error('Gateway message device_id mismatch');
        }
        if (message.type === 'auth_challenge') {
            const nonce = String(message.payload?.nonce || '');
            if (!nonce) throw new Error('Gateway authentication challenge is missing a nonce');
            const record = await this.identity.loadOrCreate();
            if (this.protocolVersion === PROTOCOL_VERSION_V2) {
                const mode = String(message.payload?.mode || '');
                if (mode !== this.authMode) throw new Error('Gateway authentication challenge mode mismatch');
                const nonceBytes = Buffer.from(nonce, 'base64url');
                if (nonceBytes.length !== 32) throw new Error('Gateway v2 authentication challenge nonce must be exactly 32 bytes');
                if (!this.secureSocket) throw new Error('Gateway v2 inner TLS socket is unavailable');
                const exporter = exportDeviceAuthKeyingMaterial(this.secureSocket, record.deviceId, this.authMode);
                const grant = this.authMode === 'reconnect' ? null : String(this.options.pairingGrant || this.options.enrollmentToken || '');
                this.send({
                    protocol_version: PROTOCOL_VERSION_V2,
                    type: 'auth_response',
                    device_id: record.deviceId,
                    timestamp: Date.now(),
                    payload: {
                        signature: await this.identity.signChallengeV2({ mode: this.authMode, nonce: nonceBytes, exporter, grant })
                    }
                });
                return;
            }
            this.send({
                protocol_version: PROTOCOL_VERSION,
                type: 'auth_response',
                device_id: record.deviceId,
                timestamp: Date.now(),
                payload: { signature: await this.identity.signChallenge(nonce) }
            });
            return;
        }
        if (message.type === 'auth_ok') {
            if (message.connection_epoch === undefined || message.connection_epoch === null || String(message.connection_epoch).trim() === '') throw new Error('Gateway auth_ok is missing connection_epoch');
            const record = await this.identity.loadOrCreate();
            this.authenticatedDeviceId = record.deviceId;
            this.connectionEpoch = message.connection_epoch;
            await this.identity.markEnrolled();
            this.options.pairingGrant = undefined;
            if (this.options.onStatus && message.payload) await this.options.onStatus(message.payload);
            this.updateCapabilities();
            this.startHeartbeat();
            this.reconnectAttempt = 0;
            this.readyResolve?.();
            this.readyResolve = undefined;
            this.readyReject = undefined;
            return;
        }
        if (message.type === 'status_snapshot') {
            if (this.connectionEpoch === undefined || this.authenticatedDeviceId === undefined) return;
            if (String(message.connection_epoch) !== String(this.connectionEpoch)) return;
            if (this.options.onStatus && message.payload) await this.options.onStatus(message.payload);
            if (message.payload?.account?.connected === false && this.accountLogoutResolve) {
                this.accountLogoutResolve(message.payload);
                this.accountLogoutResolve = undefined;
                this.accountLogoutReject = undefined;
            }
            return;
        }
        if (message.type === 'device_update') {
            if (this.connectionEpoch === undefined || this.authenticatedDeviceId === undefined) throw new Error('Gateway device_update arrived before authentication');
            if (String(message.connection_epoch) !== String(this.connectionEpoch)) throw new Error('Gateway device_update connection_epoch mismatch');
            void this.handleUpdateRequest(message);
            return;
        }
        if (message.type !== 'tool_call') return;
        if (this.connectionEpoch === undefined || this.authenticatedDeviceId === undefined) throw new Error('Gateway tool_call arrived before authentication');
        if (String(message.connection_epoch) !== String(this.connectionEpoch)) throw new Error('Gateway tool_call connection_epoch mismatch');
        this.dispatchToolCall(message);
    }

    async logoutAccount(timeoutMs = 5000): Promise<any> {
        if (!this.socket || this.socket.readyState !== WebSocket.OPEN || this.connectionEpoch === undefined || !this.authenticatedDeviceId) {
            throw new Error('Gateway device is not authenticated.');
        }
        if (this.accountLogoutResolve) throw new Error('Account logout is already pending.');
        const result = new Promise<any>((resolve, reject) => {
            this.accountLogoutResolve = resolve;
            this.accountLogoutReject = reject;
        });
        this.send({
            protocol_version: this.protocolVersion,
            type: 'account_logout',
            device_id: this.authenticatedDeviceId,
            connection_epoch: this.connectionEpoch,
            timestamp: Date.now(),
            payload: {}
        });
        const timer = setTimeout(() => {
            if (!this.accountLogoutReject) return;
            const reject = this.accountLogoutReject;
            this.accountLogoutResolve = undefined;
            this.accountLogoutReject = undefined;
            reject(new Error('Timed out waiting for account logout status.'));
        }, timeoutMs);
        try { return await result; }
        finally { clearTimeout(timer); }
    }

    private updateStatusMessage(
        requestId: string,
        targetVersion: string,
        state: 'accepted' | 'failed',
        extra: any = {}
    ): any {
        if (this.connectionEpoch === undefined || !this.authenticatedDeviceId) {
            throw new Error('Gateway update status cannot be sent before authentication.');
        }
        return {
            protocol_version: this.protocolVersion,
            type: 'device_update_status',
            request_id: requestId,
            device_id: this.authenticatedDeviceId,
            connection_epoch: this.connectionEpoch,
            timestamp: Date.now(),
            payload: { state, target_version: targetVersion, package_version: VERSION, ...extra }
        };
    }

    private sendUpdateStatus(
        requestId: string,
        targetVersion: string,
        state: 'accepted' | 'failed',
        extra: any = {}
    ): void {
        try {
            this.send(this.updateStatusMessage(requestId, targetVersion, state, extra));
        } catch {
            // Best-effort path used only when the socket may already be closing.
        }
    }

    private async sendUpdateStatusFlushed(
        requestId: string,
        targetVersion: string,
        state: 'accepted' | 'failed',
        extra: any = {}
    ): Promise<void> {
        await this.sendFlushed(this.updateStatusMessage(requestId, targetVersion, state, extra));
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

    private async handleUpdateRequest(message: any): Promise<void> {
        if (this.connectionEpoch === undefined || !this.authenticatedDeviceId) return;
        const requestId = String(message.request_id || '').trim();
        const targetVersion = String(message.payload?.target_version || '').trim();

        if (!requestId || !/^\d+\.\d+\.\d+$/.test(targetVersion) || typeof this.options.onUpdateRequest !== 'function') {
            this.sendUpdateStatus(requestId, targetVersion, 'failed', {
                code: 'DEVICE_UPDATE_UNSUPPORTED',
                message: 'Device update request is unsupported or invalid.'
            });
            return;
        }

        if (this.updateInFlight) {
            if (this.updateInFlight !== requestId) {
                this.sendUpdateStatus(requestId, targetVersion, 'failed', {
                    code: 'DEVICE_UPDATE_IN_PROGRESS',
                    message: 'Another MCP Device update is already in progress.'
                });
            }
            return;
        }

        this.updateInFlight = requestId;
        try {
            // Pre-stage and verify the target before acknowledging the update.
            // If this throws, the currently running device stays healthy.
            const outcome = await this.options.onUpdateRequest(targetVersion, { requestId });
            if (!outcome || outcome.mode !== 'detached') {
                throw Object.assign(
                    new Error('Device update handler did not provide a detached handoff.'),
                    { code: 'DEVICE_UPDATE_INVALID_HANDOFF' }
                );
            }

            // Do not tear down the socket until the gateway has accepted
            // the frame into the transport write path.
            await this.sendUpdateStatusFlushed(requestId, targetVersion, 'accepted');
            await outcome.handoff();
            return;
        } catch (error: any) {
            this.sendUpdateStatus(requestId, targetVersion, 'failed', {
                code: String(error?.code || 'DEVICE_UPDATE_FAILED').slice(0, 64),
                message: String(error?.message || error).slice(0, 240)
            });
        } finally {
            if (this.updateInFlight === requestId) this.updateInFlight = undefined;
        }
    }

    private dispatchToolCall(message: any): void {
        void this.handleToolCall(message).catch(error => {
            if (!this.shuttingDown) this.fail(error instanceof Error ? error : new Error(String(error)));
        });
    }

    private async handleToolCall(message: any): Promise<void> {
        if (this.connectionEpoch === undefined || !this.authenticatedDeviceId) throw new Error('Gateway tool_call arrived before authentication');
        const requestId = String(message.request_id || '');
        const tool = String(message.payload?.tool || '');
        const deviceId = this.authenticatedDeviceId;
        const connectionEpoch = this.connectionEpoch;
        const socket = this.socket;
        const connectionIsCurrent = () => Boolean(
            socket && socket.readyState === WebSocket.OPEN && this.socket === socket &&
            this.authenticatedDeviceId === deviceId && String(this.connectionEpoch) === String(connectionEpoch)
        );
        try {
            const result = await this.options.adapter.call(tool, message.payload?.arguments || {});
            if (!connectionIsCurrent()) return;
            this.send({
                protocol_version: this.protocolVersion,
                type: 'tool_result',
                request_id: requestId,
                device_id: deviceId,
                connection_epoch: connectionEpoch,
                timestamp: Date.now(),
                payload: result
            });
        } catch (error: any) {
            if (!connectionIsCurrent()) return;
            this.send({
                protocol_version: this.protocolVersion,
                type: 'tool_error',
                request_id: requestId,
                device_id: deviceId,
                connection_epoch: connectionEpoch,
                timestamp: Date.now(),
                payload: {
                    message: String(error?.message || error),
                    code: String(error?.code || 'REMOTE_DEVICE_ERROR').slice(0, 64)
                }
            });
        }
    }

    private scheduleReconnect(): void {
        if (this.shuttingDown || this.reconnectTimer) return;
        const delay = reconnectDelayMs(this.reconnectAttempt);
        this.reconnectAttempt += 1;
        this.reconnectTimer = setTimeout(() => {
            this.reconnectTimer = undefined;
            this.start().catch(() => this.scheduleReconnect());
        }, delay);
        this.reconnectTimer.unref?.();
    }

    private startHeartbeat(): void {
        this.stopHeartbeat();
        this.heartbeat = setInterval(async () => {
            this.updateCapabilities();
            const record = await this.identity.loadOrCreate();
            this.send({
                protocol_version: this.protocolVersion,
                type: 'heartbeat',
                device_id: record.deviceId,
                timestamp: Date.now(),
                payload: this.runtimePayload()
            });
        }, HEARTBEAT_MS);
        this.heartbeat.unref?.();
    }
    private stopHeartbeat(): void {
        if (this.heartbeat) clearInterval(this.heartbeat);
        this.heartbeat = undefined;
    }

    private send(message: any): void {
        if (!this.socket || this.socket.readyState !== WebSocket.OPEN) throw new Error('Gateway socket is not open');
        const encoded = JSON.stringify(message);
        if (Buffer.byteLength(encoded, 'utf8') > MAX_OUTBOUND_MESSAGE_BYTES) {
            const error: any = new Error('Gateway device response exceeds the outbound message limit');
            error.code = 'DEVICE_OUTPUT_TOO_LARGE';
            throw error;
        }
        if (this.protocolVersion === PROTOCOL_VERSION_V2) {
            if (!this.secureSocket || this.secureSocket.destroyed) throw new Error('Gateway v2 inner TLS socket is not open');
            this.secureSocket.write(encodeJsonFrame(message));
            return;
        }
        this.socket.send(encoded);
    }

    private async sendFlushed(message: any): Promise<void> {
        if (!this.socket || this.socket.readyState !== WebSocket.OPEN) throw new Error('Gateway socket is not open');
        const encoded = JSON.stringify(message);
        if (Buffer.byteLength(encoded, 'utf8') > MAX_OUTBOUND_MESSAGE_BYTES) {
            const error: any = new Error('Gateway device response exceeds the outbound message limit');
            error.code = 'DEVICE_OUTPUT_TOO_LARGE';
            throw error;
        }

        if (this.protocolVersion === PROTOCOL_VERSION_V2) {
            if (!this.secureSocket || this.secureSocket.destroyed) throw new Error('Gateway v2 inner TLS socket is not open');
            const secureSocket = this.secureSocket;
            await new Promise<void>((resolve, reject) => {
                secureSocket.write(encodeJsonFrame(message), error => error ? reject(error) : resolve());
            });
            return;
        }

        const socket = this.socket;
        await new Promise<void>((resolve, reject) => {
            socket.send(encoded, error => error ? reject(error) : resolve());
        });
    }

    private fail(error: Error): void {
        const reject = this.readyReject;
        this.readyResolve = undefined;
        this.readyReject = undefined;
        if (reject) {
            reject(error);
            return;
        }
        const socket = this.socket;
        if (socket && socket.readyState !== WebSocket.CLOSED) {
            try { socket.terminate(); } catch {}
        }
    }
}