// Keeps credentials out of anything printed: CI logs are often public or widely readable.
const PATTERNS = [/\bamk_[A-Za-z0-9_-]{6,}/g, /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi];

export function redact(text: string, secrets: (string | undefined)[] = []): string {
  let result = text;
  for (const secret of secrets) {
    const value = secret?.trim();
    if (value && value.length >= 4) result = result.split(value).join("***");
  }
  for (const pattern of PATTERNS) result = result.replace(pattern, (m) => (m.toLowerCase().startsWith("bearer") ? "Bearer ***" : "***"));
  return result;
}
