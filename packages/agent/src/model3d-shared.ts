import type { Model3dAdapterProtocol } from "@pressmake/protocol";
import { redactMediaProviderText } from "./media-network.js";

export type Model3dErrorCategory =
  | "auth"
  | "rate_limit"
  | "bad_request"
  | "server"
  | "network"
  | "protocol";

export class Model3dProviderError extends Error {
  readonly category: Model3dErrorCategory;
  readonly confirmedNotExecuted: boolean;
  readonly retryable: boolean;
  readonly httpStatus?: number;
  readonly providerCode?: number;
  readonly waitingForCapacity: boolean;
  readonly userMessage?: string;

  constructor(
    message: string,
    opts: {
      category: Model3dErrorCategory;
      confirmedNotExecuted: boolean;
      retryable: boolean;
      httpStatus?: number;
      providerCode?: number;
      waitingForCapacity?: boolean;
      userMessage?: string;
      apiKey?: string;
      cause?: unknown;
    },
  ) {
    super(redactMediaProviderText(message, opts.apiKey ? [opts.apiKey] : []));
    this.name =
      opts.cause instanceof Error && opts.cause.name === "AbortError"
        ? "AbortError"
        : "Model3dProviderError";
    this.category = opts.category;
    this.confirmedNotExecuted = opts.confirmedNotExecuted;
    this.retryable = opts.retryable;
    this.waitingForCapacity = opts.waitingForCapacity === true;
    if (opts.userMessage !== undefined) {
      this.userMessage = redactMediaProviderText(opts.userMessage, opts.apiKey ? [opts.apiKey] : []);
    }
    if (opts.httpStatus !== undefined) this.httpStatus = opts.httpStatus;
    if (opts.providerCode !== undefined) this.providerCode = opts.providerCode;
  }
}

export interface Model3dProviderConfig {
  protocol: Model3dAdapterProtocol;
  providerId?: string;
  baseUrl?: string;
  apiKey?: string;
  model?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  diagnosticSecrets?: readonly string[];
}

export interface Model3dSubmitResult {
  providerJobId: string;
  provider: string;
  model: string;
}
