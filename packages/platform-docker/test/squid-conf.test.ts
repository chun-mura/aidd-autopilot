import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const generator = fileURLToPath(new URL("../../../image/proxy/generate-squid-conf.sh", import.meta.url));

function generate(domains: string): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile("bash", [generator, domains], (error, stdout, stderr) => {
      resolve({ exitCode: typeof error?.code === "number" ? error.code : error === null ? 0 : 1, stdout, stderr });
    });
  });
}

function lineIndex(lines: readonly string[], line: string): number {
  return lines.indexOf(line);
}

describe("generate-squid-conf.sh", () => {
  it("allows only the configured domains by name without reverse lookup, including subdomains", async () => {
    const result = await generate("example.com localtest.me");
    expect(result.exitCode).toBe(0);
    const lines = result.stdout.split("\n");

    expect(lines).toContain("acl allowed_dst dstdomain -n .example.com");
    expect(lines).toContain("acl allowed_dst dstdomain -n .localtest.me");
    expect(lines).toContain("http_access allow allowed_dst");
  });

  it.each([
    ["a subdomain listed before its parent", "api.github.com github.com"],
    ["a subdomain listed after its parent", "github.com api.github.com"],
    ["a wildcard parent", "api.github.com *.github.com"],
    ["a duplicate", "github.com github.com"],
  ])("writes only the covering domain for %s, because squid refuses a subdomain of an earlier ACL entry", async (_label, domains) => {
    const result = await generate(domains);
    expect(result.exitCode).toBe(0);
    const acl = result.stdout.split("\n").filter((line) => line.startsWith("acl allowed_dst "));
    expect(acl).toEqual(["acl allowed_dst dstdomain -n .github.com"]);
  });

  it("keeps a domain that only shares a suffix without being a subdomain", async () => {
    const result = await generate("hub.com github.com");
    const acl = result.stdout.split("\n").filter((line) => line.startsWith("acl allowed_dst "));
    expect(acl).toEqual(["acl allowed_dst dstdomain -n .hub.com", "acl allowed_dst dstdomain -n .github.com"]);
  });

  it("accepts a leading wildcard label and strips it before writing the ACL", async () => {
    const result = await generate("*.example.com");
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("acl allowed_dst dstdomain -n .example.com");
  });

  it("rejects an empty domain list", async () => {
    const result = await generate("");
    expect(result.exitCode).not.toBe(0);
    expect(result.stdout).toBe("");
  });

  it.each([
    ["an IPv4 literal", "169.254.169.254"],
    ["a decimal integer host", "16843009"],
    ["a bare label", "localhost"],
    ["a numeric TLD", "example.123"],
    ["a port suffix", "example.com:443"],
    ["an uppercase name", "Example.com"],
    ["a regex metacharacter", "example.com$"],
    ["a space-separated injection", "example.com\nhttp_access allow all"],
    ["a wildcard that is not a leading label", "example.*.com"],
  ])("rejects %s in the domain input", async (_label, domain) => {
    const result = await generate(domain);
    expect(result.exitCode).not.toBe(0);
    expect(result.stdout).not.toContain("http_access allow all");
  });

  it("denies plain HTTP, non-443 ports, the cache manager, and any non-CONNECT method", async () => {
    const lines = (await generate("example.com")).stdout.split("\n");

    expect(lines).toContain("acl SSL_ports port 443");
    expect(lines).toContain("acl manager proto cache_object");
    expect(lines).toContain("http_access deny manager");
    expect(lines).toContain("http_access deny !CONNECT");
    expect(lines).toContain("http_access deny !SSL_ports");
    expect(lines.some((line) => line.includes("Safe_ports"))).toBe(false);
  });

  it("requires the CONNECT authority to be a hostname on port 443", async () => {
    const lines = (await generate("example.com")).stdout.split("\n");
    const authority = lines.find((line) => line.startsWith("acl connect_authority "));
    expect(authority).toBeDefined();
    expect(authority).toContain(":443$");
    expect(lines).toContain("http_access deny !connect_authority");
  });

  it("denies IP-literal destinations before the allowlist is consulted", async () => {
    const lines = (await generate("example.com")).stdout.split("\n");
    const ipDeny = lineIndex(lines, "http_access deny ip_literal_host");
    const allow = lineIndex(lines, "http_access allow allowed_dst");

    expect(ipDeny).toBeGreaterThan(-1);
    expect(ipDeny).toBeLessThan(allow);
    const ipRule = lines.find((line) => line.startsWith("acl ip_literal_host "));
    expect(ipRule).toBeDefined();
    expect(ipRule).toContain("(^|\\.)(0x[0-9a-f]*|[0-9]+)");
  });

  it("denies resolved private, loopback, link-local, CGNAT, and ULA destinations before the allowlist", async () => {
    const lines = (await generate("example.com")).stdout.split("\n");
    const privateDeny = lineIndex(lines, "http_access deny private_dst");
    const allow = lineIndex(lines, "http_access allow allowed_dst");
    const aclText = lines.filter((line) => line.startsWith("acl private_dst dst ")).join("\n");

    expect(privateDeny).toBeGreaterThan(-1);
    expect(privateDeny).toBeLessThan(allow);
    for (const range of [
      "0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16",
      "172.16.0.0/12", "192.168.0.0/16", "::1/128", "::ffff:0:0/96", "fc00::/7", "fe80::/10",
    ]) {
      expect(aclText).toContain(range);
    }
  });

  it("turns off caching, the pinger, cache digests, Via, and X-Forwarded-For", async () => {
    const lines = (await generate("example.com")).stdout.split("\n");
    for (const line of [
      "pinger_enable off",
      "cache deny all",
      "digest_generation off",
      "via off",
      "forwarded_for delete",
      "pid_filename none",
      "cache_log stdio:/dev/stderr",
      "buffered_logs off",
    ]) {
      expect(lines).toContain(line);
    }
  });

  it("logs only CONNECT requests in a fixed format with the authority, never the path, query, or headers", async () => {
    const lines = (await generate("example.com")).stdout.split("\n");
    const format = lineIndex(lines, "logformat aidd_connect %ts.%03tu %Ss/%03>Hs %ru");
    const access = lineIndex(lines, "access_log stdio:/dev/stdout logformat=aidd_connect CONNECT");

    expect(format).toBeGreaterThan(-1);
    expect(access).toBeGreaterThan(-1);
    // Squid resolves an access_log ACL name when the line is read, so the ACL must come first.
    expect(access).toBeGreaterThan(lineIndex(lines, "acl CONNECT method CONNECT"));
    expect(lines.some((line) => line.startsWith("access_log ") && line !== "access_log stdio:/dev/stdout logformat=aidd_connect CONNECT")).toBe(false);
    // %ru is the authority only for CONNECT, which is the one method this log keeps. Path, query and header codes stay out.
    expect(lines.filter((line) => line.startsWith("logformat ")).join("\n")).not.toMatch(/%(rp|rq|\{|>h|<h)/);
  });

  it("ends with a default deny", async () => {
    const lines = (await generate("example.com")).stdout.trimEnd().split("\n");
    expect(lines.at(-1)).toBe("http_access deny all");
  });
});
