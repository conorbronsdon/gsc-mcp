import { z } from "zod";

/**
 * An object schema that refuses unknown keys, naming them and listing the valid
 * ones. A raw shape would drop them silently, so a mistyped filter would return
 * unfiltered data that looks filtered. Also advertises additionalProperties:
 * false. The valid list is read from the schema that failed, so it stays right
 * after `.extend()` (agent-feedback.ts adds `intent` that way).
 */
export function strictInput<S extends z.ZodRawShape>(shape: S) {
  return z.strictObject(shape, {
    error: (issue) => {
      if (issue.code !== "unrecognized_keys") return undefined; // zod's own message
      const quote = (names: string[]) => names.map((n) => JSON.stringify(n)).join(", ");
      const valid = Object.keys((issue.inst as unknown as z.ZodObject).shape);
      return (
        `Unknown argument${issue.keys.length > 1 ? "s" : ""}: ${quote(issue.keys)}. ` +
        (valid.length ? `Valid arguments: ${quote(valid)}.` : "No arguments are accepted here.")
      );
    },
  });
}
