import { generateKeyPairSync, type KeyObject } from "node:crypto";

/** One RSA key for the whole test process. It signs nothing that leaves a test. */
const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });

export const TEST_GITHUB_APP_KEY: KeyObject = privateKey;

/** The PEM text a configured private key file holds. */
export function testGitHubAppKeyPem(): string {
  return privateKey.export({ type: "pkcs1", format: "pem" }).toString();
}

/** The `githubApp` member of a ControllerConfig for repositories owned by `owner`. */
export function testGitHubApp(owners: readonly string[] = ["owner"]): { appId: number; privateKey: KeyObject; installations: Record<string, number> } {
  return { appId: 1, privateKey, installations: Object.fromEntries(owners.map((owner, index) => [owner, index + 1])) };
}
