export type ErrorCode = "NOT_AVAILABLE" | "APPROVAL_REQUIRED" | "INVALID_ARGUMENTS" |
  "BUSY" | "RATE_LIMIT" | "TIMEOUT" | "UPSTREAM_ERROR" | "OUTPUT_TOO_LARGE" | "SCRIPT_ERROR";

export class GatewayError extends Error {
  readonly code: ErrorCode;
  readonly approvalId?: string;
  constructor(code: ErrorCode, message: string, approvalId?: string) {
    super(message);
    this.name = "GatewayError";
    this.code = code;
    this.approvalId = approvalId;
  }
}
