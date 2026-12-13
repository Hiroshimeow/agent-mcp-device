import { randomUUID } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';

export interface BudgetedText {
  text: string;
  bytes: number;
  truncated: boolean;
}

export function takeUtf8Budget(text: string, maxBytes: number): BudgetedText {
  const totalBytes = Buffer.byteLength(text, 'utf8');
  if (totalBytes <= maxBytes) {
    return { text, bytes: totalBytes, truncated: false };
  }

  const decoder = new StringDecoder('utf8');
  const chunk = Buffer.from(text, 'utf8').subarray(0, Math.max(0, maxBytes));
  const bounded = decoder.write(chunk);
  return {
    text: bounded,
    bytes: Buffer.byteLength(bounded, 'utf8'),
    truncated: true,
  };
}

type ContinuationStream = {
  name: string;
  text: string;
  offsetBytes: number;
  totalBytes: number;
  contentIndex?: number;
};

type ContinuationKind = 'fields' | 'content';

type ContinuationState = {
  tool: string;
  binding: string;
  kind: ContinuationKind;
  skeleton: any;
  streams: ContinuationStream[];
  expiresAt: number;
  retainedBytes: number;
};

export interface OutputContinuationOptions {
  pageBytes?: number;
  ttlMs?: number;
  maxBufferedBytes?: number;
  now?: () => number;
}

export class OutputContinuationStore {
  private readonly pageBytes: number;
  private readonly ttlMs: number;
  private readonly maxBufferedBytes: number;
  private readonly now: () => number;
  private readonly states = new Map<string, ContinuationState>();
  private bufferedBytes = 0;

  constructor(options: OutputContinuationOptions = {}) {
    this.pageBytes = options.pageBytes ?? 16 * 1024;
    this.ttlMs = options.ttlMs ?? 10 * 60 * 1000;
    this.maxBufferedBytes = options.maxBufferedBytes ?? 16 * 1024 * 1024;
    this.now = options.now ?? Date.now;
  }

  bound(tool: string, result: any, binding: string): any {
    this.purgeExpired();
    const serializedBytes = Buffer.byteLength(JSON.stringify(result), 'utf8');
    if (serializedBytes <= this.pageBytes * 2) return result;

    const state = this.capture(tool, result, binding);
    if (!state || state.retainedBytes === 0) return result;
    if (state.retainedBytes > this.maxBufferedBytes) {
      throw Object.assign(new Error('Output is too large for bounded continuation retention'), {
        code: 'OUTPUT_CONTINUATION_TOO_LARGE',
      });
    }
    if (this.bufferedBytes + state.retainedBytes > this.maxBufferedBytes) {
      this.purgeOldestUntil(state.retainedBytes);
    }
    this.bufferedBytes += state.retainedBytes;
    return this.render(state);
  }

  continue(tool: string, cursor: string, binding: string): any {
    this.purgeExpired();
    const state = this.states.get(cursor);
    if (!state) {
      throw Object.assign(new Error('Output continuation is invalid, expired, or already consumed'), {
        code: 'OUTPUT_CURSOR_INVALID',
      });
    }
    if (state.tool !== tool || state.binding !== binding) {
      throw Object.assign(new Error('Output continuation does not belong to this tool/device context'), {
        code: 'OUTPUT_CURSOR_FOREIGN',
      });
    }
    this.states.delete(cursor);
    return this.render(state);
  }

  private capture(tool: string, result: any, binding: string): ContinuationState | null {
    const streams: ContinuationStream[] = [];
    let kind: ContinuationKind;
    let skeleton: any;

    if (typeof result?.stdout === 'string' || typeof result?.stderr === 'string') {
      kind = 'fields';
      skeleton = { ...result, stdout: '', stderr: '' };
      for (const name of ['stdout', 'stderr']) {
        const text = typeof result[name] === 'string' ? result[name] : '';
        const totalBytes = Buffer.byteLength(text, 'utf8');
        if (totalBytes) streams.push({ name, text, offsetBytes: 0, totalBytes });
      }
    } else if (Array.isArray(result?.content)) {
      kind = 'content';
      skeleton = {
        ...result,
        content: result.content.map((item: any) => item?.type === 'text' && typeof item.text === 'string'
          ? { ...item, text: '' }
          : item),
      };
      result.content.forEach((item: any, contentIndex: number) => {
        if (item?.type !== 'text' || typeof item.text !== 'string') return;
        const totalBytes = Buffer.byteLength(item.text, 'utf8');
        if (totalBytes) streams.push({ name: `content:${contentIndex}`, text: item.text, offsetBytes: 0, totalBytes, contentIndex });
      });
    } else {
      return null;
    }

    const retainedBytes = streams.reduce((sum, stream) => sum + stream.totalBytes, 0);
    return {
      tool,
      binding,
      kind,
      skeleton,
      streams,
      expiresAt: this.now() + this.ttlMs,
      retainedBytes,
    };
  }

  private render(state: ContinuationState): any {
    let remaining = this.pageBytes;
    const page = state.kind === 'fields'
      ? { ...state.skeleton, stdout: '', stderr: '' }
      : {
          ...state.skeleton,
          content: state.skeleton.content.map((item: any) => item?.type === 'text' ? { ...item, text: '' } : item),
        };

    const streamMeta: Array<Record<string, unknown>> = [];
    for (const stream of state.streams) {
      const before = stream.offsetBytes;
      let chunk = '';
      if (remaining > 0 && before < stream.totalBytes) {
        const source = Buffer.from(stream.text, 'utf8').subarray(before);
        const bounded = takeUtf8Budget(source.toString('utf8'), remaining);
        chunk = bounded.text;
        const consumed = Buffer.byteLength(chunk, 'utf8');
        stream.offsetBytes += consumed;
        remaining -= consumed;
      }

      if (state.kind === 'fields') {
        page[stream.name] = chunk;
      } else if (stream.contentIndex !== undefined) {
        page.content[stream.contentIndex] = { ...page.content[stream.contentIndex], text: chunk };
      }
      streamMeta.push({
        stream: stream.name,
        returned_start: before,
        returned_end: stream.offsetBytes,
        total_bytes: stream.totalBytes,
        complete: stream.offsetBytes >= stream.totalBytes,
      });
    }

    const complete = state.streams.every(stream => stream.offsetBytes >= stream.totalBytes);
    let nextCursor: string | null = null;
    if (complete) {
      this.bufferedBytes -= state.retainedBytes;
    } else {
      nextCursor = randomUUID();
      state.expiresAt = this.now() + this.ttlMs;
      this.states.set(nextCursor, state);
    }

    page._meta = {
      ...(page._meta || {}),
      output: {
        ...(page._meta?.output || {}),
        partial: !complete,
        complete,
        next_cursor: nextCursor,
        page_budget_bytes: this.pageBytes,
        streams: streamMeta,
      },
    };
    return page;
  }

  private purgeExpired(): void {
    const now = this.now();
    for (const [cursor, state] of this.states) {
      if (state.expiresAt > now) continue;
      this.states.delete(cursor);
      this.bufferedBytes -= state.retainedBytes;
    }
  }

  private purgeOldestUntil(incomingBytes: number): void {
    for (const [cursor, state] of this.states) {
      if (this.bufferedBytes + incomingBytes <= this.maxBufferedBytes) break;
      this.states.delete(cursor);
      this.bufferedBytes -= state.retainedBytes;
    }
  }
}
