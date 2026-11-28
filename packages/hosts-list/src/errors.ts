export type HostsListErrorCode = "parse" | "signer" | "digest" | "signature" | "bounds" | "expired" | "fetch";

export class HostsListError extends Error {
  constructor(
    public readonly code: HostsListErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "HostsListError";
  }
}

/** Codes that mean the list may have been tampered with. Log these loudly. */
export const TAMPER_CODES: readonly HostsListErrorCode[] = ["signer", "digest", "signature", "bounds"];
