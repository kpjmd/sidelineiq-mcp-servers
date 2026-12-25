import { describe, it, expect, vi, beforeEach } from "vitest";

const mockSql = vi.fn();
vi.mock("../src/shared/database.js", () => ({ getDatabase: () => mockSql }));
vi.stubEnv("DATABASE_URL", "postgresql://test:test@localhost:5432/test");

import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { registerWebTools } from "../src/servers/web/tools.js";
import { withInputKeyPolicy } from "../src/shared/input-key-policy.js";
import { LEDGER_TOOLS, POST_TOOLS, sendSiteRefresh, withSiteRefresh, type SiteRefresh } from "../src/servers/web/site-refresh.js";

const ID = "11111111-1111-4111-8111-111111111111";
type Out = { isError?: boolean; content: Array<{ type: "text"; text: string }> };
const ok = (data: unknown): Out => ({ content: [{ type: "text", text: JSON.stringify(data) }] });

async function connect(register: (s: McpServer) => void): Promise<Client> {
  const server = new McpServer({ name: "t", version: "1.0.0" }, { capabilities: { tools: {} } });
  register(server);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "c", version: "1.0.0" });
  await Promise.all([server.connect(b), client.connect(a)]);
  return client;
}

/** One fake tool, through a real client, with the wrapper in place. */
async function run(name: string, input: Record<string, unknown>, out: Out) {
  const sent: SiteRefresh[] = [];
  const lookup = vi.fn(async (id: string) => (id === ID ? "looked-up" : null));
  const client = await connect((s) => {
    withSiteRefresh(withInputKeyPolicy(s), lookup, async (b) => void sent.push(b));
    s.tool(name, "d", { post_id: z.string().optional(), force: z.boolean().optional() }, async () => out);
  });
  const result = await client.callTool({ name, arguments: input });
  await new Promise((r) => setTimeout(r, 5));
  return { sent, result, lookup };
}

describe("withSiteRefresh", () => {
  it("uses the slug in the result", async () => {
    expect((await run("web_create_injury_post", {}, ok({ post_id: ID, slug: "new-one" }))).sent).toEqual([{ slugs: ["new-one"] }]);
    expect((await run("web_approve_injury_post", {}, ok({ post: { slug: "approved" } }))).sent).toEqual([{ slugs: ["approved"] }]);
  });
  it("looks the slug up when the result has only an id", async () => {
    expect((await run("web_update_md_review", {}, ok({ post_id: ID }))).sent).toEqual([{ slugs: ["looked-up"] }]);
  });
  it("reads a deleted post's slug BEFORE the delete", async () => {
    const r = await run("web_delete_injury_post", { post_id: ID }, ok({ deleted: true, post_id: ID }));
    expect(r.sent).toEqual([{ slugs: ["looked-up"] }]);
    expect(r.lookup).toHaveBeenCalledTimes(1);
  });
  it("clears every post on a forced delete or a purge", async () => {
    expect((await run("web_delete_injury_post", { post_id: ID, force: true }, ok({ deleted: true }))).sent).toEqual([{ all_posts: true }]);
    expect((await run("web_purge_all_posts", {}, ok({}))).sent).toEqual([{ all_posts: true }]);
  });
  it("clears the ledger on a ledger write", async () => {
    expect((await run("web_decide_ledger_proposal", {}, ok({}))).sent).toEqual([{ ledger: true }]);
  });
  it("sends nothing for a failed write or a read", async () => {
    expect((await run("web_update_injury_post", { post_id: ID }, { ...ok("no"), isError: true })).sent).toEqual([]);
    expect((await run("web_get_post", { post_id: ID }, ok({ slug: "x" }))).sent).toEqual([]);
  });
  it("a refresh that throws does not fail the write", async () => {
    const client = await connect((s) => {
      withSiteRefresh(s, async () => "x", async () => { throw new Error("down"); });
      s.tool("web_create_injury_post", "d", {}, async () => ok({ slug: "x" }));
    });
    expect((await client.callTool({ name: "web_create_injury_post", arguments: {} })).isError).toBeFalsy();
  });
  it("every named tool exists, and the advertised tools are unchanged", async () => {
    const plain = await (await connect((s) => registerWebTools(withInputKeyPolicy(s)))).listTools();
    const wrapped = await (await connect((s) => registerWebTools(withSiteRefresh(withInputKeyPolicy(s), async () => null, async () => {})))).listTools();
    expect(wrapped).toEqual(plain);
    const names = new Set(plain.tools.map((t) => t.name));
    for (const n of [...POST_TOOLS, ...LEDGER_TOOLS]) expect(names.has(n), n).toBe(true);
  });
});

describe("sendSiteRefresh", () => {
  const env = { MCP_AUTH_SECRET: "s", SITE_URL: "https://x.test/" } as NodeJS.ProcessEnv;
  let f: ReturnType<typeof vi.fn>;
  beforeEach(() => { f = vi.fn(); vi.spyOn(process.stderr, "write").mockReturnValue(true); });
  const send = (e = env) => sendSiteRefresh({ slugs: ["a"] }, { fetchImpl: f as unknown as typeof fetch, env: e, delays: [0, 0] });

  it("posts with the shared secret and refuses redirects", async () => {
    f.mockResolvedValue(new Response("{}"));
    await send();
    const [url, init] = f.mock.calls[0];
    expect(url).toBe("https://x.test/api/revalidate");
    expect(init.headers.Authorization).toBe("Bearer s");
    expect(init.redirect).toBe("error");
  });
  it("retries an outage, not a refusal, and logs without the secret", async () => {
    f.mockImplementation(async () => new Response("", { status: 503 }));
    await send();
    expect(f).toHaveBeenCalledTimes(3);
    f.mockClear();
    f.mockImplementation(async () => new Response("", { status: 401 }));
    await send();
    expect(f).toHaveBeenCalledTimes(1);
    const log = vi.mocked(process.stderr.write).mock.calls.map((c) => String(c[0])).join("");
    expect(log).toContain("site refresh failed");
    expect(log).not.toContain("Bearer");
  });
  it("does nothing when off or without a secret", async () => {
    await send({ ...env, SITE_REFRESH_ENABLED: "false" });
    await send({ SITE_URL: "https://x.test" } as NodeJS.ProcessEnv);
    expect(f).not.toHaveBeenCalled();
  });
});
