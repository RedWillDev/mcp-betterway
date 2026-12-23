export type ErrorCode = "NOT_AVAILABLE" | "APPROVAL_REQUIRED" | "INVALID_ARGUMENTS" |
  "BUSY" | "TIMEOUT" | "UPSTREAM_ERROR" | "OUTPUT_TOO_LARGE";

export class GatewayError extends Error {
  readonly code: ErrorCode;
  constructor(code: ErrorCode, message: string) {
    super(message);
    this.name = "GatewayError";
    this.code = code;
  }
}
