// Source-IP allowlist over CIDR blocks (IPv4 + IPv6). Uses the socket peer only, never X-Forwarded-For.

interface Block {
  v6: boolean;
  base: bigint;
  prefix: number;
}

function parseV4(ip: string): bigint | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let value = 0n;
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    const n = Number(p);
    if (n > 255) return null;
    value = (value << 8n) | BigInt(n);
  }
  return value;
}

function parseV6(ip: string): bigint | null {
  let text = ip.split("%")[0] ?? "";
  let tail: bigint[] = [];
  const lastColon = text.lastIndexOf(":");
  if (text.includes(".")) {
    const v4 = parseV4(text.slice(lastColon + 1));
    if (v4 === null) return null;
    tail = [v4 >> 16n, v4 & 0xffffn];
    text = text.slice(0, lastColon + 1) + "0:0";
  }
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const toGroups = (s: string): bigint[] | null => {
    if (s === "") return [];
    const out: bigint[] = [];
    for (const g of s.split(":")) {
      if (!/^[0-9a-fA-F]{1,4}$/.test(g)) return null;
      out.push(BigInt(`0x${g}`));
    }
    return out;
  };
  const head = toGroups(halves[0] ?? "");
  const rest = halves.length === 2 ? toGroups(halves[1] ?? "") : [];
  if (!head || !rest) return null;
  const fill = 8 - head.length - rest.length;
  if ((halves.length === 1 && fill !== 0) || fill < 0) return null;
  const groups = [...head, ...Array<bigint>(halves.length === 2 ? fill : 0).fill(0n), ...rest];
  if (tail.length) groups.splice(6, 2, ...tail);
  return groups.reduce((acc, g) => (acc << 16n) | g, 0n);
}

/** Parses an address; IPv4-mapped IPv6 (::ffff:a.b.c.d) is folded to plain IPv4. */
export function parseIp(ip: string): { v6: boolean; value: bigint } | null {
  const v4 = parseV4(ip);
  if (v4 !== null) return { v6: false, value: v4 };
  const v6 = parseV6(ip);
  if (v6 === null) return null;
  if (v6 >> 32n === 0xffffn) return { v6: false, value: v6 & 0xffffffffn };
  return { v6: true, value: v6 };
}

function parseCidr(cidr: string): Block {
  const [addr = "", prefixText] = cidr.split("/");
  const ip = parseIp(addr);
  if (!ip) throw new Error(`invalid allowlist entry: ${cidr}`);
  const bits = ip.v6 ? 128 : 32;
  const prefix = prefixText === undefined ? bits : Number(prefixText);
  if (!Number.isInteger(prefix) || prefix < 0 || prefix > bits) throw new Error(`invalid prefix in: ${cidr}`);
  return { v6: ip.v6, base: ip.value >> BigInt(bits - prefix), prefix };
}

export type IpAllowlist = (ip: string | null) => boolean;

export function createAllowlist(cidrs: readonly string[]): IpAllowlist {
  const blocks = cidrs.map(parseCidr);
  return (ip) => {
    if (!ip) return false;
    const parsed = parseIp(ip);
    if (!parsed) return false;
    const bits = parsed.v6 ? 128 : 32;
    return blocks.some((b) => b.v6 === parsed.v6 && parsed.value >> BigInt(bits - b.prefix) === b.base);
  };
}
