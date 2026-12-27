// Machine-readable `refusalCode` on a tool result that a person or an operator
// policy refused. The same call gets the same answer, or asks the person again,
// so a caller must not retry it or carry on as if it were a page error.

export const REFUSAL_CODES = [
  "confirm-denied",
  "navigation-scheme",
  "egress",
  "human-prompt-pending",
] as const;

export type RefusalCode = (typeof REFUSAL_CODES)[number];
