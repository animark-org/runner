// Turns the cloud's refusals into instructions: which credential to check, or where to upgrade.
export const PRICING_URL = "https://www.animark.org/pricing";
export const COMMERCIAL_CODES = ["FREE_PROJECT_LIMIT_REACHED", "TEAM_SUBSCRIPTION_REQUIRED"] as const;

export function commercialCode(text: string): (typeof COMMERCIAL_CODES)[number] | undefined {
  return COMMERCIAL_CODES.find((c) => text.includes(c));
}

export const CODE_MESSAGE = {
  FREE_PROJECT_LIMIT_REACHED: `The free plan's project limit is reached. Upgrade at ${PRICING_URL} or remove a project.`,
  TEAM_SUBSCRIPTION_REQUIRED: `This feature needs a team subscription. See ${PRICING_URL}.`,
} as const;

/** @returns the message for an HTTP refusal, or undefined when the status needs no special handling */
export function refusal(status: number, body: string, kind: "local" | "cloud"): string | undefined {
  if (kind === "local") {
    if (status === 401 || status === 403) return `The runner rejected the request (HTTP ${status}). Check ANIMARK_RUNNER_TOKEN.`;
    return undefined;
  }
  const code = commercialCode(body);
  if (code) return `${CODE_MESSAGE[code]} (HTTP ${status})`;
  if (status === 401) return "The Animark cloud rejected the credential (HTTP 401). Check that ANIMARK_API_KEY is set and has not been revoked. Generate a new token from the avatar menu → API Token, or at https://www.animark.org/settings/tokens.";
  if (status === 402) return `The Animark cloud needs a paid plan for this request (HTTP 402). See ${PRICING_URL}.`;
  if (status === 403) return `The Animark cloud refused the request (HTTP 403). Check that ANIMARK_API_KEY belongs to an account with access, or see ${PRICING_URL}.`;
  if (status === 429) return `The Animark cloud is rate limiting this key (HTTP 429), even after retrying. Wait a minute, render fewer files at once, or see ${PRICING_URL} for higher limits.`;
  return undefined;
}
