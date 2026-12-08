// Shared secret/PII redaction utilities (zero external dependencies).
export const SENSITIVE_KEY_RE = /pass|secret|token|auth|cookie|api[_-]?key|credential|jwt|session|ssn|card/i;
export const SENSITIVE_TEXT_RE = /((?:Bearer|Basic)\s+)[A-Za-z0-9._\-+/=]{6,}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}/gi;

const CONFIG_SECRET_LINE_RE = /((?:storePassword|keyPassword|keyAlias|signingPassword|api[_-]?key|secret[_-]?key|client[_-]?secret|access[_-]?token|refresh[_-]?token|auth[_-]?token|private[_-]?key|password|token|secret)\b[^:=\n]*[:=\s]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s<>,;)\]}]+)/gi;
const XML_SECRET_VALUE_RE = /(<(?:string|meta-data)\b[^>]*(?:api[_-]?key|secret|token|password|credential)[^>]*?(?:android:value\s*=\s*["']([^"']+)["']|>([^<]+)<))/gi;

export function redactStringValue(str) {
  return String(str ?? '')
    .replace(SENSITIVE_TEXT_RE, '[REDACTED]')
    .replace(
      /([A-Za-z0-9_.\-]*(?:pass|secret|token|auth|cookie|api[_-]?key|credential|jwt|session|ssn|card)[A-Za-z0-9_.\-]*\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^&\s\r\n,}\]]+)/gi,
      '$1[REDACTED]',
    )
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '•••@•••.••');
}

export function redactValueDeep(val, depth = 0) {
  if (val === null || val === undefined) return val;
  if (typeof val === 'string') return redactStringValue(val);
  if (typeof val === 'number' || typeof val === 'boolean') return val;
  if (depth >= 8) return '[TRUNCATED]';
  if (Array.isArray(val)) return val.map((item) => redactValueDeep(item, depth + 1));
  if (typeof val === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(val)) {
      out[k] = SENSITIVE_KEY_RE.test(k) ? '[REDACTED]' : redactValueDeep(v, depth + 1);
    }
    return out;
  }
  return redactStringValue(String(val));
}

export function redactConfigLines(text, ext = '') {
  const lower = String(ext || '').toLowerCase();
  const lines = String(text ?? '').replace(/\r\n/g, '\n').split('\n');
  return lines
    .map((line) => {
      let out = line.replace(CONFIG_SECRET_LINE_RE, '$1"[REDACTED]"');
      if (lower === '.xml') {
        out = out.replace(XML_SECRET_VALUE_RE, (full, _g1, attrVal, bodyVal) => {
          if (attrVal) return full.replace(attrVal, '[REDACTED]');
          if (bodyVal) return full.replace(`>${bodyVal}<`, '>[REDACTED]<');
          return full;
        });
      }
      return out.replace(SENSITIVE_TEXT_RE, '[REDACTED]');
    })
    .join('\n');
}
