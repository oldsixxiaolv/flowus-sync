import assert from "node:assert/strict";
import { test } from "node:test";
import { FlowUsClient, appendPages, collectPaged, downloadTimeoutMs } from "../src/api/client";
import { FlowUsApiError, explainFlowUsError } from "../src/api/errors";
import type { HttpClient } from "../src/api/http";
import { allowsWorkspaceDirectory } from "../src/api/scope";
import { FLOWUS_RATE, RequestBudget, retryDelayMs, type Clock } from "../src/core/budget";
import { runSync } from "../src/core/engine";
import { ATTACHMENTS_READY, buildNote, inspectNote, parseFrontmatter } from "../src/core/frontmatter";
import type { DatabaseSnapshot, FlowNode, FlowUsSource, Identity, NoteStore, RemoteFile, StoredFile } from "../src/core/model";
import { AttachmentDownloadError, attachmentDir, buildAttachmentName, mediaFromBlock, placeFilesInMarkdown } from "../src/core/attachments";
import { isInsideDest, joinPosix, sanitizeDest, splitRootIds } from "../src/core/paths";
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
  binaries = new Map<string, Uint8Array>();
  async list(destFolder: string): Promise<StoredFile[]> {
    return [...this.files.entries()]
      .filter(([path]) => (path === destFolder || path.startsWith(`${destFolder}/`)) && path.endsWith(".md"))
      .map(([path, content]) => ({ path, content }));
  }
  async write(path: string, content: string): Promise<void> {
    this.files.set(path, content);
  }
  async remove(path: string): Promise<void> {
    this.files.delete(path);
    this.binaries.delete(path);
  }
  async ensureFolder(): Promise<void> {}
  async cleanupEmptyDirs(): Promise<void> {}
  async writeBinary(path: string, bytes: Uint8Array): Promise<void> {
    this.binaries.set(path, Uint8Array.from(bytes));
  }
  async readBinary(path: string): Promise<Uint8Array | null> {
    const found = this.binaries.get(path);
    return found ? Uint8Array.from(found) : null;
  }
  async exists(path: string): Promise<boolean> {
    return this.files.has(path) || this.binaries.has(path);
  }
  async byteSize(path: string): Promise<number | null> {
    const found = this.binaries.get(path);
    return found ? found.byteLength : null;
  }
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
  media: RemoteFile[] = [];
  mediaTruncated = false;
  binaryDownloads: string[] = [];
  failUrls = new Set<string>();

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
  async listMedia(): Promise<{ files: RemoteFile[]; truncated: boolean }> {
    return { files: this.media, truncated: this.mediaTruncated };
  }
  async refreshMedia(blockId: string): Promise<RemoteFile | null> {
    return this.media.find((file) => file.blockId === blockId) ?? null;
  }
  async download(url: string, options?: { size?: number | null }): Promise<Uint8Array> {
    this.binaryDownloads.push(url);
    if (this.failUrls.has(url)) throw new AttachmentDownloadError(403, "附件下载失败");
    const size = options?.size;
    if (typeof size === "number" && Number.isFinite(size) && size > 0) {
      if (size === 4) return new Uint8Array([1, 2, 3, 4]);
      return new Uint8Array(size);
    }
    return new Uint8Array([1, 2, 3, 4]);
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

test("markdown rewrite uses local links and leaves fenced examples alone", () => {
  const image = remoteFile({
    key: "11111111-1111-4111-8111-111111111111",
    blockId: "11111111-1111-4111-8111-111111111111",
    url: "https://cdn.flowus.cn/bucket/photo.png?sig=old",
    kind: "image",
    name: "示意图",
    caption: "示意图",
    contentType: "image/png",
    identities: ["https://cdn.flowus.cn/bucket/photo.png?sig=old", "https://cdn.flowus.cn/bucket/photo.png"],
  });
  const missing = remoteFile({
    key: "22222222-2222-4222-8222-222222222222",
    url: "https://cdn.flowus.cn/bucket/missing.pdf",
    kind: "file",
    name: "说明.pdf",
    caption: "说明",
    identities: ["https://cdn.flowus.cn/bucket/missing.pdf"],
  });
  const placed = placeFilesInMarkdown(
    ["正文", "", "![示意图](https://cdn.flowus.cn/bucket/photo.png?sig=old)", "", "<!-- image https://cdn.flowus.cn/bucket/photo.png?sig=old -->", "", "```", "https://cdn.flowus.cn/bucket/photo.png?sig=old", "```", "", "[说明](https://cdn.flowus.cn/bucket/missing.pdf)"].join("\n"),
    [
      { file: image, vaultPath: "FlowUs/需求 attachments/11111111-示意图.png", ok: true, reason: "", keptPrevious: false, downloaded: true },
      { file: missing, vaultPath: "FlowUs/需求 attachments/22222222-说明.pdf", ok: false, reason: "链接无效或已过期", keptPrevious: false, downloaded: false },
    ],
    "FlowUs/需求.md",
  );
  assert.match(placed.body, /!\[示意图\]\(<需求 attachments\/11111111-示意图\.png>\)/);
  assert.equal(placed.body.includes("<!-- image"), false);
  assert.match(placed.body, /```\nhttps:\/\/cdn\.flowus\.cn\/bucket\/photo\.png\?sig=old\n```/);
  assert.match(placed.body, /未能下载附件「说明」（链接无效或已过期）。原链接：https:\/\/cdn\.flowus\.cn\/bucket\/missing\.pdf/);
});

test("attachment filenames stay inside the sync folder", () => {
  const used = new Set<string>();
  const name = buildAttachmentName(
    remoteFile({ key: "abcdef123456", name: "../../secret.txt", url: "https://cdn.flowus.cn/secret.txt", kind: "file" }),
    used,
  );
  assert.equal(name.includes("/"), false);
  assert.equal(name.includes(".."), false);
  const full = joinPosix(attachmentDir("FlowUs/需求.md"), name);
  assert.equal(isInsideDest(full, "FlowUs"), true);
});

test("image and audio blocks keep temporary file urls", () => {
  const audio = mediaFromBlock({
    id: "33333333-3333-4333-8333-333333333333",
    type: "audio",
    in_trash: false,
    audio: { type: "file", file: { url: "https://cdn.flowus.cn/a.mp3?sig=1", content_type: "audio/mpeg", oss_name: "bucket/a.mp3" } },
  });
  assert.equal(audio?.kind, "audio");
  assert.equal(audio?.internal, true);
  assert.equal(audio?.url, "https://cdn.flowus.cn/a.mp3?sig=1");
  assert.equal(mediaFromBlock({ id: "33333333-3333-4333-8333-333333333333", type: "paragraph", paragraph: { rich_text: [] } }), null);
});

test("image and file blocks are downloaded and linked locally", async () => {
  const token = "test-token-0123456789";
  const calls: string[] = [];
  const { client } = attachmentClient(token, calls, (input) => {
    if (input.method === "BIN") {
      assert.equal(input.headers.Authorization, undefined);
      const bytes = input.url.endsWith("photo.png?sig=1") ? new Uint8Array([1, 2, 3, 4]) : new Uint8Array([5, 6, 7, 8]);
      return { status: 200, bytes };
    }
    return pageRoutes(input.url, {
      markdown: ["# 需求", "", "![示意图](https://cdn.flowus.cn/bucket/photo.png?sig=1)", "", "```", "https://cdn.flowus.cn/bucket/photo.png?sig=1", "```"].join("\n"),
      blocks: [imageBlock("https://cdn.flowus.cn/bucket/photo.png?sig=1"), fileBlock()],
    });
  });
  const store = new MemoryStore();
  const result = await runSync({
    source: client,
    store,
    destFolder: "FlowUs",
    perRecordNotes: true,
    now: () => "2026-04-05T00:00:00.000Z",
    mode: { type: "page", pageId: PAGE, anchorPath: "FlowUs/需求.md" },
  });
  assert.equal(result.failed, 0);
  assert.equal(result.attachments, 2);
  const note = store.files.get("FlowUs/需求.md") ?? "";
  assert.match(note, /!\[示意图\]\(<需求 attachments\/11111111-示意图\.png>\)/);
  assert.doesNotMatch(note, /!\[示意图\]\(https:/);
  assert.match(note, /\[规格\.pdf\]\(<需求 attachments\/22222222-规格\.pdf>\)/);
  assert.match(note, /```\nhttps:\/\/cdn\.flowus\.cn\/bucket\/photo\.png\?sig=1\n```/);
  assert.deepEqual(store.binaries.get("FlowUs/需求 attachments/11111111-示意图.png"), new Uint8Array([1, 2, 3, 4]));
  assert.deepEqual(store.binaries.get("FlowUs/需求 attachments/22222222-规格.pdf"), new Uint8Array([5, 6, 7, 8]));
  assert.equal(note.includes(token), false);
  assertNoMutations(calls);
});

test("expired file url is refreshed once and retried with the bearer token", async () => {
  const token = "test-token-0123456789";
  const calls: string[] = [];
  const auths: Array<string | undefined> = [];
  const expired = "https://cdn.flowus.cn/bucket/photo.png?sig=expired";
  const fresh = "https://cdn.flowus.cn/bucket/photo.png?sig=fresh";
  const { client } = attachmentClient(token, calls, (input) => {
    if (input.method === "BIN") {
      auths.push(input.headers.Authorization);
      if (input.url === expired) return { status: 403, bytes: new TextEncoder().encode(token) };
      if (input.url === fresh) return { status: 200, bytes: new Uint8Array([9, 9, 9, 9]) };
      throw new Error(`意外下载 ${input.url}`);
    }
    const path = new URL(input.url).pathname;
    if (path === `/v2/blocks/11111111-1111-4111-8111-111111111111`) return { status: 200, json: imageBlock(fresh) };
    return pageRoutes(input.url, { markdown: "正文", blocks: [imageBlock(expired)] });
  });
  const store = new MemoryStore();
  const result = await runSync({
    source: client,
    store,
    destFolder: "FlowUs",
    perRecordNotes: true,
    now: () => "2026-04-05T00:00:00.000Z",
    mode: { type: "page", pageId: PAGE, anchorPath: "FlowUs/需求.md" },
  });
  assert.equal(result.failed, 0);
  assert.equal(result.attachments, 1);
  assert.deepEqual(auths, [undefined, `Bearer ${token}`, undefined]);
  const note = store.files.get("FlowUs/需求.md") ?? "";
  assert.match(note, /!\[示意图\]\(<需求 attachments\/11111111-示意图\.png>\)/);
  assert.equal(note.includes("sig=expired"), false);
  assert.equal(note.includes(token), false);
  assert.equal(result.summary.includes(token), false);
  assert.equal(store.binaries.get("FlowUs/需求 attachments/11111111-示意图.png")?.length, 4);
  assertNoMutations(calls);
});

test("an expired markdown CDN link is refreshed from a later export", async () => {
  const token = "test-token-0123456789";
  const calls: string[] = [];
  const expired = "https://cdn2.flowus.cn/bucket/paper.pdf?role=free&sign=expired";
  const fresh = "https://cdn2.flowus.cn/bucket/paper.pdf?role=free&sign=fresh";
  let markdownReads = 0;
  const bins: string[] = [];
  const { client } = attachmentClient(token, calls, (input) => {
    if (input.method === "BIN") {
      bins.push(input.url);
      if (input.url === expired) return { status: 403, bytes: new Uint8Array() };
      if (input.url === fresh) return { status: 200, bytes: new Uint8Array([4, 4, 4, 4]) };
      throw new Error(`意外下载 ${input.url}`);
    }
    const path = new URL(input.url).pathname;
    if (path === `/v2/pages/${PAGE}/content/markdown`) {
      markdownReads += 1;
      const link = markdownReads === 1 ? expired : fresh;
      return {
        status: 200,
        json: {
          object: "markdown",
          page_id: PAGE,
          markdown: `[论文](${link})`,
          last_edited_time: "2026-04-02T00:00:00.000Z",
        },
      };
    }
    return pageRoutes(input.url, { markdown: "", blocks: [] });
  });
  const store = new MemoryStore();
  const result = await runSync({
    source: client,
    store,
    destFolder: "FlowUs",
    perRecordNotes: true,
    now: () => "2026-04-05T00:00:00.000Z",
    mode: { type: "page", pageId: PAGE, anchorPath: "FlowUs/需求.md" },
  });
  assert.equal(result.failed, 0);
  assert.equal(result.attachments, 1);
  assert.equal(markdownReads, 2);
  assert.deepEqual(bins, [expired, expired, fresh]);
  const note = store.files.get("FlowUs/需求.md") ?? "";
  assert.match(note, new RegExp(`flowus_attachments: "${ATTACHMENTS_READY}"`));
  assert.equal(note.includes("sign=expired"), false);
  assert.equal(note.includes(token), false);
  assertNoMutations(calls);
});

test("a markdown CDN link tied to a block is refreshed with that block", async () => {
  const token = "test-token-0123456789";
  const calls: string[] = [];
  const markdownUrl = "https://cdn2.flowus.cn/bucket/photo.png?role=free&sign=expired";
  const listed = "https://cdn.flowus.cn/bucket/photo.png?sig=expired";
  const fresh = "https://cdn.flowus.cn/bucket/photo.png?sig=fresh";
  const bins: string[] = [];
  const { client } = attachmentClient(token, calls, (input) => {
    if (input.method === "BIN") {
      bins.push(input.url);
      if (input.url === listed || input.url === markdownUrl) return { status: 403, bytes: new Uint8Array() };
      if (input.url === fresh) return { status: 200, bytes: new Uint8Array([8, 8, 8, 8]) };
      throw new Error(`意外下载 ${input.url}`);
    }
    const path = new URL(input.url).pathname;
    if (path === "/v2/blocks/11111111-1111-4111-8111-111111111111") return { status: 200, json: imageBlock(fresh) };
    return pageRoutes(input.url, { markdown: `![示意图](${markdownUrl})`, blocks: [imageBlock(listed)] });
  });
  const store = new MemoryStore();
  const result = await runSync({
    source: client,
    store,
    destFolder: "FlowUs",
    perRecordNotes: true,
    now: () => "2026-04-05T00:00:00.000Z",
    mode: { type: "page", pageId: PAGE, anchorPath: "FlowUs/需求.md" },
  });
  assert.equal(result.failed, 0);
  assert.equal(result.attachments, 1);
  assert.deepEqual(bins, [listed, listed, fresh]);
  const note = store.files.get("FlowUs/需求.md") ?? "";
  assert.match(note, /!\[示意图\]\(<需求 attachments\/11111111-示意图\.png>\)/);
  assert.match(note, new RegExp(`flowus_attachments: "${ATTACHMENTS_READY}"`));
  assert.equal(note.includes("role=free"), false);
  assert.equal(note.includes(token), false);
  assertNoMutations(calls);
});

test("an expired file property is refreshed from the page", async () => {
  const calls: string[] = [];
  const expired = "https://cdn2.flowus.cn/bucket/spec.pdf?role=free&sign=expired";
  const fresh = "https://cdn2.flowus.cn/bucket/spec.pdf?role=free&sign=fresh";
  let pageReads = 0;
  const bins: string[] = [];
  const { client } = attachmentClient("test-token-0123456789", calls, (input) => {
    if (input.method === "BIN") {
      bins.push(input.url);
      if (input.url === expired) return { status: 403, bytes: new Uint8Array() };
      if (input.url === fresh) return { status: 200, bytes: new Uint8Array([4, 4, 4, 4]) };
      throw new Error(`意外下载 ${input.url}`);
    }
    const path = new URL(input.url).pathname;
    if (path === `/v2/pages/${PAGE}`) {
      pageReads += 1;
      const url = pageReads === 1 ? expired : fresh;
      return {
        status: 200,
        json: {
          ...pageObject(PAGE, "需求"),
          properties: {
            title: { type: "title", title: [{ plain_text: "需求" }] },
            附件: {
              type: "files",
              files: [{ name: "规格.pdf", type: "file", file: { url, expiry_time: "2026-04-02T01:00:00.000Z", size: 4 } }],
            },
          },
        },
      };
    }
    return pageRoutes(input.url, { markdown: "正文", blocks: [] });
  });
  const store = new MemoryStore();
  const result = await runSync({
    source: client,
    store,
    destFolder: "FlowUs",
    perRecordNotes: true,
    now: () => "2026-04-05T00:00:00.000Z",
    mode: { type: "page", pageId: PAGE, anchorPath: "FlowUs/需求.md" },
  });
  assert.equal(result.failed, 0);
  assert.equal(result.attachments, 1);
  assert.equal(pageReads, 2);
  assert.deepEqual(bins, [expired, expired, fresh]);
  assert.match(store.files.get("FlowUs/需求.md") ?? "", new RegExp(`flowus_attachments: "${ATTACHMENTS_READY}"`));
  assertNoMutations(calls);
});

test("a failed attachment does not abort the page", async () => {
  const calls: string[] = [];
  const { client } = attachmentClient("test-token-0123456789", calls, (input) => {
    if (input.method === "BIN") return { status: 404, bytes: new Uint8Array() };
    const path = new URL(input.url).pathname;
    if (path === "/v2/blocks/11111111-1111-4111-8111-111111111111") {
      return { status: 200, json: imageBlock("https://cdn.flowus.cn/bucket/photo.png?sig=missing") };
    }
    return pageRoutes(input.url, { markdown: "正文还在", blocks: [imageBlock("https://cdn.flowus.cn/bucket/photo.png?sig=missing")] });
  });
  const store = new MemoryStore();
  const result = await runSync({
    source: client,
    store,
    destFolder: "FlowUs",
    perRecordNotes: true,
    now: () => "2026-04-05T00:00:00.000Z",
    mode: { type: "page", pageId: PAGE, anchorPath: "FlowUs/需求.md" },
  });
  assert.equal(result.failed, 0);
  assert.equal(result.created, 1);
  const note = store.files.get("FlowUs/需求.md") ?? "";
  assert.match(note, /正文还在/);
  assert.match(note, /未能下载附件「示意图」/);
  assert.match(note, /https:\/\/cdn\.flowus\.cn\/bucket\/photo\.png\?sig=missing/);
  assert.match(result.summary, /下载失败/);
  assert.equal(store.binaries.size, 0);
  assertNoMutations(calls);
});

test("external file 403 does not send the bearer token", async () => {
  const calls: string[] = [];
  const auths: Array<string | undefined> = [];
  const { client } = attachmentClient("test-token-0123456789", calls, (input) => {
    if (input.method === "BIN") {
      auths.push(input.headers.Authorization);
      return { status: 403, bytes: new Uint8Array() };
    }
    if (new URL(input.url).pathname === "/v2/blocks/11111111-1111-4111-8111-111111111111") {
      return { status: 200, json: externalImage() };
    }
    return pageRoutes(input.url, { markdown: "正文", blocks: [externalImage()] });
  });
  const store = new MemoryStore();
  const result = await runSync({
    source: client,
    store,
    destFolder: "FlowUs",
    perRecordNotes: true,
    now: () => "2026-04-05T00:00:00.000Z",
    mode: { type: "page", pageId: PAGE, anchorPath: "FlowUs/需求.md" },
  });
  assert.equal(result.failed, 0);
  assert.deepEqual(auths, [undefined]);
  const note = store.files.get("FlowUs/需求.md") ?? "";
  assert.match(note, /正文/);
  assert.match(note, /未能下载附件/);
  assert.match(note, /https:\/\/example\.com\/pic\.png/);
  assertNoMutations(calls);
});

test("download timeout grows with file size instead of stopping near one minute", () => {
  const small = downloadTimeoutMs(100);
  assert.ok(small >= 60_000 && small < 120_000);
  assert.equal(downloadTimeoutMs(null), 2 * 60 * 60_000);
  assert.equal(downloadTimeoutMs(0), 2 * 60 * 60_000);
  assert.ok(downloadTimeoutMs(600 * 1024 * 1024) > 60 * 60_000);
  assert.ok(downloadTimeoutMs(600 * 1024 * 1024) > 10 * 60_000);
  const fiveGigabytes = 5 * 1024 * 1024 * 1024;
  const large = downloadTimeoutMs(fiveGigabytes);
  assert.ok(large > 2 * 60 * 60_000);
  assert.ok(large <= 3 * 60 * 60_000);
  const slowHour = downloadTimeoutMs(128 * 1024 * 60 * 60);
  assert.ok(slowHour > 60 * 60_000);
});

test("a download timeout aborts the in-flight body instead of keeping it", async () => {
  let aborted = false;
  let delivered = false;
  const http: HttpClient = {
    async request() {
      return { status: 200, headers: {}, body: "{}" };
    },
    async requestBinary(input) {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          delivered = true;
          resolve();
        }, 2_000);
        const onAbort = () => {
          aborted = true;
          clearTimeout(timer);
          reject(new Error("aborted"));
        };
        if (input.signal?.aborted) onAbort();
        else input.signal?.addEventListener("abort", onAbort, { once: true });
      });
      delivered = true;
      return { status: 200, headers: {}, bytes: new Uint8Array(64) };
    },
  };
  await assert.rejects(
    () => quietClient(http).download("https://cdn.flowus.cn/bucket/slow.bin", { timeoutMs: 40, size: 64 }),
    /下载超时/,
  );
  assert.equal(aborted, true);
  assert.equal(delivered, false);
});

test("partial content is not treated as a full file", async () => {
  const http: HttpClient = {
    async request() {
      return { status: 200, headers: {}, body: "{}" };
    },
    async requestBinary() {
      return { status: 206, headers: { "content-length": "4" }, bytes: new Uint8Array([1, 2, 3, 4]) };
    },
  };
  await assert.rejects(() => quietClient(http).download("https://cdn.flowus.cn/bucket/a.bin", { size: 4 }), /下载不完整/);
});

test("paged lists keep the pages already read when a safety cap is hit", async () => {
  const pages = [
    { results: ["one"], has_more: true, next_cursor: "a" },
    { results: ["two"], has_more: true, next_cursor: "b" },
    { results: ["three"], has_more: false, next_cursor: null },
  ];
  let index = 0;
  const all = await collectPaged(async () => pages[index++], 10);
  assert.deepEqual(all, { items: ["one", "two", "three"], truncated: false });
  const kept = await appendPages(pages[0], async () => pages[1], 1);
  assert.deepEqual(kept, { items: ["one"], truncated: true });
});

test("page listing follows more than 200 cursors", async () => {
  const calls: string[] = [];
  const total = 202;
  const http = scriptedHttp(calls, (url) => {
    const parsed = new URL(url);
    if (parsed.pathname === "/v2/users/me") return { status: 200, headers: { "x-resource-scope": "pages" }, json: bot() };
    if (parsed.pathname === "/v2/workspace") return { status: 200, json: workspace("pages") };
    if (parsed.pathname === "/v2/pages") {
      const cursor = Number(parsed.searchParams.get("start_cursor") ?? "0");
      const last = cursor >= total - 1;
      return {
        status: 200,
        json: {
          object: "list",
          results: [listNode(`page-${cursor}`, `页面${cursor}`)],
          next_cursor: last ? null : String(cursor + 1),
          has_more: !last,
        },
      };
    }
    throw new Error(parsed.pathname);
  });
  const client = quietClient(http);
  await client.identify();
  const roots = await client.listRoots();
  assert.equal(roots.length, total);
  assert.equal(roots[0]?.title, "页面0");
  assert.equal(roots[total - 1]?.title, `页面${total - 1}`);
  assert.equal(client.takeLimits().length, 0);
});

test("database query follows more than 200 cursors and keeps earlier rows", async () => {
  const total = 202;
  const http: HttpClient = {
    async request(input) {
      const path = new URL(input.url).pathname;
      if (path.endsWith("/query")) {
        const payload = JSON.parse(input.body ?? "{}") as { start_cursor?: string };
        const cursor = Number(payload.start_cursor ?? "0");
        const last = cursor >= total - 1;
        return {
          status: 200,
          headers: {},
          body: JSON.stringify({
            object: "list",
            results: [record(`row-${cursor}`, `记录${cursor}`)],
            next_cursor: last ? null : String(cursor + 1),
            has_more: !last,
          }),
        };
      }
      if (path === "/v2/databases/dddddddd-dddd-4ddd-8ddd-dddddddddddd") {
        return {
          status: 200,
          headers: {},
          body: JSON.stringify({
            object: "database",
            id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
            title: [{ plain_text: "任务" }],
            description: [],
            properties: { 名称: { id: "title", type: "title", name: "名称" } },
          }),
        };
      }
      throw new Error(path);
    },
  };
  const snapshot = await quietClient(http).readDatabase("dddddddd-dddd-4ddd-8ddd-dddddddddddd");
  assert.equal(snapshot.rows.length, total);
  assert.equal(snapshot.rows[total - 1]?.title, `记录${total - 1}`);
});

test("listMedia reads every file block, later block pages, and deep containers", async () => {
  const many = Array.from({ length: 81 }, (_, index) => imageAt(blockId(index + 1), `图${index}.png`));
  const wide = await listMediaOf(PAGE, (pathname, cursor) => {
    if (pathname === `/v2/blocks/${PAGE}/children`) return { results: many, has_more: false, next_cursor: null };
    throw new Error(`${pathname} ${cursor ?? ""}`);
  });
  assert.equal(wide.files.length, 81);
  assert.equal(wide.truncated, false);

  const deepFile = imageAt(blockId(99), "深处.png");
  const nested = await listMediaOf(PAGE, (pathname) => {
    const id = pathname.split("/")[3] ?? "";
    if (id === PAGE) return { results: [toggle("nest-1")], has_more: false, next_cursor: null };
    const level = Number(id.replace("nest-", ""));
    if (level > 0 && level < 30) return { results: [toggle(`nest-${level + 1}`)], has_more: false, next_cursor: null };
    if (level === 30) return { results: [deepFile], has_more: false, next_cursor: null };
    throw new Error(pathname);
  });
  assert.equal(nested.files.length, 1);
  assert.equal(nested.files[0]?.name, "深处.png");

  const late = imageAt(blockId(7), "第六页.png");
  const paged = await listMediaOf(PAGE, (pathname, cursor) => {
    if (pathname !== `/v2/blocks/${PAGE}/children`) throw new Error(pathname);
    const page = Number(cursor ?? "1");
    if (page < 6) {
      return {
        results: [paragraph(`段落-${page}`)],
        has_more: true,
        next_cursor: String(page + 1),
      };
    }
    return { results: [late], has_more: false, next_cursor: null };
  });
  assert.equal(paged.files.length, 1);
  assert.equal(paged.truncated, false);
  assert.equal(paged.files[0]?.caption, "第六页.png");

  const folderId = "ffffffff-ffff-4fff-8fff-ffffffffffff";
  const nestedId = blockId(3);
  const folder = await listMediaOf(PAGE, (pathname) => {
    if (pathname === `/v2/blocks/${PAGE}/children`) {
      return {
        results: [
          {
            object: "block",
            id: folderId,
            type: "folder",
            has_children: true,
            in_trash: false,
            folder: { rich_text: [] },
          },
        ],
        has_more: false,
        next_cursor: null,
      };
    }
    if (pathname === `/v2/blocks/${folderId}/children`) {
      return { results: [imageAt(nestedId, "夹内.png")], has_more: false, next_cursor: null };
    }
    throw new Error(pathname);
  });
  assert.equal(folder.files.length, 1);
  assert.equal(folder.files[0]?.blockId, nestedId);
  assert.equal(folder.files[0]?.pageId, PAGE);
});

test("markdown file links are not capped at 50 and FlowUs CDN links need no extension", async () => {
  const source = new TreeSource();
  const page = node({ id: PAGE, title: "需求", pageType: "page", lastEditedTime: "2026-04-02T00:00:00.000Z" });
  source.roots = [page];
  const links = Array.from({ length: 60 }, (_, index) => `![图${index}](https://cdn.flowus.cn/bucket/p${index}.png)`);
  links.push("[安装包](https://cdn.flowus.cn/bucket/app-build)");
  source.markdown.set(PAGE, links.join("\n"));
  const store = new MemoryStore();
  const result = await syncTree(source, store);
  assert.equal(result.failed, 0);
  assert.equal(result.attachments, 61);
  assert.equal(store.binaries.size, 61);
  assert.equal([...store.binaries.keys()].some((path) => path.includes("app-build")), true);
  assert.match(store.files.get("FlowUs/需求.md") ?? "", new RegExp(`flowus_attachments: "${ATTACHMENTS_READY}"`));
});

test("an incomplete attachment list is retried and completed files are not downloaded again", async () => {
  const source = new TreeSource();
  const page = node({ id: PAGE, title: "需求", pageType: "page", lastEditedTime: "2026-04-02T00:00:00.000Z" });
  source.roots = [page];
  source.markdown.set(PAGE, "正文");
  const firstFile = remoteFile({
    key: "11111111-1111-4111-8111-111111111111",
    blockId: "11111111-1111-4111-8111-111111111111",
    url: "https://cdn.flowus.cn/bucket/photo.png",
    kind: "image",
    name: "photo.png",
    caption: "图",
    size: 4,
    identities: ["https://cdn.flowus.cn/bucket/photo.png"],
  });
  source.media = [firstFile];
  source.mediaTruncated = true;
  const store = new MemoryStore();
  const first = await syncTree(source, store);
  assert.equal(first.attachments, 1);
  const notePath = "FlowUs/需求.md";
  const firstNote = store.files.get(notePath) ?? "";
  assert.equal(firstNote.includes("flowus_attachments"), false);
  assert.match(first.summary, /没有列全/);

  source.mediaTruncated = false;
  source.media = [
    firstFile,
    remoteFile({
      key: "22222222-2222-4222-8222-222222222222",
      blockId: "22222222-2222-4222-8222-222222222222",
      url: "https://cdn.flowus.cn/bucket/second.png",
      kind: "image",
      name: "second.png",
      caption: "第二张",
      size: 4,
      identities: ["https://cdn.flowus.cn/bucket/second.png"],
    }),
  ];
  const downloadsBefore = source.binaryDownloads.length;
  const second = await syncTree(source, store);
  assert.equal(second.failed, 0);
  assert.equal(source.binaryDownloads.length - downloadsBefore, 1);
  assert.equal(source.binaryDownloads.at(-1), "https://cdn.flowus.cn/bucket/second.png");
  assert.match(store.files.get(notePath) ?? "", new RegExp(`flowus_attachments: "${ATTACHMENTS_READY}"`));
  assert.equal(store.binaries.size, 2);
});

test("retrying an incomplete page skips files already on disk", async () => {
  const source = new TreeSource();
  const page = node({ id: PAGE, title: "需求", pageType: "page", lastEditedTime: "2026-04-02T00:00:00.000Z" });
  source.roots = [page];
  const kept = "https://cdn.flowus.cn/bucket/kept.pdf";
  const expired = "https://cdn2.flowus.cn/bucket/expired.pdf?role=free&sign=old";
  const course = "https://cdn.flowus.cn/bucket/course.mp4";
  source.markdown.set(PAGE, `[论文](${kept})\n\n[视频](${expired})`);
  source.media = [
    remoteFile({
      key: "33333333-3333-4333-8333-333333333333",
      blockId: "33333333-3333-4333-8333-333333333333",
      url: course,
      kind: "video",
      name: "course.mp4",
      caption: "课程",
      size: 8,
      identities: [course],
    }),
  ];
  source.failUrls.add(expired);
  const store = new MemoryStore();
  const first = await syncTree(source, store);
  assert.equal(first.attachments, 2);
  const notePath = "FlowUs/需求.md";
  assert.equal((store.files.get(notePath) ?? "").includes("flowus_attachments"), false);
  source.binaryDownloads.length = 0;
  const second = await syncTree(source, store);
  assert.equal(second.failed, 0);
  assert.equal(second.attachments, 0);
  assert.deepEqual(source.binaryDownloads, [expired]);
  assert.equal((store.files.get(notePath) ?? "").includes("flowus_attachments"), false);
  assert.equal(store.binaries.size, 2);
});

test("older attachment marker 1 is not treated as a finished sync", async () => {
  const source = new TreeSource();
  const page = node({ id: PAGE, title: "需求", pageType: "page", lastEditedTime: "2026-04-02T00:00:00.000Z" });
  source.roots = [page];
  source.markdown.set(PAGE, "正文");
  source.media = [
    remoteFile({
      key: "11111111-1111-4111-8111-111111111111",
      url: "https://cdn.flowus.cn/bucket/photo.png",
      kind: "image",
      name: "photo.png",
      caption: "图",
      size: 4,
      identities: ["https://cdn.flowus.cn/bucket/photo.png"],
    }),
  ];
  const store = new MemoryStore();
  await syncTree(source, store);
  const notePath = "FlowUs/需求.md";
  const parsed = parseFrontmatter(store.files.get(notePath) ?? "");
  assert.ok(parsed);
  parsed.data.flowus_attachments = "1";
  delete parsed.data.flowus_body_hash;
  const syncedAt = parsed.data.flowus_synced_at;
  delete parsed.data.flowus_synced_at;
  store.files.set(notePath, buildNote(parsed.data, parsed.body, syncedAt));
  const inspected = inspectNote(notePath, store.files.get(notePath) ?? "");
  assert.equal(inspected.locallyEdited, false);
  assert.equal(inspected.attachmentsReady, false);
  source.binaryDownloads.length = 0;
  const again = await syncTree(source, store);
  assert.equal(again.attachments, 0);
  assert.equal(source.binaryDownloads.length, 0);
  assert.match(store.files.get(notePath) ?? "", new RegExp(`flowus_attachments: "${ATTACHMENTS_READY}"`));
  assert.equal(again.unchanged, 0);
});

test("a managed file is downloaded again when the remote size changed", async () => {
  const source = new TreeSource();
  const page = node({ id: PAGE, title: "需求", pageType: "page", lastEditedTime: "2026-04-02T00:00:00.000Z" });
  source.roots = [page];
  source.markdown.set(PAGE, "正文");
  const file = remoteFile({
    key: "11111111-1111-4111-8111-111111111111",
    url: "https://cdn.flowus.cn/bucket/photo.png",
    kind: "image",
    name: "photo.png",
    caption: "图",
    size: 4,
    identities: ["https://cdn.flowus.cn/bucket/photo.png"],
  });
  source.media = [file];
  const store = new MemoryStore();
  await syncTree(source, store);
  file.size = 9;
  page.lastEditedTime = "2026-04-03T00:00:00.000Z";
  source.binaryDownloads.length = 0;
  const again = await syncTree(source, store);
  assert.equal(again.attachments, 1);
  assert.deepEqual(source.binaryDownloads, ["https://cdn.flowus.cn/bucket/photo.png"]);
});

test("notes-only sync does not download files unless attachments are enabled", async () => {
  const source = new TreeSource();
  const page = node({ id: PAGE, title: "需求", pageType: "page", lastEditedTime: "2026-04-02T00:00:00.000Z" });
  source.roots = [page];
  source.markdown.set(PAGE, "只有正文");
  source.media = [
    remoteFile({
      key: "11111111-1111-4111-8111-111111111111",
      url: "https://cdn.flowus.cn/bucket/photo.png",
      kind: "image",
      name: "photo.png",
      caption: "图",
      identities: ["https://cdn.flowus.cn/bucket/photo.png"],
    }),
  ];
  const store = new MemoryStore();
  const notesOnly = await runSync({
    source,
    store,
    destFolder: "FlowUs",
    perRecordNotes: true,
    downloadAttachments: false,
    now: () => "2026-04-05T00:00:00.000Z",
    mode: { type: "all" },
  });
  assert.equal(notesOnly.failed, 0);
  assert.equal(notesOnly.attachments, 0);
  assert.equal(source.binaryDownloads.length, 0);
  assert.match(store.files.get("FlowUs/需求.md") ?? "", /只有正文/);
  assert.equal((store.files.get("FlowUs/需求.md") ?? "").includes("flowus_attachments"), false);
  const withFiles = await syncTree(source, store);
  assert.equal(withFiles.attachments, 1);
  assert.equal(store.binaries.size, 1);
});

test("hitting the page safety limit still writes the pages already found", async () => {
  const source = happySource();
  const store = new MemoryStore();
  const result = await runSync({
    source,
    store,
    destFolder: "FlowUs",
    perRecordNotes: true,
    maxNodes: 1,
    now: () => "2026-04-05T00:00:00.000Z",
    mode: { type: "all" },
  });
  assert.equal(result.failed, 0);
  assert.equal(result.created, 1);
  assert.match(result.summary, /超过 1 个/);
  assert.equal(store.files.size, 1);
});

test("a short body is not a successful download and does not mark the page complete", async () => {
  const calls: string[] = [];
  const huge = imageBlock("https://cdn.flowus.cn/bucket/huge.mp4?sig=1");
  huge.image.file.size = 200 * 1024 * 1024;
  huge.image.file.content_type = "video/mp4";
  huge.image.caption = [{ plain_text: "大视频.mp4" }];
  const { client } = attachmentClient("test-token-0123456789", calls, (input) => {
    if (input.method === "BIN") {
      return { status: 200, headers: { "content-length": String(200 * 1024 * 1024) }, bytes: new Uint8Array([9, 9, 9, 9]) };
    }
    return pageRoutes(input.url, { markdown: "正文", blocks: [huge] });
  });
  const store = new MemoryStore();
  const result = await runSync({
    source: client,
    store,
    destFolder: "FlowUs",
    perRecordNotes: true,
    now: () => "2026-04-05T00:00:00.000Z",
    mode: { type: "page", pageId: PAGE, anchorPath: "FlowUs/需求.md" },
  });
  assert.equal(result.failed, 0);
  assert.equal(result.attachments, 0);
  assert.equal(store.binaries.size, 0);
  const note = store.files.get("FlowUs/需求.md") ?? "";
  assert.match(note, /正文/);
  assert.match(note, /下载不完整/);
  assert.equal(note.includes("flowus_attachments"), false);
  assert.equal(calls.some((call) => call.startsWith("BIN ")), true);
  assert.doesNotMatch(result.summary, /20MB|100MB|上限/);
  assertNoMutations(calls);
});

test("a body that matches the API size is kept even when content-length is larger", async () => {
  const calls: string[] = [];
  const file = imageBlock("https://cdn.flowus.cn/bucket/photo.png?sig=1");
  const { client } = attachmentClient("test-token-0123456789", calls, (input) => {
    if (input.method === "BIN") {
      return { status: 200, headers: { "content-length": String(200 * 1024 * 1024) }, bytes: new Uint8Array([9, 9, 9, 9]) };
    }
    return pageRoutes(input.url, { markdown: "正文", blocks: [file] });
  });
  const store = new MemoryStore();
  const result = await runSync({
    source: client,
    store,
    destFolder: "FlowUs",
    perRecordNotes: true,
    now: () => "2026-04-05T00:00:00.000Z",
    mode: { type: "page", pageId: PAGE, anchorPath: "FlowUs/需求.md" },
  });
  assert.equal(result.failed, 0);
  assert.equal(result.attachments, 1);
  assert.deepEqual(store.binaries.get("FlowUs/需求 attachments/11111111-示意图.png"), new Uint8Array([9, 9, 9, 9]));
  assert.match(store.files.get("FlowUs/需求.md") ?? "", new RegExp(`flowus_attachments: "${ATTACHMENTS_READY}"`));
  assertNoMutations(calls);
});

test("markdown links without a size must match content-length, except decoded bodies", async () => {
  const url = "https://cdn2.flowus.cn/bucket/plain.pdf?role=free&sign=1";
  const calls: string[] = [];
  const truncated = imageBlock(url);
  (truncated.image.file as { size?: number }).size = undefined;
  truncated.image.caption = [{ plain_text: "plain.pdf" }];
  const { client } = attachmentClient("test-token-0123456789", calls, (input) => {
    if (input.method === "BIN") {
      return { status: 200, headers: { "content-length": "100" }, bytes: new Uint8Array([1, 2, 3, 4]) };
    }
    return pageRoutes(input.url, { markdown: "正文", blocks: [truncated] });
  });
  const store = new MemoryStore();
  const result = await runSync({
    source: client,
    store,
    destFolder: "FlowUs",
    perRecordNotes: true,
    now: () => "2026-04-05T00:00:00.000Z",
    mode: { type: "page", pageId: PAGE, anchorPath: "FlowUs/需求.md" },
  });
  assert.equal(result.attachments, 0);
  assert.equal(store.binaries.size, 0);
  assert.equal((store.files.get("FlowUs/需求.md") ?? "").includes("flowus_attachments"), false);

  const encoded = imageBlock("https://cdn2.flowus.cn/bucket/gzip.pdf?role=free&sign=1");
  (encoded.image.file as { size?: number }).size = undefined;
  const { client: gzipClient } = attachmentClient("test-token-0123456789", [], (input) => {
    if (input.method === "BIN") {
      return {
        status: 200,
        headers: { "content-length": "100", "content-encoding": "gzip" },
        bytes: new Uint8Array([1, 2, 3, 4]),
      };
    }
    return pageRoutes(input.url, { markdown: "正文", blocks: [encoded] });
  });
  const gzipStore = new MemoryStore();
  const gzipResult = await runSync({
    source: gzipClient,
    store: gzipStore,
    destFolder: "FlowUs",
    perRecordNotes: true,
    now: () => "2026-04-05T00:00:00.000Z",
    mode: { type: "page", pageId: PAGE, anchorPath: "FlowUs/需求.md" },
  });
  assert.equal(gzipResult.attachments, 1);
  assert.match(gzipStore.files.get("FlowUs/需求.md") ?? "", new RegExp(`flowus_attachments: "${ATTACHMENTS_READY}"`));
});

test("database file properties download next to the record", async () => {
  const calls: string[] = [];
  const { client } = attachmentClient("test-token-0123456789", calls, (input) => {
    if (input.method === "BIN") return { status: 200, bytes: new Uint8Array([4, 4, 4, 4]) };
    const path = new URL(input.url).pathname;
    if (path === `/v2/pages/${DB}`) return { status: 404, json: { code: "not_found", message: "not a page" } };
    if (path === `/v2/databases/${DB}`) return { status: 200, json: databaseObject() };
    if (path === `/v2/databases/${DB}/query`) return { status: 200, json: { object: "list", results: [fileRecord()], next_cursor: null, has_more: false } };
    if (path === `/v2/pages/${ROW}/content/markdown`) {
      return { status: 200, json: { object: "markdown", page_id: ROW, markdown: "记录正文", last_edited_time: "2026-04-04T00:00:00.000Z" } };
    }
    if (path === `/v2/blocks/${ROW}/children` || path === "/v2/pages") {
      return { status: 200, json: { object: "list", results: [], next_cursor: null, has_more: false } };
    }
    if (path === "/v2/users/me") return { status: 200, headers: { "x-resource-scope": "pages" }, json: bot() };
    if (path === "/v2/workspace") return { status: 200, json: workspace("pages") };
    throw new Error(`意外请求 ${input.method} ${path}`);
  });
  const store = new MemoryStore();
  const result = await runSync({
    source: client,
    store,
    destFolder: "FlowUs",
    perRecordNotes: true,
    now: () => "2026-04-05T00:00:00.000Z",
    mode: { type: "page", pageId: DB, anchorPath: "FlowUs/任务.md" },
  });
  assert.equal(result.failed, 0);
  assert.equal(result.attachments, 1);
  const recordNote = store.files.get("FlowUs/任务/记录.md") ?? "";
  const databaseNote = store.files.get("FlowUs/任务.md") ?? "";
  assert.match(recordNote, /eeeeeeee-规格\.pdf/);
  assert.match(databaseNote, /eeeeeeee-规格\.pdf/);
  assert.equal(store.binaries.has("FlowUs/任务/记录 attachments/eeeeeeee-规格.pdf"), true);
  assertNoMutations(calls);
});

test("re-sync drops unreferenced attachments and keeps user files", async () => {
  const source = new TreeSource();
  const page = node({ id: PAGE, title: "需求", pageType: "page", lastEditedTime: "2026-04-02T00:00:00.000Z" });
  source.roots = [page];
  source.markdown.set(PAGE, "正文");
  source.media = [
    remoteFile({
      key: "11111111-1111-4111-8111-111111111111",
      blockId: "11111111-1111-4111-8111-111111111111",
      url: "https://cdn.flowus.cn/bucket/photo.png",
      kind: "image",
      name: "photo.png",
      caption: "图",
      identities: ["https://cdn.flowus.cn/bucket/photo.png"],
    }),
  ];
  const store = new MemoryStore();
  const first = await syncTree(source, store);
  assert.equal(first.attachments, 1);
  const synced = [...store.binaries.keys()];
  assert.equal(synced.length, 1);
  const userPath = `${attachmentDir("FlowUs/需求.md")}/my-note.txt`;
  await store.writeBinary(userPath, new TextEncoder().encode("mine"));
  source.media = [];
  page.lastEditedTime = "2026-04-03T00:00:00.000Z";
  source.markdown.set(PAGE, "正文更新");
  const second = await syncTree(source, store);
  assert.equal(second.failed, 0);
  assert.equal(store.binaries.has(synced[0] ?? ""), false);
  assert.equal(new TextDecoder().decode(store.binaries.get(userPath)), "mine");
  assert.match(store.files.get("FlowUs/需求.md") ?? "", /正文更新/);
});

function blockId(index: number): string {
  return `11111111-1111-4111-8111-${String(index).padStart(12, "0")}`;
}

function imageAt(id: string, name: string) {
  return {
    object: "block",
    id,
    type: "image",
    has_children: false,
    in_trash: false,
    image: {
      type: "file",
      file: { url: `https://cdn.flowus.cn/bucket/${encodeURIComponent(name)}?sig=1`, content_type: "image/png", size: 4 },
      caption: [{ plain_text: name }],
    },
  };
}

function toggle(id: string) {
  return {
    object: "block",
    id,
    type: "toggle",
    has_children: true,
    in_trash: false,
    toggle: { rich_text: [] },
  };
}

function paragraph(id: string) {
  return {
    object: "block",
    id,
    type: "paragraph",
    has_children: false,
    in_trash: false,
    paragraph: { rich_text: [{ plain_text: id }] },
  };
}

async function listMediaOf(
  pageId: string,
  blocks: (pathname: string, cursor: string | null) => { results: unknown[]; has_more: boolean; next_cursor: string | null },
) {
  const http: HttpClient = {
    async request(input) {
      const parsed = new URL(input.url);
      const payload = blocks(parsed.pathname, parsed.searchParams.get("start_cursor"));
      return { status: 200, headers: {}, body: JSON.stringify({ object: "list", ...payload }) };
    },
  };
  return quietClient(http).listMedia(pageId);
}

function remoteFile(partial: Partial<RemoteFile> & Pick<RemoteFile, "key" | "url" | "kind">): RemoteFile {
  return {
    blockId: null,
    source: "block",
    internal: true,
    name: "file.bin",
    caption: "",
    contentType: null,
    size: null,
    identities: [partial.url],
    ...partial,
  };
}

function attachmentClient(
  token: string,
  calls: string[],
  handle: (input: { method: string; url: string; headers: Record<string, string> }) => {
    status: number;
    headers?: Record<string, string>;
    json?: unknown;
    bytes?: Uint8Array;
  },
) {
  const http: HttpClient = {
    async request(input) {
      calls.push(`${input.method} ${input.url}`);
      const response = handle({ method: input.method, url: input.url, headers: input.headers });
      return { status: response.status, headers: response.headers ?? {}, body: JSON.stringify(response.json ?? {}) };
    },
    async requestBinary(input) {
      calls.push(`BIN ${input.url}`);
      const response = handle({ method: "BIN", url: input.url, headers: input.headers });
      return { status: response.status, headers: response.headers ?? {}, bytes: response.bytes ?? new Uint8Array() };
    },
  };
  return { client: quietClient(http, token) };
}

function pageRoutes(
  url: string,
  page: { markdown: string; blocks: unknown[] },
): { status: number; headers?: Record<string, string>; json: unknown } {
  const path = new URL(url).pathname;
  if (path === "/v2/users/me") return { status: 200, headers: { "x-resource-scope": "pages" }, json: bot() };
  if (path === "/v2/workspace") return { status: 200, json: workspace("pages") };
  if (path === `/v2/pages/${PAGE}/content/markdown`) {
    return { status: 200, json: { object: "markdown", page_id: PAGE, markdown: page.markdown, last_edited_time: "2026-04-02T00:00:00.000Z" } };
  }
  if (path === `/v2/pages/${PAGE}`) return { status: 200, json: pageObject(PAGE, "需求") };
  if (path === "/v2/pages") return { status: 200, json: { object: "list", results: [], next_cursor: null, has_more: false } };
  if (path === `/v2/blocks/${PAGE}/children`) {
    return { status: 200, json: { object: "list", results: page.blocks, next_cursor: null, has_more: false } };
  }
  throw new Error(`意外请求 ${path}`);
}

function pageObject(id: string, title: string) {
  return {
    object: "page",
    id,
    parent: { type: "workspace", workspace: true },
    in_trash: false,
    url: `https://flowus.cn/${id}`,
    last_edited_time: "2026-04-02T00:00:00.000Z",
    properties: { title: { type: "title", title: [{ plain_text: title }] } },
  };
}

function imageBlock(url: string) {
  return {
    object: "block",
    id: "11111111-1111-4111-8111-111111111111",
    type: "image",
    has_children: false,
    in_trash: false,
    image: {
      type: "file",
      file: { url, expiry_time: "2026-04-02T01:00:00.000Z", content_type: "image/png", size: 4, oss_name: "bucket/photo.png" },
      caption: [{ plain_text: "示意图" }],
    },
  };
}

function fileBlock() {
  return {
    object: "block",
    id: "22222222-2222-4222-8222-222222222222",
    type: "file",
    has_children: false,
    in_trash: false,
    file: {
      type: "file",
      file: { url: "https://cdn.flowus.cn/bucket/spec.pdf?sig=1", expiry_time: "2026-04-02T01:00:00.000Z", content_type: "application/pdf", size: 4 },
      caption: [{ plain_text: "规格.pdf" }],
    },
  };
}

function externalImage() {
  return {
    object: "block",
    id: "11111111-1111-4111-8111-111111111111",
    type: "image",
    has_children: false,
    in_trash: false,
    image: { type: "external", external: { url: "https://example.com/pic.png" }, caption: [{ plain_text: "外链" }] },
  };
}

function databaseObject() {
  return {
    object: "database",
    id: DB,
    title: [{ plain_text: "任务" }],
    description: [],
    url: "https://flowus.cn/db",
    last_edited_time: "2026-04-03T00:00:00.000Z",
    properties: {
      名称: { id: "title", type: "title", name: "名称" },
      附件: { id: "files", type: "files", name: "附件" },
    },
  };
}

function fileRecord() {
  return {
    object: "page",
    id: ROW,
    page_type: "page",
    parent: { type: "database_id", database_id: DB },
    in_trash: false,
    url: `https://flowus.cn/${ROW}`,
    last_edited_time: "2026-04-04T00:00:00.000Z",
    properties: {
      名称: { type: "title", title: [{ plain_text: "记录" }] },
      附件: {
        type: "files",
        files: [{ name: "规格.pdf", type: "file", file: { url: "https://cdn.flowus.cn/bucket/spec.pdf", expiry_time: "2026-04-04T01:00:00.000Z" } }],
      },
    },
  };
}

function assertNoMutations(calls: string[]) {
  assert.equal(calls.some((call) => call.includes("upload-url")), false);
  assert.equal(calls.some((call) => call.startsWith("PUT ") || call.startsWith("PATCH ") || call.startsWith("DELETE ")), false);
}

function quietClient(http: HttpClient, token = "test-token-0123456789"): FlowUsClient {
  const clock = new ManualClock();
  return new FlowUsClient({
    http,
    token,
    clock,
    budget: new RequestBudget({ clock, minGapMs: 0, limit: 1000, windowMs: 60_000, maxConcurrent: 4 }),
  });
}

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
