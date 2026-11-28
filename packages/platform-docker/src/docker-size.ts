const MIB = 1024 * 1024;

export interface DockerSize {
  /** The form passed to Docker and the kernel tmpfs parser: k, m, g, or a bare byte count. */
  text: string;
  bytes: number;
}

/**
 * The one place that reads Docker size strings: a positive whole number with an optional b, k, m or
 * g suffix, case-insensitive. Returns undefined for anything else.
 */
export function parseDockerSize(value: string): DockerSize | undefined {
  const match = /^([1-9][0-9]*)([bkmg]?)$/i.exec(value);
  if (match === null) return undefined;
  const digits = match[1]!;
  const unit = match[2]!.toLowerCase();
  const multiplier = { "": 1, b: 1, k: 1024, m: MIB, g: 1024 * MIB }[unit]!;
  return { text: unit === "b" ? digits : value, bytes: Number(digits) * multiplier };
}
