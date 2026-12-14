export type HashAlgorithm = "sha1" | "sha256";

export const GIT_OID_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

export function isGitOid(value: string): boolean {
  return GIT_OID_RE.test(value);
}
