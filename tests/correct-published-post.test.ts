import { describe, it, expect, vi, beforeEach } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { z } from "zod";

const mockSql = vi.fn();
vi.mock("../src/shared/database.js", () => ({
  getDatabase: () => mockSql,
}));
vi.mock("../src/servers/web/linter-classifier.js", () => ({
  classifierConfigured: vi.fn(() => false),
  classifyDeskPost: vi.fn(),
}));
vi.stubEnv("DATABASE_URL", "postgresql://test:test@localhost:5432/test");

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerWebTools } from "../src/servers/web/tools.js";
import { withInputKeyPolicy } from "../src/shared/input-key-policy.js";

/**
 * web_correct_published_post against a RECORDED row: the live Anthony Edwards
 * post as web_get_post returned it on 2026-12-21, wrong surgery date and all.
 * Every call goes through inputSchema.parse() first, under the strict key policy.
 */

type Row = Record<string, unknown>;
const recorded = JSON.parse(
  readFileSync(resolve(__dirname, "fixtures/injury-post-published-row.json"), "utf8"),
) as Row;

const MD = "11111111-1111-4111-8111-111111111111";
const ADMIN = "22222222-2222-4222-8222-222222222222";
const NAMELESS = "33333333-3333-4333-8333-333333333333";
const NAMED_SYSTEM = "44444444-4444-4444-8444-444444444444";

interface RegisteredTool {
  handler: (args: Row, extra: unknown) => Promise<unknown>;
  inputSchema: z.ZodObject<z.ZodRawShape>;
}

function tool(): RegisteredTool {
  const server = new McpServer({ name: "test-web", version: "1.0.0" }, { capabilities: { tools: {} } });
  registerWebTools(withInputKeyPolicy(server, "strict"));
  return (server as unknown as { _registeredTools: Record<string, RegisteredTool> })._registeredTools[
    "web_correct_published_post"
  ];
}

async function call(args: Row): Promise<{ isError?: boolean; text: string }> {
  const t = tool();
  const res = (await t.handler(t.inputSchema.parse(args) as Row, {})) as {
    isError?: boolean;
    content: { text: string }[];
  };
  return { isError: res.isError, text: res.content[0].text };
}

let stored: Row | null;
/** The one write statement, as text plus its interpolated values. */
let writes: Array<{ q: string; values: unknown[] }>;
let writeMatches: boolean;

beforeEach(() => {
  stored = structuredClone(recorded);
  writes = [];
  writeMatches = true;
  mockSql.mockReset().mockImplementation(async (strings: TemplateStringsArray, ...values: unknown[]) => {
    const q = strings.join("?").replace(/\s+/g, " ").trim();
    if (/FROM users WHERE id/.test(q)) {
      const users: Record<string, Row> = {
        [MD]: { id: MD, role: "md", name: "Dr. Test" },
        [ADMIN]: { id: ADMIN, role: "admin", name: "Admin" },
        [NAMELESS]: { id: NAMELESS, role: "md", name: null },
        [NAMED_SYSTEM]: { id: NAMED_SYSTEM, role: "md", name: "System" },
      };
      return users[values[0] as string] ? [users[values[0] as string]] : [];
    }
    if (/^SELECT \* FROM injury_posts WHERE id/.test(q)) return stored ? [structuredClone(stored)] : [];
    if (/^WITH prev AS/.test(q)) {
      writes.push({ q, values });
      return writeMatches ? [{ ...stored, version: 3, correction_count: 1, audit_id: "audit-1" }] : [];
    }
    throw new Error(`unexpected SQL: ${q}`);
  });
});

const VALID = {
  post_id: recorded.id as string,
  expected_version: 2,
  corrector_user_id: MD,
  correction_note: "Corrected December 21, 2026. The surgery was October 29.",
  headline: "Correction: Anthony Edwards had surgery on Oct. 29",
  clinical_summary: "Anthony Edwards remains out.",
  injury_type: "Right knee arthroscopic debridement",
  injury_date: "2026-10-29",
  return_to_play_min_weeks: 4,
  return_to_play_max_weeks: 12,
  rtp_probability_week_2: 0.03,
  rtp_probability_week_4: 0.25,
  rtp_probability_week_8: 0.75,
};

/** The SET list of the update, by column. */
function setColumns(q: string): string[] {
  const set = q.slice(q.indexOf("UPDATE injury_posts p SET") + 25, q.indexOf(" FROM prev WHERE p.id"));
  return [...set.matchAll(/(?:^|, )\s*([a-z_0-9]+) = /g)].map((m) => m[1]);
}

describe("web_correct_published_post", () => {
  it("puts the note above the replacement article and returns the previous row", async () => {
    const res = await call(VALID);
    expect(res.isError).toBeFalsy();
    const out = JSON.parse(res.text);
    expect(out.audit_id).toBe("audit-1");
    expect(out.post.audit_id).toBeUndefined();
    expect(out.previous.clinical_summary).toBe(recorded.clinical_summary);

    expect(writes).toHaveLength(1);
    expect(writes[0].values).toContain(`${VALID.correction_note}\n\n${VALID.clinical_summary}`);
  });

  it("puts the note above the stored article when no replacement is given", async () => {
    await call({ post_id: VALID.post_id, expected_version: 2, corrector_user_id: MD, correction_note: "Note." });
    expect(writes[0].values).toContain(`Note.\n\n${recorded.clinical_summary}`);
    // Every other field falls through COALESCE to its stored value.
    expect(writes[0].values.filter((v) => v === null)).toHaveLength(8);
  });

  it("writes the audit row, with the whole previous row, in the same statement", async () => {
    await call(VALID);
    const { q } = writes[0];
    expect(q).toContain("INSERT INTO audit_log");
    expect(q).toContain("'previous', to_jsonb(prev)");
    expect(q).toMatch(/SELECT 'md', \?, 'injury_post', prev\.id, 'published_post_corrected'/);
    expect(writes[0].values).toContain("Dr. Test");
  });

  it("changes only the correctable columns and its own bookkeeping", async () => {
    await call(VALID);
    expect(setColumns(writes[0].q)).toEqual([
      "headline",
      "clinical_summary",
      "injury_type",
      "injury_date",
      "return_to_play_min_weeks",
      "return_to_play_max_weeks",
      "rtp_probability_week_2",
      "rtp_probability_week_4",
      "rtp_probability_week_8",
      "corrected_at",
      "correction_count",
      "version",
      "updated_at",
    ]);
  });

  it("re-checks status and version inside the statement", async () => {
    await call(VALID);
    expect(writes[0].q).toContain("status = 'PUBLISHED' AND version = ? FOR UPDATE");
    writeMatches = false;
    const res = await call(VALID);
    expect(res.isError).toBe(true);
    expect(res.text).toContain("changed concurrently");
  });

  it("refuses a repeat call on the version", async () => {
    stored!.version = 3;
    const res = await call(VALID);
    expect(res.isError).toBe(true);
    expect(res.text).toContain("at version 3, not 2");
    expect(writes).toHaveLength(0);
  });

  it.each(["PENDING_REVIEW", "REJECTED", "SUPERSEDED"])("refuses a %s post", async (status) => {
    stored!.status = status;
    const res = await call(VALID);
    expect(res.isError).toBe(true);
    expect(res.text).toContain("not PUBLISHED");
    expect(writes).toHaveLength(0);
  });

  it("refuses a missing post", async () => {
    stored = null;
    expect((await call(VALID)).text).toContain("not found");
    expect(writes).toHaveLength(0);
  });

  it.each([
    ["an unknown user", "55555555-5555-4555-8555-555555555555", "not found"],
    ["a non-MD", ADMIN, "not 'md'"],
    ["an MD with no name", NAMELESS, "no usable name"],
    ["a user named system", NAMED_SYSTEM, "no usable name"],
  ])("refuses %s before reading or writing the post", async (_label, id, message) => {
    const res = await call({ ...VALID, corrector_user_id: id });
    expect(res.isError).toBe(true);
    expect(res.text).toContain(message);
    expect(writes).toHaveLength(0);
  });

  it("refuses a window inverted against the STORED other bound", async () => {
    const { return_to_play_max_weeks: _max, ...rest } = VALID;
    const res = await call({ ...rest, return_to_play_min_weeks: 100 });
    expect(res.isError).toBe(true);
    expect(res.text).toContain("100-78");
    expect(writes).toHaveLength(0);
  });

  it("holds the input rules in the schema", () => {
    const { inputSchema } = tool();
    const ok = (patch: Row) => inputSchema.safeParse({ ...VALID, ...patch }).success;
    expect(ok({})).toBe(true);
    expect(ok({ corrector_user_id: "system" })).toBe(false);
    expect(ok({ corrector_user_id: "" })).toBe(false);
    expect(ok({ correction_note: "   " })).toBe(false);
    expect(ok({ correction_note: undefined })).toBe(false);
    expect(ok({ expected_version: undefined })).toBe(false);
    expect(ok({ headline: "x".repeat(120) })).toBe(true);
    expect(ok({ headline: "x".repeat(121) })).toBe(false);
    expect(ok({ injury_date: "2026-10" })).toBe(false);
    expect(ok({ rtp_probability_week_2: 75 })).toBe(false);
    for (const key of ["status", "slug", "twitter_id", "farcaster_hash", "created_at", "md_review_required"]) {
      expect(ok({ [key]: "x" })).toBe(false);
    }
  });
});
