import { estimateTokens } from "../util/tokens.js";
import { failureResult, type FailureBody } from "../util/failure.js";

/** A response with one text item, which is what every JSON-returning tool sends. */
export interface TextResponse {
  content: Array<{ type: "text"; text: string }>;
}

export function safeJsonStringify(body: unknown, space?: number): string {
  try {
    return JSON.stringify(body, null, space) ?? "null";
  } catch {
    const ancestors: object[] = [];
    try {
      return (
        JSON.stringify(
          body,
          function (this: unknown, _key: string, value: unknown): unknown {
            if (typeof value === "bigint") return String(value);
            if (typeof value === "object" && value !== null) {
              while (ancestors.length > 0 && ancestors.at(-1) !== this) {
                ancestors.pop();
              }
              if (ancestors.includes(value)) return "[Circular]";
              ancestors.push(value);
            }
            return value;
          },
          space,
        ) ?? "null"
      );
    } catch {
      return '"[Unserializable]"';
    }
  }
}

export function safeErrorMessage(err: unknown): string {
  try {
    return err instanceof Error && typeof err.message === "string" ? err.message : String(err);
  } catch {
    try {
      return safeJsonStringify(err);
    } catch {
      return "unknown error";
    }
  }
}

/**
 * The two JSON envelopes the tool families put on the wire, and the one place
 * that builds either. Which of the two a tool uses is part of its documented
 * output, so a handler picks by name and never spells the envelope out.
 *
 *   - BARE (`jsonResult`): the body, pretty-printed with two spaces.
 *   - ESTIMATED (`jsonResultWithEstimate`): the body, then `tokensEstimate`
 *     computed over the body's compact JSON, pretty-printed the same way.
 *
 * `src/tools/tool-result-envelope.test.ts` pins the text per tool.
 */
export function jsonResult(body: unknown): TextResponse {
  return { content: [{ type: "text" as const, text: safeJsonStringify(body, 2) }] };
}

export function jsonResultWithEstimate(body: object): TextResponse {
  return jsonResult({ ...body, tokensEstimate: estimateTokens(safeJsonStringify(body)) });
}

/** The `{ok: false, error, failure}` body a handler renders from its own `catch`. */
export function errorBody(err: unknown): FailureBody {
  return failureResult(safeErrorMessage(err));
}

/** A caught error in the BARE envelope. */
export function errorResult(err: unknown): TextResponse {
  return jsonResult(errorBody(err));
}

/** A caught error in the ESTIMATED envelope. */
export function errorResultWithEstimate(err: unknown): TextResponse {
  return jsonResultWithEstimate(errorBody(err));
}

/**
 * Run `fn` and render what it returns in the ESTIMATED envelope; a throw, sync
 * or async, becomes `{ok: false, error}` in the same envelope. For the handler
 * whose whole body after the gates is "compute a result, send it". A handler
 * that returns early with a ready response, or whose error envelope is BARE,
 * keeps its own `try` and calls the builders above.
 */
export async function jsonToolResult(fn: () => object | Promise<object>): Promise<TextResponse> {
  try {
    return jsonResultWithEstimate(await fn());
  } catch (err) {
    return errorResultWithEstimate(err);
  }
}
