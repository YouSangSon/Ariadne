import { CallerError } from "../errors.js";
import { assertNoSecrets } from "./secret-scrub.js";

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
