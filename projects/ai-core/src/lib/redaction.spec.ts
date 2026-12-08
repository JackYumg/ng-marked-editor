import { redactSensitiveText, sanitizeHeaders } from './redaction';

describe('redaction', () => {
  it('脱敏 Authorization、api-key 等敏感 header，保留普通 header', () => {
    const result = sanitizeHeaders({
      Authorization: 'Bearer abc',
      'X-Api-Key': 'secret',
      'Content-Type': 'application/json'
    });
    expect(result['Authorization']).toBe('[REDACTED]');
    expect(result['X-Api-Key']).toBe('[REDACTED]');
    expect(result['Content-Type']).toBe('application/json');
  });

  it('擦除显式密钥与 Bearer/sk- 形式的 token', () => {
    const message = 'Bearer abc.def 和 sk-1234567890abcdef 与 custom-secret';
    const result = redactSensitiveText(message, ['custom-secret']);
    expect(result).not.toContain('abc.def');
    expect(result).not.toContain('1234567890abcdef');
    expect(result).not.toContain('custom-secret');
  });
});
