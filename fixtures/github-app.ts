import { generateKeyPairSync, type KeyObject } from "node:crypto";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** One RSA key for the whole test process. It signs nothing that leaves a test. */
const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });

export const TEST_GITHUB_APP_KEY: KeyObject = privateKey;

/** The PEM text a configured private key file holds. */
export function testGitHubAppKeyPem(): string {
  return privateKey.export({ type: "pkcs1", format: "pem" }).toString();
}

let keyPath: string | undefined;

/** An owner-only file holding the test key, written once per test process. */
export function testGitHubAppKeyPath(): string {
  if (keyPath === undefined) {
    const path = join(mkdtempSync(join(tmpdir(), "aidd-test-app-key-")), "github-app-key");
    writeFileSync(path, testGitHubAppKeyPem(), { mode: 0o600 });
    chmodSync(path, 0o600);
    keyPath = path;
  }
  return keyPath;
}

/** The `githubApp` member of a ControllerConfig for repositories owned by `owners`. */
export function testGitHubApp(owners: readonly string[] = ["owner"]): { appId: number; privateKeyPath: string; installations: Record<string, number> } {
  return {
    appId: 1,
    privateKeyPath: testGitHubAppKeyPath(),
    installations: Object.fromEntries(owners.map((owner, index) => [owner, index + 1])),
  };
}
