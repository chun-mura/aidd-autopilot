import { runCli } from "./main.js";

export async function launchdTick(): Promise<number> {
  return runCli(["tick"]);
}

process.exitCode = await launchdTick();
