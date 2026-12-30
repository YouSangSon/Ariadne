import { CallerError } from "../errors.js";
import { assertNoSecrets, scanForSecrets } from "./secret-scrub.js";

// A reader does not see them, but a model reads the words that they hide. Joiners and variation selectors are
// part of ordinary words and emoji, so they stay.
const INVISIBLE = /[\u{E0000}-\u{E007F}\p{Bidi_Control}\u200B\u2060]/gu;
// They name a scope that access was checked for, so they are never changed.
const IDENTIFIERS = new Set(["organizationId", "projectKey", "userScopeId", "scopeId"]);

export function withoutInvisible<T>(value: T): T;
export function withoutInvisible(value: unknown): unknown {
  if (typeof value === "string") {
    const visible = value.replace(INVISIBLE, "");
    // Without the character, a word before a secret would join it and hide it from the secret check.
    const joined = visible !== value && scanForSecrets(visible).length === 0 && scanForSecrets(value).length > 0;
    return joined ? value.replace(INVISIBLE, " ") : visible;
  }
  if (Array.isArray(value)) return value.map((item) => withoutInvisible(item));
  if (typeof value !== "object" || value === null || Object.getPrototypeOf(value) !== Object.prototype) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, IDENTIFIERS.has(key) ? item : withoutInvisible(item)]),
  );
}

/** Tags, keys and queries are stored, logged or sent to an embedding service like the memory text itself. */
export function assertStorableInput(value: unknown): void {
  if (typeof value === "string") {
    // Postgres refuses NUL, and half of a surrogate pair would be stored as another character.
    if (/[\0\p{Surrogate}]/u.test(value)) {
      throw new CallerError("text must be valid Unicode without NUL characters");
    }
    assertNoSecrets(value);
  } else if (typeof value === "object" && value !== null) {
    Object.entries(value).flat().forEach(assertStorableInput);
  }
}

/** What a log may keep of the input: all of it, or only the organization when some text may not be stored. */
export function loggableInput<T extends { organizationId?: unknown }>(
  input: T,
): { input: T | { organizationId?: unknown }; refusal?: unknown } {
  const refusal = refusalOf(input);
  if (!refusal) return { input };
  const { organizationId } = input;
  return { input: refusalOf(organizationId) ? {} : { organizationId }, refusal };
}

function refusalOf(input: unknown): unknown {
  try {
    assertStorableInput(input);
    return undefined;
  } catch (error: unknown) {
    return error;
  }
}
