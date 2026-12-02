import assert from "node:assert/strict";
import { test } from "node:test";
import { FlowUsClient } from "../src/api/client";
import { FlowUsApiError, explainFlowUsError } from "../src/api/errors";
import type { HttpClient } from "../src/api/http";
import { allowsWorkspaceDirectory } from "../src/api/scope";
import { FLOWUS_RATE, RequestBudget, retryDelayMs, type Clock } from "../src/core/budget";
import { runSync } from "../src/core/engine";
import { buildNote, inspectNote, parseFrontmatter } from "../src/core/frontmatter";
import type { DatabaseSnapshot, FlowNode, FlowUsSource, Identity, NoteStore, StoredFile } from "../src/core/model";
import { sanitizeDest, splitRootIds } from "../src/core/paths";
import { mindMapToMarkdown, propertyToText } from "../src/core/render";

class ManualClock implements Clock {
  t = 0;
  now(): number {
    return this.t;
  }
  async sleep(ms: number): Promise<void> {
    this.t += ms;
  }
}

class MemoryStore implements NoteStore {
  files = new Map<string, string>();
  async list(destFolder: string): Promise<StoredFile[]> {
    return [...this.files.entries()]
      .filter(([path]) => path === destFolder || path.startsWith(`${destFolder}/`))
      .map(([path, content]) => ({ path, content }));
  }
  async write(path: string, content: string): Promise<void> {
    this.files.set(path, content);
  }
  async remove(path: string): Promise<void> {
    this.files.delete(path);
  }
  async ensureFolder(): Promise<void> {}
  async cleanupEmptyDirs(): Promise<void> {}
}

function node(partial: Pick<FlowNode, "id" | "title" | "pageType"> & Partial<FlowNode>): FlowNode {
  return {
    parentId: null,
    url: `https://flowus.cn/${partial.id}`,
    lastEditedTime: "2026-04-01T00:00:00.000Z",
    hasChildren: false,
    icon: null,
    inTrash: false,
    isRecord: false,
    ...partial,
  };
}

function identity(overrides: Partial<Identity> = {}): Identity {
  return {
    botName: "同步机器人",
    workspaceId: "ws",
    workspaceName: "演示空间",
    resourceScope: "pages",
    useWorkspaceDirectory: false,
    scopes: ["pages.read", "blocks.read", "databases.read"],
    exportDisabled: false,
    planType: "team",
    canReadPages: true,
    canReadBlocks: true,
    canReadDatabases: true,
    ...overrides,
  };
}

class TreeSource implements FlowUsSource {
  identified = 0;
  rootListed = 0;
  markdownReads: string[] = [];
  children = new Map<string, FlowNode[]>();
  roots: FlowNode[] = [];
  nodes = new Map<string, FlowNode>();
  databases = new Map<string, DatabaseSnapshot>();
  markdown = new Map<string, string>();
  childError: { id: string; error: Error } | null = null;
  info = identity();

  async identify(): Promise<Identity> {
    this.identified += 1;
    return this.info;
  }
  async listRoots(): Promise<FlowNode[]> {
    this.rootListed += 1;
    return this.roots;
  }
  async listChildren(parentId: string): Promise<FlowNode[]> {
    if (this.childError?.id === parentId) throw this.childError.error;
    return this.children.get(parentId) ?? [];
  }
  async getNode(pageId: string): Promise<FlowNode> {
    const found = this.nodes.get(pageId);
    if (!found) throw new FlowUsApiError(404, "not_found", "找不到页面");
    return { ...found, hasChildren: true };
  }
  async readMarkdown(pageId: string): Promise<string> {
    this.markdownReads.push(pageId);
    return this.markdown.get(pageId) ?? "";
  }
  async readMindMap(): Promise<string> {
    return mindMapToMarkdown("路线", [{ rich_text: [{ plain_text: "研发" }], children: [] }]);
  }
  async readDatabase(databaseId: string): Promise<DatabaseSnapshot> {
    const found = this.databases.get(databaseId);
    if (!found) throw new FlowUsApiError(404, "not_found", "找不到多维表");
    return found;
  }
}

const FOLDER = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const PAGE = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const DB = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const ROW = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";

function happySource(): TreeSource {
  const source = new TreeSource();
  const folder = node({
    id: FOLDER,
    title: "项目",
    pageType: "folder",
    hasChildren: true,
    icon: "📁",
    lastEditedTime: "2026-04-01T00:00:00.000Z",
  });
  const page = node({
    id: PAGE,
    title: "需求",
    pageType: "page",
    parentId: FOLDER,
    lastEditedTime: "2026-04-02T00:00:00.000Z",
  });
  const database = node({
    id: DB,
    title: "任务",
    pageType: "database",
    lastEditedTime: "2026-04-03T00:00:00.000Z",
  });
  const row = node({
    id: ROW,
    title: "完成 MCP",
    pageType: "page",
    parentId: DB,
    lastEditedTime: "2026-04-04T00:00:00.000Z",
    isRecord: true,
    cells: { 名称: "完成 MCP", 状态: "进行中" },
  });
  source.roots = [folder, database];
  source.nodes.set(PAGE, page);
  source.nodes.set(FOLDER, folder);
  source.children.set(FOLDER, [page]);
  source.children.set(DB, []);
  source.markdown.set(FOLDER, "文件夹说明");
  source.markdown.set(PAGE, "# 需求\n\n正文");
  source.markdown.set(ROW, "记录正文");
  source.databases.set(DB, {
    id: DB,
    title: "任务",
    description: "本周任务",
    url: `https://flowus.cn/${DB}`,
    lastEditedTime: "2026-04-03T00:00:00.000Z",
    columns: ["名称", "状态"],
    rows: [{ id: ROW, title: "完成 MCP", cells: { 名称: "完成 MCP", 状态: "进行中" }, node: row }],
  });
  return source;
}

async function syncTree(source: TreeSource, store: MemoryStore) {
  return runSync({
    source,
    store,
    destFolder: "FlowUs",
    perRecordNotes: true,
    now: () => "2026-04-05T00:00:00.000Z",
    mode: { type: "all" },
  });
}

test("rate budget stays at 120 per minute and 4 concurrent", () => {
  assert.equal(FLOWUS_RATE.perMinute, 120);
  assert.equal(FLOWUS_RATE.maxConcurrent, 4);
  assert.equal(FLOWUS_RATE.minGapMs, 500);
});

test("budget spaces requests and waits out the window", async () => {
  const clock = new ManualClock();
  const gap = new RequestBudget({ clock, minGapMs: 500, limit: 10, windowMs: 60_000, maxConcurrent: 4 });
  await gap.acquire();
  gap.release();
  await gap.acquire();
  gap.release();
  assert.equal(clock.t, 500);

  const windowClock = new ManualClock();
  const limited = new RequestBudget({ clock: windowClock, minGapMs: 0, limit: 2, windowMs: 1000, maxConcurrent: 4 });
  await limited.acquire();
  limited.release();
  await limited.acquire();
  limited.release();
  await limited.acquire();
  limited.release();
  assert.ok(windowClock.t >= 1000);
});

test("budget does not hand out more than the concurrency cap", async () => {
  const budget = new RequestBudget({
    clock: new ManualClock(),
    minGapMs: 0,
    limit: 20,
    windowMs: 60_000,
    maxConcurrent: 2,
  });
  await budget.acquire();
  await budget.acquire();
  let finished = false;
  const third = budget.acquire().then(() => {
    finished = true;
  });
  assert.equal(finished, false);
  budget.release();
  await third;
  assert.equal(finished, true);
  budget.release();
  budget.release();
});

test("retry delay honors Retry-After and never retries immediately", () => {
  assert.equal(retryDelayMs({ "retry-after": "2" }, 1, 0), 2000);
  assert.ok(retryDelayMs({ "retry-after": "0" }, 1, 0) >= 1000);
  assert.ok(retryDelayMs({}, 1, 0) >= 1000);
  assert.equal(retryDelayMs({ "Retry-After": "5" }, 2, 0), 5000);
});

test("chinese errors cover auth, free plan, page permission, and network", () => {
  assert.match(explainFlowUsError(401, "unauthorized", "", "auth"), /授权码无效/);
  assert.match(explainFlowUsError(403, "forbidden", "free plan", "generic"), /免费/);
  assert.match(explainFlowUsError(403, "forbidden", "", "auth"), /个人免费版或团队免费版/);
  assert.match(explainFlowUsError(403, "forbidden", "机器人没有访问该页面", "page"), /机器人没有访问指定页面的权限/);
  assert.match(explainFlowUsError(403, "forbidden", "missing scope pages.read", "page"), /读取内容/);
  assert.match(explainFlowUsError(0, "network", "", "generic"), /网络请求失败/);
  assert.match(explainFlowUsError(429, "rate_limited", "", "generic"), /429/);
});

test("frontmatter roundtrip detects local edits", () => {
  const content = buildNote(
    {
      flowus_id: PAGE,
      flowus_type: "page",
      flowus_url: "https://flowus.cn/page",
      flowus_parent: "workspace",
      flowus_last_edited: "2026-04-02T00:00:00.000Z",
    },
    "# 需求\n\n正文",
    "2026-04-05T00:00:00.000Z",
  );
  const inspected = inspectNote("FlowUs/需求.md", content);
  assert.equal(inspected.locallyEdited, false);
  assert.equal(inspected.flowusId, PAGE);
  const parsed = parseFrontmatter(content);
  assert.equal(parsed?.data.flowus_body_hash, inspected.fingerprint);
  const edited = content.replace("正文", "我改过");
  assert.equal(inspectNote("FlowUs/需求.md", edited).locallyEdited, true);
});

test("destination path cannot escape the vault", () => {
  assert.equal(sanitizeDest("../秘密"), "秘密");
  assert.equal(sanitizeDest("a/../../b"), "a/b");
  assert.equal(sanitizeDest(""), "FlowUs");
  assert.equal(sanitizeDest("FlowUs/项目"), "FlowUs/项目");
  const ids = splitRootIds("not-a-uuid\nbbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb");
  assert.deepEqual(ids.invalid, ["not-a-uuid"]);
  assert.equal(ids.ids.length, 1);
});

test("property text and mind map markdown", () => {
  assert.equal(propertyToText({ type: "select", select: { name: "进行中" } }), "进行中");
  assert.equal(propertyToText({ type: "number", number: null, parse_error: { raw_text: "不是数字" } }), "不是数字");
  assert.equal(propertyToText({ type: "checkbox", checkbox: true }), "是");
  const markdown = mindMapToMarkdown([{ plain_text: "路线" }], [
    { rich_text: [{ plain_text: "研发" }], children: [{ rich_text: [{ plain_text: "接口" }], children: [] }] },
  ]);
  assert.match(markdown, /# 路线/);
  assert.match(markdown, /- 研发/);
  assert.match(markdown, / {2}- 接口/);
});

test("unknown resource scope does not enable the workspace directory", () => {
  assert.equal(allowsWorkspaceDirectory(undefined, "workspace"), false);
  assert.equal(allowsWorkspaceDirectory("pages", "workspace"), false);
  assert.equal(allowsWorkspaceDirectory("workspace", "pages"), false);
  assert.equal(allowsWorkspaceDirectory("workspace", "workspace"), true);
  assert.equal(allowsWorkspaceDirectory("workspace", undefined), true);
});

test("page-scoped token lists authorized roots instead of the sidebar", async () => {
  const calls: string[] = [];
  const http = scriptedHttp(calls, (url) => {
    const path = new URL(url).pathname;
    if (path === "/v2/users/me") {
      return { status: 200, headers: { "x-resource-scope": "pages" }, json: bot() };
    }
    if (path === "/v2/workspace") return { status: 200, json: workspace("pages") };
    if (path.startsWith("/v2/workspace/")) throw new Error(`不应调用侧边栏接口 ${path}`);
    if (path === "/v2/pages") {
      return {
        status: 200,
        json: {
          object: "list",
          results: [listNode("11111111-1111-4111-8111-111111111111", "已授权")],
          next_cursor: null,
          has_more: false,
        },
      };
    }
    throw new Error(`意外请求 ${path}`);
  });
  const client = quietClient(http);
  const who = await client.identify();
  assert.equal(who.useWorkspaceDirectory, false);
  const roots = await client.listRoots();
  assert.equal(roots.length, 1);
  assert.equal(roots[0]?.title, "已授权");
  assert.equal(calls.some((call) => call.includes("/v2/workspace/pages")), false);
});

test("missing scope header does not call workspace directory even if credential says workspace", async () => {
  const calls: string[] = [];
  const http = scriptedHttp(calls, (url) => {
    const path = new URL(url).pathname;
    if (path === "/v2/users/me") return { status: 200, headers: {}, json: bot() };
    if (path === "/v2/workspace") return { status: 200, json: workspace("workspace") };
    if (path === "/v2/pages") return { status: 200, json: { object: "list", results: [], next_cursor: null, has_more: false } };
    throw new Error(`意外请求 ${path}`);
  });
  const client = quietClient(http);
  const who = await client.identify();
  assert.equal(who.useWorkspaceDirectory, false);
  await client.listRoots();
  assert.equal(calls.some((call) => call.includes("/v2/workspace/pages")), false);
});

test("workspace scope paginates sidebar sections", async () => {
  const calls: string[] = [];
  const http = scriptedHttp(calls, (url) => {
    const parsed = new URL(url);
    if (parsed.pathname === "/v2/users/me") {
      return { status: 200, headers: { "x-resource-scope": "workspace" }, json: bot() };
    }
    if (parsed.pathname === "/v2/workspace") return { status: 200, json: workspace("workspace") };
    if (parsed.pathname === "/v2/workspace/pages") {
      return {
        status: 200,
        json: {
          object: "workspace_directory",
          favorites: emptyList(),
          shared: emptyList(),
          private: emptyList(),
          team: { object: "list", results: [listNode("11111111-1111-4111-8111-111111111111", "一")], next_cursor: "c1", has_more: true },
        },
      };
    }
    if (parsed.pathname === "/v2/workspace/pages/team") {
      assert.equal(parsed.searchParams.get("start_cursor"), "c1");
      assert.equal(parsed.searchParams.get("page_size"), "100");
      return {
        status: 200,
        json: {
          object: "list",
          results: [listNode("22222222-2222-4222-8222-222222222222", "二")],
          next_cursor: null,
          has_more: false,
        },
      };
    }
    throw new Error(`意外请求 ${parsed.pathname}`);
  });
  const client = quietClient(http);
  await client.identify();
  const roots = await client.listRoots();
  assert.deepEqual(roots.map((item) => item.title), ["一", "二"]);
});

test("page list follows next_cursor", async () => {
  const calls: string[] = [];
  const http = scriptedHttp(calls, (url) => {
    const parsed = new URL(url);
    if (parsed.pathname === "/v2/users/me") return { status: 200, headers: { "x-resource-scope": "pages" }, json: bot() };
    if (parsed.pathname === "/v2/workspace") return { status: 200, json: workspace("pages") };
    if (parsed.pathname === "/v2/pages") {
      const cursor = parsed.searchParams.get("start_cursor");
      if (!cursor) {
        return {
          status: 200,
          json: { object: "list", results: [listNode("11111111-1111-4111-8111-111111111111", "第一页")], next_cursor: "abc", has_more: true },
        };
      }
      assert.equal(cursor, "abc");
      return {
        status: 200,
        json: { object: "list", results: [listNode("22222222-2222-4222-8222-222222222222", "第二页")], next_cursor: null, has_more: false },
      };
    }
    throw new Error(parsed.pathname);
  });
  const client = quietClient(http);
  await client.identify();
  const roots = await client.listRoots();
  assert.deepEqual(roots.map((item) => item.title), ["第一页", "第二页"]);
});

test("429 waits for Retry-After and does not echo the token", async () => {
  const token = "test-token-0123456789";
  const clock = new ManualClock();
  const times: number[] = [];
  let hits = 0;
  const http: HttpClient = {
    async request(input) {
      times.push(clock.t);
      assert.equal(input.headers.Authorization, `Bearer ${token}`);
      hits += 1;
      if (hits === 1) {
        const headers: Record<string, string> = { "retry-after": "2" };
        return {
          status: 429,
          headers,
          body: JSON.stringify({ code: "rate_limited", message: token }),
        };
      }
      if (new URL(input.url).pathname === "/v2/users/me") {
        const headers: Record<string, string> = { "x-resource-scope": "pages" };
        return { status: 200, headers, body: JSON.stringify(bot()) };
      }
      const headers: Record<string, string> = {};
      return {
        status: 403,
        headers,
        body: JSON.stringify({ code: "forbidden", message: `免费计划 ${token}`, request_id: "req_test" }),
      };
    },
  };
  const client = new FlowUsClient({
    http,
    token,
    clock,
    budget: new RequestBudget({ clock, minGapMs: 0, limit: 1000, windowMs: 60_000, maxConcurrent: 4 }),
  });
  await assert.rejects(
    () => client.identify(),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /免费/);
      assert.equal(error.message.includes(token), false);
      return true;
    },
  );
  assert.ok(times[1] - times[0] >= 2000);
});

test("sync writes the tree once and skips unchanged, local edits, and foreign notes", async () => {
  const source = happySource();
  const store = new MemoryStore();
  const first = await syncTree(source, store);
  assert.equal(first.created, 4);
  assert.equal(first.failed, 0);
  assert.ok(store.files.has("FlowUs/项目.md"));
  assert.ok(store.files.has("FlowUs/项目/需求.md"));
  assert.ok(store.files.has("FlowUs/任务.md"));
  assert.ok(store.files.has("FlowUs/任务/完成 MCP.md"));
  assert.match(store.files.get("FlowUs/项目.md") ?? "", /flowus_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"/);
  assert.match(store.files.get("FlowUs/项目.md") ?? "", /flowus_icon: "📁"/);
  assert.match(store.files.get("FlowUs/项目/需求.md") ?? "", /正文/);
  assert.match(store.files.get("FlowUs/任务.md") ?? "", /\[\[FlowUs\/任务\/完成 MCP\|完成 MCP\]\]/);
  assert.match(store.files.get("FlowUs/任务/完成 MCP.md") ?? "", /记录正文/);
  assert.match(store.files.get("FlowUs/任务/完成 MCP.md") ?? "", /进行中/);
  assert.equal(inspectNote("FlowUs/项目/需求.md", store.files.get("FlowUs/项目/需求.md") ?? "").locallyEdited, false);

  const readsAfterFirst = source.markdownReads.length;
  const second = await syncTree(source, store);
  assert.equal(second.created, 0);
  assert.equal(second.updated, 0);
  assert.equal(second.unchanged, 4);
  assert.equal(source.markdownReads.length, readsAfterFirst);

  store.files.set("FlowUs/项目/需求.md", (store.files.get("FlowUs/项目/需求.md") ?? "").replace("正文", "我改过"));
  const third = await syncTree(source, store);
  assert.equal(third.skippedLocal, 1);
  assert.match(store.files.get("FlowUs/项目/需求.md") ?? "", /我改过/);

  store.files.set("FlowUs/外来.md", "这是我自己的笔记");
  const foreign = new TreeSource();
  foreign.roots = [node({ id: "ffffffff-ffff-4fff-8fff-ffffffffffff", title: "外来", pageType: "page" })];
  foreign.markdown.set("ffffffff-ffff-4fff-8fff-ffffffffffff", "远端正文");
  const collided = await syncTree(foreign, store);
  assert.equal(collided.failed, 0);
  assert.equal(store.files.get("FlowUs/外来.md"), "这是我自己的笔记");
  assert.ok([...store.files.keys()].some((path) => path.startsWith("FlowUs/外来 ") && path.endsWith(".md")));
});

test("export disabled and auth failures stop before writing", async () => {
  const source = happySource();
  source.info = identity({ exportDisabled: true });
  const store = new MemoryStore();
  await assert.rejects(() => syncTree(source, store), /export_disabled/);
  assert.equal(source.rootListed, 0);
  assert.equal(store.files.size, 0);

  const denied = happySource();
  denied.childError = {
    id: FOLDER,
    error: new FlowUsApiError(403, "forbidden", explainFlowUsError(403, "forbidden", "permission", "page")),
  };
  const partial = await syncTree(denied, store);
  assert.match(partial.summary, /机器人没有访问指定页面的权限/);
  assert.ok(partial.failed >= 1);
  assert.equal(store.files.has("FlowUs/项目/需求.md"), false);

  const expired = happySource();
  expired.childError = {
    id: FOLDER,
    error: new FlowUsApiError(401, "unauthorized", explainFlowUsError(401, "unauthorized", "", "auth")),
  };
  const empty = new MemoryStore();
  await assert.rejects(() => syncTree(expired, empty), /授权码无效/);
  assert.equal(empty.files.size, 0);
});

test("database query follows start_cursor and keeps only read requests", async () => {
  const bodies: string[] = [];
  const calls: string[] = [];
  const http = scriptedHttp(calls, (url) => {
    const path = new URL(url).pathname;
    if (path === "/v2/users/me") return { status: 200, headers: { "x-resource-scope": "pages" }, json: bot() };
    if (path === "/v2/workspace") return { status: 200, json: workspace("pages") };
    if (path === "/v2/databases/dddddddd-dddd-4ddd-8ddd-dddddddddddd") {
      return {
        status: 200,
        json: {
          object: "database",
          id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
          title: [{ plain_text: "任务" }],
          description: [],
          url: "https://flowus.cn/db",
          last_edited_time: "2026-04-03T00:00:00.000Z",
          properties: {
            名称: { id: "title", type: "title", name: "名称" },
            状态: { id: "status", type: "select", name: "状态" },
          },
        },
      };
    }
    throw new Error(path);
  });
  const querying: HttpClient = {
    async request(input) {
      calls.push(`${input.method} ${input.url}`);
      if (input.body) bodies.push(input.body);
      if (input.method !== "GET" && input.method !== "POST") throw new Error(`意外方法 ${input.method}`);
      if (input.method === "POST") {
        const payload = JSON.parse(input.body ?? "{}") as { start_cursor?: string; page_size?: number };
        assert.equal(payload.page_size, 100);
        if (!payload.start_cursor) {
          return {
            status: 200,
            headers: {},
            body: JSON.stringify({
              object: "list",
              results: [record("11111111-1111-4111-8111-111111111111", "甲")],
              next_cursor: "row-2",
              has_more: true,
            }),
          };
        }
        assert.equal(payload.start_cursor, "row-2");
        return {
          status: 200,
          headers: {},
          body: JSON.stringify({
            object: "list",
            results: [record("22222222-2222-4222-8222-222222222222", "乙")],
            next_cursor: null,
            has_more: false,
          }),
        };
      }
      const response = (http as HttpClient).request(input);
      return response;
    },
  };
  const client = quietClient(querying);
  await client.identify();
  const snapshot = await client.readDatabase("dddddddd-dddd-4ddd-8ddd-dddddddddddd");
  assert.deepEqual(snapshot.columns, ["名称", "状态"]);
  assert.deepEqual(
    snapshot.rows.map((row) => row.title),
    ["甲", "乙"],
  );
  assert.equal(snapshot.rows[0]?.cells["状态"], "进行中");
  assert.equal(bodies.length, 2);
  assert.equal(calls.some((call) => call.startsWith("PATCH") || call.startsWith("DELETE")), false);
});

test("current page sync refuses notes outside the destination folder", async () => {
  const source = happySource();
  await assert.rejects(
    () =>
      runSync({
        source,
        store: new MemoryStore(),
        destFolder: "FlowUs",
        perRecordNotes: true,
        mode: { type: "page", pageId: PAGE, anchorPath: "其他/需求.md" },
      }),
    /同步目录/,
  );
  assert.equal(source.identified, 0);
});

function record(id: string, title: string) {
  return {
    object: "page",
    id,
    page_type: "page",
    parent: { type: "database_id", database_id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd" },
    in_trash: false,
    url: `https://flowus.cn/${id}`,
    last_edited_time: "2026-04-04T00:00:00.000Z",
    properties: {
      名称: { type: "title", title: [{ plain_text: title }] },
      状态: { type: "select", select: { name: "进行中" } },
    },
  };
}

function bot() {
  return {
    object: "bot_user",
    id: "20202020-2020-4020-8020-202020202020",
    name: "同步机器人",
    workspace_id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
    workspace_name: "演示空间",
    capabilities: { "pages.read": true, "blocks.read": true, "databases.read": true },
    type: "integration",
  };
}

function workspace(scope: string) {
  return {
    object: "workspace",
    id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
    name: "演示空间",
    plan_type: "team",
    settings: { export_disabled: false, backlink_enabled: true, ai_enabled: true, public_share_disabled: false },
    credential: {
      resource_scope: scope,
      delegating_user_id: null,
      is_guest: false,
      scopes: ["pages.read", "blocks.read", "databases.read"],
    },
  };
}

function emptyList() {
  return { object: "list", results: [], next_cursor: null, has_more: false };
}

function listNode(id: string, title: string) {
  return {
    object: "page",
    id,
    page_type: "page",
    title,
    icon: null,
    parent: { type: "workspace", workspace: true },
    url: `https://flowus.cn/${id}`,
    created_time: "2026-04-01T00:00:00.000Z",
    last_edited_time: "2026-04-02T00:00:00.000Z",
    has_children: false,
  };
}

function scriptedHttp(
  calls: string[],
  handle: (url: string) => { status: number; headers?: Record<string, string>; json: unknown },
): HttpClient {
  return {
    async request(input) {
      calls.push(`${input.method} ${input.url}`);
      const response = handle(input.url);
      return { status: response.status, headers: response.headers ?? {}, body: JSON.stringify(response.json) };
    },
  };
}

function quietClient(http: HttpClient): FlowUsClient {
  const clock = new ManualClock();
  return new FlowUsClient({
    http,
    token: "test-token-0123456789",
    clock,
    budget: new RequestBudget({ clock, minGapMs: 0, limit: 1000, windowMs: 60_000, maxConcurrent: 4 }),
  });
}
