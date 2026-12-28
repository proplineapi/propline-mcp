/**
 * Daily limit per visitor on the hosted server, and a count of who calls.
 *
 * Callers without their own key share ONE demo key (5,000 API requests a
 * day). In December 2026 it ran out by 2-9 AM Pacific every day, and pages
 * polled 20+ times made up nearly half of the calls. This stops one script
 * from using up everybody's allowance.
 *
 *  - Only tool calls on the shared demo key count. A caller with their own
 *    key is never looked at, and creating a free key is never limited.
 *  - A visitor is an IP address (an IPv6 /64). Claude and ChatGPT call from
 *    their own servers, so their users share addresses: ChatGPT sends an
 *    anonymous user id (`_meta["openai/subject"]`) and that is used; Claude
 *    sends none, so its callers are counted together and NOT limited.
 *  - MCP_VISITOR_LIMIT = calls per visitor per UTC day. Unset, `0` or `off`
 *    counts and limits nobody.
 *  - Memory only: a restart or a new UTC day starts at zero, so the running
 *    totals are logged every 10 minutes and on shutdown (`[visitors] {...}`,
 *    `since` tells one run from the next). Addresses are kept as a hash with
 *    a salt that lives as long as the process.
 */
import { createHash, randomBytes } from "node:crypto";
import { BlockList, isIP } from "node:net";

const KEEP_DAYS = 14;
const LOG_EVERY_MS = 10 * 60_000;
/** Reported whatever the limit is: who a limit of this size would stop. */
const WOULD_LIMIT = 100;
const MAX_VISITORS = 50_000;
const salt = randomBytes(16);

// Anthropic's published outbound ranges (platform.claude.com IP addresses).
const claude = new BlockList();
claude.addSubnet("160.79.104.0", 21);
claude.addSubnet("153.61.208.0", 20);

export function visitorLimit(raw = process.env.MCP_VISITOR_LIMIT): number {
  const v = (raw ?? "").trim().toLowerCase();
  if (!v || v === "off") return 0;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 0;
}

export type Caller = { ip?: string; userAgent?: string; subject?: unknown };
export type Visitor = { id: string; kind: "address" | "chatgpt_user" | "claude" | "chatgpt" | "unknown"; limited: boolean };

const hash = (s: string) => createHash("sha256").update(salt).update(s).digest("hex").slice(0, 12);

/** First four groups of an IPv6 address: one home or server, many addresses. */
function network(ip: string): string {
  const v4 = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (v4) return v4[1];
  if (isIP(ip) !== 6) return ip;
  const [head, tail] = ip.toLowerCase().split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const full = tail === undefined ? left : [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill("0"), ...right];
  return full.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, "")).join(":");
}

export function identify(c: Caller): Visitor {
  if (typeof c.subject === "string" && c.subject) {
    return { id: hash(`s:${c.subject}`), kind: "chatgpt_user", limited: true };
  }
  if (/openai|chatgpt/i.test(c.userAgent ?? "")) return { id: "chatgpt", kind: "chatgpt", limited: false };
  if (!c.ip) return { id: "unknown", kind: "unknown", limited: false };
  const ip = network(c.ip);
  if (isIP(ip) === 4 && claude.check(ip)) return { id: "claude", kind: "claude", limited: false };
  return { id: hash(`i:${ip}`), kind: "address", limited: true };
}

type Row = { kind: Visitor["kind"]; app: string; calls: number; refused: number };
const since = new Date().toISOString().slice(0, 19);
let day = "";
let rows = new Map<string, Row>();
const past: ReturnType<typeof summary>[] = [];

function summary() {
  const all = [...rows.entries()];
  const calls = all.reduce((n, [, r]) => n + r.calls, 0);
  const refused = all.reduce((n, [, r]) => n + r.refused, 0);
  const kinds: Record<string, { visitors: number; calls: number }> = {};
  for (const [, r] of all) {
    const k = (kinds[r.kind] ??= { visitors: 0, calls: 0 });
    k.visitors++;
    k.calls += r.calls;
  }
  const over = all.filter(([, r]) => (r.kind === "address" || r.kind === "chatgpt_user") && r.calls > WOULD_LIMIT);
  return {
    day,
    since,
    visitors: all.length,
    calls,
    refused,
    visitors_refused: all.filter(([, r]) => r.refused).length,
    over_100: { visitors: over.length, calls_past_100: over.reduce((n, [, r]) => n + r.calls - WOULD_LIMIT, 0) },
    kinds,
    top: all
      .sort((a, b) => b[1].calls + b[1].refused - (a[1].calls + a[1].refused))
      .slice(0, 10)
      .map(([id, r]) => ({ id, ...r })),
  };
}

function roll(now: Date) {
  const today = now.toISOString().slice(0, 10);
  if (today === day) return;
  if (day) {
    const done = summary();
    past.unshift(done);
    past.length = Math.min(past.length, KEEP_DAYS);
    console.error(`[visitors] ${JSON.stringify(done)}`);
  }
  day = today;
  rows = new Map();
}

/** Count one demo-key tool call. False = over the limit, do not run it. */
export function allow(c: Caller, now = new Date(), limit = visitorLimit()): boolean {
  roll(now);
  const v = identify(c);
  let row = rows.get(v.id);
  if (!row) {
    if (rows.size >= MAX_VISITORS) return true;
    const app = /^[\w.-]{1,40}/.exec(c.userAgent ?? "")?.[0] ?? "";
    row = { kind: v.kind, app, calls: 0, refused: 0 };
    rows.set(v.id, row);
  }
  if (v.limited && limit > 0 && row.calls >= limit) {
    row.refused++;
    return false;
  }
  row.calls++;
  return true;
}

export function stats(now = new Date()) {
  roll(now);
  return { limit: visitorLimit(), today: summary(), past };
}

/** Write the running totals to the log. Called by http.ts. */
export function startLogging() {
  const log = () => {
    roll(new Date());
    console.error(`[visitors] ${JSON.stringify(summary())}`);
  };
  setInterval(log, LOG_EVERY_MS).unref();
  for (const sig of ["SIGINT", "SIGTERM"] as const) {
    process.once(sig, () => {
      log();
      process.exit(0);
    });
  }
}

export function limitMessage(limit = visitorLimit()): string {
  return (
    `Daily limit reached: without your own key, each visitor gets ${limit} calls a day ` +
    "(resets at 00:00 UTC). A free personal key has 1,000 requests a day and takes about " +
    "30 seconds, no card: https://prop-line.com/?ref=mcp-hosted. Or ask the user for their " +
    "email and call propline_create_free_api_key; that tool still works, and the key is " +
    "emailed to them. Do not retry other tools today without a key."
  );
}
