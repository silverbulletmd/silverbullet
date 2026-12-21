const NAME = /^[A-Za-z0-9_.-]+$/;
const IPV6 = /^[0-9A-Fa-f:.]*:[0-9A-Fa-f:.]*$/;

const LOOPBACK_HINT =
  "would open every local port, including SilverBullet itself; add the port, for example localhost:11434.";

/** `localhost`, `*.localhost`, 127/8, 0.0.0.0, ::1, ::, and IPv4-mapped forms. */
function isLoopback(host: string): boolean {
  const name = host.toLowerCase().replace(/\.$/, "");
  if (name === "localhost" || name.endsWith(".localhost")) return true;
  const v4 = /^(\d{1,3})(?:\.\d{1,3}){3}$/.exec(name);
  if (v4) return +v4[1] === 127 || name === "0.0.0.0";
  if (!name.includes(":")) return false;
  const embedded = /^[0:]*(?::ffff)?:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(name);
  if (embedded) return isLoopback(embedded[1]);
  // ::, ::1 and their long forms: zero groups, optionally ending in 1.
  const groups = name.split(":").filter((group) => group !== "");
  return groups.every(
    (g, i) => /^0+$/.test(g) || (i === groups.length - 1 && /^0*1$/.test(g)),
  );
}

const SCHEME_OR_PATH =
  "Enter a host, host:port or address range (192.168.1.0/24), without a scheme or path.";

/** An IPv4 address as a number, or null. */
function v4Bits(text: string): bigint | null {
  const parts = text.split(".");
  if (parts.length !== 4) return null;
  let bits = 0n;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part) || +part > 255) return null;
    bits = (bits << 8n) | BigInt(+part);
  }
  return bits;
}

/** An IPv6 address (`::` shorthand and an IPv4 tail allowed) as a number. */
function v6Bits(text: string): bigint | null {
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const groups = halves.map((half) => (half ? half.split(":") : []));
  const last = groups[groups.length - 1];
  const tail = last.length > 0 ? v4Bits(last[last.length - 1]) : null;
  if (tail !== null) {
    last.splice(
      -1,
      1,
      (tail >> 16n).toString(16),
      (tail & 0xffffn).toString(16),
    );
  }
  const count = groups.flat().length;
  if (halves.length === 1 ? count !== 8 : count > 7) return null;
  if (!groups.flat().every((g) => /^[0-9A-Fa-f]{1,4}$/.test(g))) return null;
  const filled = [
    ...groups[0],
    ...Array(8 - count).fill("0"),
    ...(groups[1] ?? []),
  ];
  return filled.reduce((bits, g) => (bits << 16n) | BigInt(`0x${g}`), 0n);
}

type Range = { bits: bigint; width: 32n | 128n; prefix: bigint };

function network(range: Range, bits: bigint): bigint {
  const host = range.width - range.prefix;
  return (bits >> host) << host;
}

function holds(range: Range, other: Range): boolean {
  return (
    range.width === other.width &&
    range.prefix <= other.prefix &&
    network(range, range.bits) === network(range, other.bits)
  );
}

/** Every loopback and unspecified address, as `isLoopback` sees them. */
const LOOPBACK_RANGES = [
  "127.0.0.0/8",
  "0.0.0.0/32",
  "::/127",
  "::ffff:127.0.0.0/104",
  "::ffff:0.0.0.0/128",
  "::127.0.0.0/104",
].map((text) => parseRange(text) as Range);

/** `addr/prefix`, or the problem with it. */
function parseRange(value: string): Range | string {
  const at = value.indexOf("/");
  const address = value.slice(0, at);
  const prefix = value.slice(at + 1);
  const v4 = v4Bits(address);
  const bits = v4 ?? v6Bits(address);
  if (bits === null) return SCHEME_OR_PATH;
  const width = v4 !== null ? 32n : 128n;
  if (/^\d+:\d*$/.test(prefix)) {
    return "A range covers every port; enter it without one, for example 192.168.1.0/24.";
  }
  if (!/^\d{1,3}$/.test(prefix) || BigInt(prefix) > width) {
    return `The prefix after / must be from 0 to ${width}.`;
  }
  return { bits, width, prefix: BigInt(prefix) };
}

function rangeProblem(value: string): string | null {
  const range = parseRange(value);
  if (typeof range === "string") return range;
  if (LOOPBACK_RANGES.some((l) => holds(l, range) || holds(range, l))) {
    return `"${value}" includes loopback addresses, which would open every local port, including SilverBullet itself; list a loopback host with its port instead, for example localhost:11434.`;
  }
  return null;
}

/**
 * Checks an "Allowed internal hosts" entry, `host` or `host:port` (IP literals
 * allowed; an IPv6 literal with a port is `[::1]:8080`). A loopback host needs
 * a port. An address range, `192.168.1.0/24` or `fd00::/8`, must not include
 * a loopback address. Returns the problem, or null. The Server checks again
 * when saving.
 */
export function allowHostProblem(
  entry: string,
  existing: string[] = [],
): string | null {
  const value = entry.trim();
  if (!value) return "Enter a host name or IP address.";
  if (/[@\s]|:\/\//.test(value)) return SCHEME_OR_PATH;
  if (value.includes("/")) {
    return (
      rangeProblem(value) ??
      (existing.includes(value) ? "That host is already listed." : null)
    );
  }
  let host = value;
  let port: string | undefined;
  const bracketed = /^\[([^\]]+)\](?::(.*))?$/.exec(value);
  if (bracketed) {
    host = bracketed[1];
    port = bracketed[2];
    if (!IPV6.test(host)) return "That is not a valid IPv6 address.";
  } else if (!IPV6.test(value)) {
    const at = value.lastIndexOf(":");
    if (at >= 0) {
      host = value.slice(0, at);
      port = value.slice(at + 1);
    }
    if (!NAME.test(host)) return "That is not a valid host name.";
  }
  if (
    port !== undefined &&
    !(/^\d+$/.test(port) && +port >= 1 && +port <= 65535)
  ) {
    return "The port must be a number from 1 to 65535.";
  }
  if (port === undefined && isLoopback(host)) {
    return `"${value}" ${LOOPBACK_HINT}`;
  }
  if (existing.some((e) => e.toLowerCase() === value.toLowerCase())) {
    return "That host is already listed.";
  }
  return null;
}
