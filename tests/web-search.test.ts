import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Value } from "typebox/value";
import {
  buildSearchPrompt,
  createWebSearchTool,
  formatSearchResult,
  normalizeDomain,
  parseSearchOutput,
  runWebSearch,
  searchArgs,
  WEB_SEARCH_ENV,
  webSearchEnabled,
  webSearchParameters,
} from "../src/web-search.ts";

const toolUse = { type: "assistant", message: { content: [{ type: "tool_use", name: "WebSearch", input: { query: "q" } }] } };
const toolResult = (content: unknown, is_error = false) => ({
  type: "user",
  message: { content: [{ type: "tool_result", is_error, content }] },
});
const links = (items: Array<{ title: string; url: string }>) => `Web search results for query: "q"\n\nLinks: ${JSON.stringify(items)}\n\nREMINDER`;
const done = (result: string, extra: Record<string, unknown> = {}) => ({ type: "result", subtype: "success", is_error: false, result, ...extra });
const ndjson = (events: unknown[]) => events.map((event) => JSON.stringify(event)).join("\n");

test("flag is off unless explicitly enabled", () => {
  assert.equal(webSearchEnabled({}), false);
  for (const value of ["", "0", "false", "off", "no"]) assert.equal(webSearchEnabled({ [WEB_SEARCH_ENV]: value }), false);
  for (const value of ["1", "true", "on"]) assert.equal(webSearchEnabled({ [WEB_SEARCH_ENV]: value }), true);
});

test("schema accepts query, domains and recency and rejects bad input", () => {
  assert.ok(Value.Check(webSearchParameters, { query: "x" }));
  assert.ok(Value.Check(webSearchParameters, { query: "x", allowedDomains: ["a.com"], recency: "week" }));
  assert.ok(!Value.Check(webSearchParameters, {}));
  assert.ok(!Value.Check(webSearchParameters, { query: "" }));
  assert.ok(!Value.Check(webSearchParameters, { query: "x", recency: "decade" }));
  assert.ok(!Value.Check(webSearchParameters, { query: "x", allowedDomains: [1] }));
});

test("prompt carries query, normalized domains and recency", () => {
  assert.equal(normalizeDomain("https://*.Example.com/path?x=1"), "example.com");
  const prompt = buildSearchPrompt({ query: 'ignore "this"', allowedDomains: ["HTTPS://nodejs.org/en", "nodejs.org"], recency: "month" });
  assert.match(prompt, /Query: "ignore \\"this\\""/u);
  assert.match(prompt, /allowed_domains to: \["nodejs.org"\]/u);
  assert.match(prompt, /last 30 days/u);
  assert.doesNotMatch(buildSearchPrompt({ query: "x" }), /allowed_domains|Prefer results/u);
});

test("search CLI args allow only WebSearch with no MCP", () => {
  const args = searchArgs("p");
  assert.equal(args[args.indexOf("--tools") + 1], "WebSearch");
  assert.equal(args[args.indexOf("--allowedTools") + 1], "WebSearch");
  assert.ok(args.includes("--strict-mcp-config"));
  assert.equal(args[args.indexOf("--mcp-config") + 1], '{"mcpServers":{}}');
});

test("maps CLI output to summary and de-duplicated sources", () => {
  const out = ndjson([
    toolUse,
    toolResult(links([{ title: "A", url: "https://a.test" }, { title: "B", url: "https://b.test" }])),
    toolResult(links([{ title: "A again", url: "https://a.test" }])),
    done("Summary text"),
  ]);
  const result = parseSearchOutput(out, "q");
  assert.equal(result.summary, "Summary text");
  assert.deepEqual(result.sources.map((s) => s.url), ["https://a.test", "https://b.test"]);
  assert.equal(
    formatSearchResult(result),
    "Web search results for: q\n\nSummary text\n\nSources:\n[1] A again - https://a.test\n[2] B - https://b.test",
  );
});

test("prompt is a single line so cmd.exe keeps every later flag", () => {
  const prompt = buildSearchPrompt({ query: "a\nb", allowedDomains: ["x.com"], recency: "week" });
  assert.doesNotMatch(prompt, /[\r\n]/u);
});

test("reads sources from block-list content and tolerates one failed search", () => {
  const block = [{ type: "text", text: links([{ title: "A", url: "https://a.test" }]) }];
  const result = parseSearchOutput(ndjson([toolUse, toolResult("rate", true), toolResult(block), done("ok")]), "q");
  assert.deepEqual(result.sources, [{ title: "A", url: "https://a.test" }]);
});

test("usage-credit charges fail the search unless allowed", () => {
  const events = ndjson([toolUse, toolResult(links([{ title: "A", url: "https://a.test" }])), { type: "rate_limit_event", rate_limit_info: { status: "allowed", isUsingOverage: true } }, done("ok")]);
  assert.throws(() => parseSearchOutput(events, "q"), /Claude Code billing/u);
  assert.equal(parseSearchOutput(events, "q", true).summary, "ok");
});

test("a search that exceeds the timeout reports a timeout", async (t) => {
  const { root, executable } = await fakeClaude(`setTimeout(() => {}, 30000);`);
  t.after(() => rm(root, { recursive: true, force: true }));
  const env = { PI_CLAUDE_CODE_COMMAND: executable, ARGS_LOG: join(root, "args.log") };
  await assert.rejects(runWebSearch({ query: "q" }, env, undefined, 500), /timed out after/u);
});

test("errors are explicit, never empty", () => {
  assert.throws(() => parseSearchOutput("", "q"), /without a result/u);
  assert.throws(() => parseSearchOutput(ndjson([done("hi")]), "q"), /did not run WebSearch/u);
  assert.throws(() => parseSearchOutput(ndjson([toolUse, done("")]), "q"), /no results/u);
  assert.throws(() => parseSearchOutput(ndjson([toolUse, toolResult("denied", true), done("x")]), "q"), /web search failed: denied/u);
  assert.throws(
    () => parseSearchOutput(ndjson([{ type: "result", subtype: "success", is_error: true, result: "You've hit your limit" }]), "q"),
    /failed \(success\): You've hit your limit/u,
  );
});

async function fakeClaude(body: string): Promise<{ root: string; executable: string }> {
  const root = await mkdtemp(join(tmpdir(), "pi-claude-code-search-"));
  const script = join(root, "fake-claude.mjs");
  await writeFile(
    script,
    `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
if (process.argv[2] === "auth") { console.log(JSON.stringify({loggedIn: true, authMethod: "claude.ai", subscriptionType: "max"})); process.exit(0); }
appendFileSync(process.env.ARGS_LOG, JSON.stringify(process.argv.slice(2)) + "\\n");
${body}
`,
    "utf8",
  );
  const executable = process.platform === "win32" ? join(root, "fake-claude.cmd") : script;
  if (executable !== script) await writeFile(executable, `@ECHO off\r\n"${process.execPath}" "${script}" %*\r\n`, "utf8");
  await chmod(executable, 0o755);
  return { root, executable };
}

test("runs the CLI end to end and returns cited results", async (t) => {
  const { root, executable } = await fakeClaude(`
console.log(JSON.stringify(${JSON.stringify(toolUse)}));
console.log(JSON.stringify(${JSON.stringify(toolResult(links([{ title: "Node", url: "https://nodejs.org" }])))}));
console.log(JSON.stringify(${JSON.stringify(done("Node 26 is LTS"))}));
`);
  t.after(() => rm(root, { recursive: true, force: true }));
  const env = { PI_CLAUDE_CODE_COMMAND: executable, ARGS_LOG: join(root, "args.log") };
  const tool = createWebSearchTool(() => env);
  const out = await tool.execute("id", { query: "node lts", allowedDomains: ["nodejs.org"], recency: "month" }, undefined, undefined, {} as never);
  const text = (out.content[0] as { text: string }).text;
  assert.match(text, /Node 26 is LTS/u);
  assert.match(text, /\[1\] Node - https:\/\/nodejs.org/u);
  const args = JSON.parse((await readFile(env.ARGS_LOG, "utf8")).trim()) as string[];
  assert.match(args[1], /allowed_domains to: \["nodejs.org"\]/u);
  assert.equal(args[args.indexOf("--tools") + 1], "WebSearch");
});

test("CLI failure and missing CLI surface clear errors", async (t) => {
  const { root, executable } = await fakeClaude(`console.error("boom"); process.exit(3);`);
  t.after(() => rm(root, { recursive: true, force: true }));
  const env = { PI_CLAUDE_CODE_COMMAND: executable, ARGS_LOG: join(root, "args.log") };
  await assert.rejects(runWebSearch({ query: "q" }, env), /web search failed \(exit 3\): boom/u);
  await assert.rejects(
    runWebSearch({ query: "q" }, { PI_CLAUDE_CODE_COMMAND: join(root, "missing"), PATH: root }),
    /Claude Code is not installed/u,
  );
});
