/**
 * Which settings are secrets, and how to keep their values out of the audit log.
 */

/** Named like a secret, but holds none. */
const NOT_SECRET = new Set(['retention.token_usage_days', 'receipt_signing_public_key'])

/** A value that a key may not read and that the audit log never shows. */
export function isSecretSetting(key: string): boolean {
  if (NOT_SECRET.has(key)) return false
  return /^(security\.api_key|receipt_signing_)|token|secret|password|passwd|api_?key|key_hash|private_?key|credential/i.test(key)
}

const SETTINGS_ACTIONS = new Set(['settings_update', 'settings_reset'])

/** What the audit log keeps of a settings change: for a secret, only that it changed. */
export function withoutSecretValues(detail: any): any {
  if (!detail || typeof detail !== 'object') return detail
  const safe = { ...detail }
  if (safe.changes) {
    safe.changes = Object.fromEntries(Object.entries(safe.changes)
      .map(([key, change]) => [key, isSecretSetting(key) ? { changed: true } : change]))
  }
  if ('old_value' in safe && isSecretSetting(String(safe.key))) delete safe.old_value
  return safe
}

/**
 * The same for a stored row's detail text, since older rows hold the values.
 * A settings row that can't be read is left out.
 */
export function redactAuditDetail(action: string, detail: string | null): string | null {
  if (!detail || !SETTINGS_ACTIONS.has(action)) return detail
  try {
    return JSON.stringify(withoutSecretValues(JSON.parse(detail)))
  } catch {
    return null
  }
}
