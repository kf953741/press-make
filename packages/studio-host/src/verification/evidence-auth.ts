import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

// Evidence is handed between trusted components of this host. Reopened hosts verify afresh.
const processSigningKey = randomBytes(32);

export function sealVerificationEvidence(digest: string): string {
  return createHmac("sha256", processSigningKey).update(digest).digest("hex");
}

export function isVerificationEvidenceSealValid(digest: string, seal: string): boolean {
  const expected = Buffer.from(sealVerificationEvidence(digest), "hex");
  const actual = Buffer.from(seal, "hex");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}
