/**
 * 敏感信息脱敏工具。
 * 所有进入错误消息、诊断事件或日志的文本都应经过该模块处理。
 */

const DEFAULT_SENSITIVE_HEADERS = [
  'authorization',
  'proxy-authorization',
  'x-api-key',
  'api-key',
  'cookie',
  'set-cookie'
];

/** 判断 header 名是否属于敏感字段 */
export function isSensitiveHeader(name: string): boolean {
  const normalized = name.toLowerCase();
  return DEFAULT_SENSITIVE_HEADERS.includes(normalized)
    || normalized.includes('token')
    || normalized.includes('secret')
    || normalized.includes('password');
}

/**
 * 复制并脱敏 headers，不修改原对象。
 * 支持 Headers 实例、二维数组和普通对象。
 */
export function sanitizeHeaders(
  headers?: Headers | Record<string, string> | Array<[string, string]>
): Record<string, string> {
  const result: Record<string, string> = {};
  if (!headers) {
    return result;
  }

  const entries: Array<[string, string]> = typeof (headers as Headers).entries === 'function'
    ? Array.from((headers as Headers).entries())
    : Array.isArray(headers)
      ? headers
      : Object.entries(headers as Record<string, string>);

  for (const [key, value] of entries) {
    result[key] = isSensitiveHeader(key) ? '[REDACTED]' : value;
  }
  return result;
}

/**
 * 将文本中出现的密钥和常见 Bearer token 替换为 [REDACTED]。
 * @param text 原始文本
 * @param secrets 额外需要精确替换的密钥列表，例如 apiKey
 */
export function redactSensitiveText(text: string, secrets: Array<string | undefined> = []): string {
  let result = text || '';
  for (const secret of secrets) {
    if (secret && secret.length >= 4) {
      result = result.split(secret).join('[REDACTED]');
    }
  }
  // 即使调用方未显式传入密钥，也避免直接打印 Authorization: Bearer xxx。
  result = result.replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1[REDACTED]');
  result = result.replace(/(sk-[A-Za-z0-9_-]{8,})/g, '[REDACTED]');
  return result;
}
