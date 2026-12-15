export function textJson(value) {
  return { content: [{ type: 'text', text: JSON.stringify(value, null, 2) }] };
}

export function ok(tool, summary, data = {}) {
  const value = { ok: true, tool: String(tool), summary, data };
  return { ...textJson(value), structuredContent: value };
}

export function fail(tool, code, message, details = {}) {
  return textJson({ ok: false, tool: String(tool), error: { code, message, details } });
}

export function redactSecret(value) {
  const text = String(value ?? '');
  if (text.length <= 8) return '****';
  return `${text.slice(0, 4)}...${text.slice(-4)}`;
}

export function truncateText(text, maxBytes = 200000) {
  const value = String(text ?? '');
  const limit = Number(maxBytes);
  if (!Number.isFinite(limit) || limit <= 0) return { text: '', truncated: value.length > 0 };
  const bytes = Buffer.byteLength(value, 'utf8');
  if (bytes <= limit) return { text: value, truncated: false };
  let end = Math.min(value.length, limit);
  while (Buffer.byteLength(value.slice(0, end), 'utf8') > limit && end > 0) end -= 1;
  return { text: value.slice(0, end), truncated: true };
}

export function parseToolResult(result) {
  const text = result?.content?.find?.(entry => entry?.type === 'text')?.text ?? '{}';
  return JSON.parse(text);
}

const STRUCTURED_RESULT_TEXT_DEDUP_MIN_PROTOCOL = '2025-03-26';
const MACHINE_STRUCTURED_TOOLS = new Set([
  'list_devices',
  'skill_catalog',
  'load_skill',
  'project_list',
  'project_inspect',
  'external_tool_search'
]);

function canonicalJson(value) {
  if (Array.isArray(value)) return value.map(canonicalJson);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonicalJson(value[key])]));
}

function jsonEqual(left, right) {
  return JSON.stringify(canonicalJson(left)) === JSON.stringify(canonicalJson(right));
}

function textDuplicatesStructured(text, structuredContent) {
  if (typeof text !== 'string' || !structuredContent || typeof structuredContent !== 'object' || Array.isArray(structuredContent)) return false;
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return false;
  }
  if (jsonEqual(parsed, structuredContent)) return true;
  if (structuredContent.data !== undefined && jsonEqual(parsed, structuredContent.data)) return true;
  return false;
}

function conciseStructuredSummary(toolName, structuredContent) {
  const summary = typeof structuredContent?.summary === 'string' ? structuredContent.summary.trim() : '';
  if (summary) return summary;
  if (toolName === 'list_devices') {
    const devices = (Array.isArray(structuredContent?.devices) ? structuredContent.devices : []).map(device => ({
      device_id: device.device_id,
      device_name: device.device_name,
      platform: device.platform,
      online: device.online
    }));
    return JSON.stringify({
      devices,
      ...(structuredContent.selected_device_id ? { selected_device_id: structuredContent.selected_device_id } : {}),
      truncated: Boolean(structuredContent.truncated),
      nextCursor: structuredContent.nextCursor ?? null,
      total: Number.isInteger(structuredContent.total) ? structuredContent.total : devices.length
    });
  }
  return '';
}

export function projectStructuredResultForClient(toolName, result, { protocolRevision } = {}) {
  const revision = String(protocolRevision || '').trim();
  if (!MACHINE_STRUCTURED_TOOLS.has(String(toolName || ''))) return result;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(revision) || revision < STRUCTURED_RESULT_TEXT_DEDUP_MIN_PROTOCOL) return result;
  if (!result || !Array.isArray(result.content) || !result.structuredContent || typeof result.structuredContent !== 'object' || Array.isArray(result.structuredContent)) return result;

  let removedDuplicate = false;
  const content = result.content.filter(block => {
    if (block?.type !== 'text' || !textDuplicatesStructured(block.text, result.structuredContent)) return true;
    removedDuplicate = true;
    return false;
  });
  if (!removedDuplicate) return result;

  if (!content.some(block => block?.type === 'text')) {
    const summary = conciseStructuredSummary(String(toolName || ''), result.structuredContent);
    if (summary) content.unshift({ type: 'text', text: summary });
  }
  return { ...result, content };
}
