import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createLogger } from "../../shared/logger.js";

const logger = createLogger("web");

/**
 * Tell the website which cached pages a write just made out of date.
 *
 * paratros.com keeps post and ledger pages cached for days (frontend
 * lib/public-cache.ts), because rendering them on every crawler visit used up
 * the hosting plan. So a write that changes a public page has to say so. It
 * lives here because every writer goes through these tools: the agents, the
 * correction scripts and the MD dashboard.
 *
 * A failed refresh never fails the write. It is retried, then logged as
 * `site refresh failed`; the page's own 7-day lifetime is the backstop.
 */

/** Tools that can change what a public post page or card shows. */
export const POST_TOOLS = new Set([
  "web_create_injury_post",
  "web_update_injury_post",
  "web_delete_injury_post",
  "web_reject_injury_post",
  "web_supersede_injury_post",
  "web_flag_for_md_review",
  "web_update_md_review",
  "web_approve_injury_post",
  "web_apply_correction",
  "web_correct_published_post",
]);

/** Tools that can change a public ledger page or card. Drafts and proposals are not public. */
export const LEDGER_TOOLS = new Set([
  "web_publish_ledger_forecast",
  "web_record_ledger_provenance",
  "web_decide_ledger_proposal",
  "web_record_ledger_correction",
  "web_record_ledger_linkage",
  "web_upsert_ledger_base_rate",
]);

export interface SiteRefresh {
  slugs?: string[];
  ledger?: boolean;
  all_posts?: boolean;
}

export type SendRefresh = (body: SiteRefresh) => Promise<void>;
export type LookupSlug = (postId: string) => Promise<string | null>;

export const DEFAULT_SITE_URL = "https://www.paratros.com";
const RETRY_DELAYS_MS = [1_000, 5_000];

export async function sendSiteRefresh(
  body: SiteRefresh,
  { fetchImpl = fetch, env = process.env, delays = RETRY_DELAYS_MS }: {
    fetchImpl?: typeof fetch;
    env?: NodeJS.ProcessEnv;
    delays?: number[];
  } = {},
): Promise<void> {
  if (env.SITE_REFRESH_ENABLED?.trim().toLowerCase() === "false") return;
  const secret = env.MCP_AUTH_SECRET;
  if (!secret) return;
  const url = `${(env.SITE_URL ?? DEFAULT_SITE_URL).replace(/\/$/, "")}/api/revalidate`;
  let error = "";
  for (let attempt = 0; attempt <= delays.length; attempt++) {
    if (attempt > 0) await new Promise((r) => setTimeout(r, delays[attempt - 1]));
    try {
      const res = await fetchImpl(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${secret}` },
        body: JSON.stringify(body),
        // The secret must not follow a redirect to another host.
        redirect: "error",
        signal: AbortSignal.timeout(10_000),
      });
      if (res.ok) return;
      error = `HTTP ${res.status}`;
      // A refusal will not change on a retry.
      if (res.status < 500 && res.status !== 429) break;
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    }
  }
  logger.error("site refresh failed", { ...body, error });
}

type ToolResult = { isError?: boolean; content?: Array<{ type: string; text?: string }> };
type Handler = (input: Record<string, unknown>, ...rest: unknown[]) => Promise<ToolResult>;

const str = (v: unknown): string | null => (typeof v === "string" && v ? v : null);

function parseResult(result: ToolResult): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(result.content?.[0]?.text ?? "");
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

async function slugsFor(input: Record<string, unknown>, data: Record<string, unknown>, lookup: LookupSlug): Promise<string[]> {
  const post = (data.post ?? {}) as Record<string, unknown>;
  const direct = str(data.slug) ?? str(post.slug);
  if (direct) return [direct];
  const ids = new Set<string>();
  for (const id of [input.post_id, data.post_id, ...(Array.isArray(input.post_ids) ? input.post_ids : [])]) {
    const s = str(id);
    if (s) ids.add(s);
  }
  const slugs = await Promise.all([...ids].map(lookup));
  return slugs.filter((s): s is string => s !== null);
}

/**
 * Wrap tool registration so a SUCCESSFUL write also refreshes the site. The
 * refresh is not awaited: the caller's answer never waits on the website.
 */
export function withSiteRefresh(server: McpServer, lookup: LookupSlug, send: SendRefresh = sendSiteRefresh): McpServer {
  const original = server.tool.bind(server) as (...args: unknown[]) => unknown;
  (server as unknown as { tool: (...args: unknown[]) => unknown }).tool = (...args: unknown[]) => {
    const name = args[0] as string;
    const handler = args[args.length - 1];
    const isPost = POST_TOOLS.has(name);
    const isLedger = LEDGER_TOOLS.has(name);
    const isPurge = name === "web_purge_all_posts";
    if (typeof handler !== "function" || !(isPost || isLedger || isPurge)) return original(...args);

    const wrapped: Handler = async (input, ...rest) => {
      // A deleted row has no slug to look up afterwards.
      const before =
        name === "web_delete_injury_post" && str(input.post_id)
          ? await lookup(input.post_id as string).catch(() => null)
          : null;
      const result = await (handler as Handler)(input, ...rest);
      if (result.isError) return result;
      void (async () => {
        if (isLedger) return send({ ledger: true });
        // A forced delete also removes TRACKING children whose slugs we never saw.
        if (isPurge || (name === "web_delete_injury_post" && input.force === true)) return send({ all_posts: true });
        const slugs = before ? [before] : await slugsFor(input, parseResult(result), lookup);
        if (slugs.length > 0) await send({ slugs });
        else logger.error("site refresh failed", { tool: name, error: "no slug for the changed post" });
      })().catch((err) => {
        logger.error("site refresh failed", { tool: name, error: err instanceof Error ? err.message : String(err) });
      });
      return result;
    };
    return original(...args.slice(0, -1), wrapped);
  };
  return server;
}
