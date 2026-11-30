const TIMEOUT_CODES = new Set(['DEVICE_REQUEST_TIMEOUT', 'ETIMEDOUT']);

export function observedRequestContext(baseContext = {}, extra = {}) {
  const signals = [...new Set([
    extra.signal,
    extra.mcpReq?.signal,
    extra.http?.req?.signal
  ].filter(Boolean))];
  return {
    ...baseContext,
    mcpSessionId: extra.sessionId || null,
    requestId: extra.requestId ?? null,
    protocolRevision: extra.classification?.revision
      || extra.request?.headers?.get?.('mcp-protocol-version')
      || extra.mcpReq?.headers?.['mcp-protocol-version']
      || extra.http?.req?.headers?.['mcp-protocol-version']
      || baseContext.protocolRevision
      || null,
    signal: signals.length === 0 ? null : signals.length === 1 ? signals[0] : AbortSignal.any(signals)
  };
}

export async function runObservedToolCall({
  request,
  context = {},
  dispatch,
  usageStore,
  buildMetric,
  recordMetric,
  toolName = request?.params?.name || 'unknown',
  args = request?.params?.arguments || {},
  deviceId = null,
  skillName = null,
  upstream = null,
  now = Date.now
} = {}) {
  if (typeof dispatch !== 'function' || typeof buildMetric !== 'function' || typeof recordMetric !== 'function') {
    throw new TypeError('dispatch, buildMetric, and recordMetric are required.');
  }
  const startedAt = Number(now());
  let activityHandle = null;
  if (context.accountId && context.activitySessionId && usageStore?.startSessionToolCall) {
    try {
      activityHandle = usageStore.startSessionToolCall({
        accountId: context.accountId,
        activitySessionId: context.activitySessionId,
        mcpSessionId: context.mcpSessionId || null,
        requestId: context.requestId ?? null,
        tool: toolName,
        deviceId,
        startedAt
      });
    } catch (error) {
      console.error(`[usage-store] pending activity persist failed: ${error.message}`);
    }
  }

  let settled = false;
  let aborted = Boolean(context.signal?.aborted);
  const settle = outcome => {
    if (!activityHandle || settled) return false;
    settled = true;
    try {
      return usageStore.finishSessionToolCall(activityHandle, outcome);
    } catch (error) {
      console.error(`[usage-store] pending activity settle failed: ${error.message}`);
      return false;
    }
  };
  let rejectAbort;
  const abortError = new Error('MCP request was cancelled by the client.');
  abortError.name = 'AbortError';
  abortError.code = 'REQUEST_CANCELLED';
  const abortPromise = new Promise((_, reject) => { rejectAbort = reject; });
  const onAbort = () => {
    if (aborted) return;
    aborted = true;
    settle({ interrupted: true });
    rejectAbort(abortError);
  };
  if (context.signal?.addEventListener) {
    context.signal.addEventListener('abort', onAbort, { once: true });
  }
  if (context.signal?.aborted) onAbort();

  let result;
  let thrown = null;
  try {
    if (aborted) throw abortError;
    // Promise.race installs rejection handlers on dispatch immediately. If the
    // underlying client cannot cancel, its late result/rejection is consumed
    // but cannot change the already-recorded interrupted invocation.
    result = await Promise.race([
      Promise.resolve().then(() => dispatch(request, context)),
      abortPromise
    ]);
  } catch (error) {
    thrown = error;
  } finally {
    if (context.signal?.removeEventListener) context.signal.removeEventListener('abort', onAbort);
  }

  const durationMs = Math.max(0, Number(now()) - startedAt);
  const metric = buildMetric({
    toolName,
    args,
    result,
    durationMs,
    startedAt,
    callerCategory: context.callerCategory,
    accountId: context.accountId,
    activitySessionId: context.activitySessionId,
    deviceId,
    skillName,
    upstream,
    error: thrown
  });
  try {
    recordMetric(metric, startedAt);
  } finally {
    if (!settled) {
      const code = thrown?.code;
      settle({
        success: !aborted && !thrown && result?.isError !== true,
        timeout: !aborted && Boolean(TIMEOUT_CODES.has(code) || thrown?.name === 'TimeoutError'),
        interrupted: aborted
      });
    }
  }

  if (thrown) throw thrown;
  return result;
}
