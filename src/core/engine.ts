import { FlowUsApiError, EXPORT_DISABLED_MESSAGE, MISSING_READ_SCOPE_MESSAGE } from "../api/errors";
import {
  materializePage,
  noteIsCurrent,
  relocateManagedFiles,
  removeStaleAttachments,
  renderLinkedDatabase,
  cellsWithFiles,
  type AttachmentContext,
} from "./attachments";
import { ATTACHMENTS_READY, buildNote, inspectNote, type InspectedNote } from "./frontmatter";
import type { DatabaseSnapshot, FlowNode, FlowUsSource, NoteStore, SyncResult } from "./model";
import { dirnamePosix, isInsideDest, joinPosix, sanitizeDest, sanitizeSegment, splitRootIds, stemOf } from "./paths";
import { renderDatabase, renderRecord, wikiLink } from "./render";

/** Safety valve for memory. A file-heavy workspace is large in bytes, not in page count. */
export const MAX_NODES = 200_000;

export async function runSync(input: {
  source: FlowUsSource;
  store: NoteStore;
  destFolder: string;
  perRecordNotes: boolean;
  /** Default true. False writes Markdown only and does not download or delete attachments. */
  downloadAttachments?: boolean;
  extraRootIds?: string;
  /** Test hook. Production uses MAX_NODES. */
  maxNodes?: number;
  mode: { type: "all" } | { type: "page"; pageId: string; anchorPath: string };
  now?: () => string;
  onProgress?: (message: string) => void;
}): Promise<SyncResult> {
  const dest = sanitizeDest(input.destFolder);
  const now = input.now ?? (() => new Date().toISOString());
  const progress = input.onProgress ?? (() => undefined);
  const downloadAttachments = input.downloadAttachments !== false;
  const maxNodes = input.maxNodes ?? MAX_NODES;
  let nodeLimitHit = false;
  if (input.mode.type === "page") {
    const anchor = input.mode.anchorPath.replace(/\\/g, "/");
    if (!isInsideDest(anchor, dest)) {
      throw new Error("当前笔记不在同步目录里。为避免覆盖目录外的笔记，已取消。");
    }
  }
  progress("正在验证 FlowUs 授权…");
  const identity = await input.source.identify();
  if (identity.exportDisabled) throw new Error(EXPORT_DISABLED_MESSAGE);
  if (!identity.canReadPages || !identity.canReadBlocks) throw new Error(MISSING_READ_SCOPE_MESSAGE);

  const errors: string[] = [];
  const warnings: string[] = [];
  const nodes = new Map<string, FlowNode>();
  const databases = new Map<string, DatabaseSnapshot>();
  const queue: FlowNode[] = [];
  const visited = new Set<string>();
  let databaseWarning = false;

  const record = (error: unknown, title?: string) => {
    if (isFatal(error)) throw error;
    errors.push(title ? `「${title}」${messageOf(error)}` : messageOf(error));
  };

  const addNode = (node: FlowNode, parentId: string | null) => {
    if (!node.id || node.inTrash) return;
    const existing = nodes.get(node.id);
    if (existing) {
      if (parentId && !existing.parentId) existing.parentId = parentId;
      if (node.cells && !existing.cells) existing.cells = node.cells;
      if (node.isRecord) existing.isRecord = true;
      if (node.title && existing.title === "未命名") existing.title = node.title;
      if (node.files?.length && !existing.files?.length) existing.files = node.files;
      if (node.hasChildren && !existing.hasChildren) {
        existing.hasChildren = true;
        if (visited.has(existing.id)) {
          visited.delete(existing.id);
          queue.push(existing);
        }
      }
      return;
    }
    if (nodes.size >= maxNodes) {
      nodeLimitHit = true;
      return;
    }
    const copy: FlowNode = { ...node, parentId: parentId ?? node.parentId };
    nodes.set(copy.id, copy);
    queue.push(copy);
  };

  if (input.mode.type === "page") {
    progress("正在读取当前页面…");
    const root = await input.source.getNode(input.mode.pageId);
    addNode(root, root.parentId);
  } else {
    progress("正在读取已授权的目录…");
    const roots = await input.source.listRoots();
    for (const root of roots) addNode(root, root.parentId);
    const extra = splitRootIds(input.extraRootIds ?? "");
    for (const invalid of extra.invalid) warnings.push(`已忽略格式不正确的页面 ID：${invalid}`);
    for (const id of extra.ids) {
      if (nodes.has(id)) continue;
      try {
        const node = await input.source.getNode(id);
        addNode(node, node.parentId);
      } catch (error) {
        record(error, id);
      }
    }
  }

  while (queue.length) {
    const node = queue.shift();
    if (!node || visited.has(node.id)) continue;
    visited.add(node.id);
    progress(`正在读取目录：${node.title}（${nodes.size}）`);

    if (node.pageType === "database") {
      if (!identity.canReadDatabases) {
        if (!databaseWarning) {
          warnings.push("未授予数据库读取权限，多维表记录已跳过。勾选「读取内容」后可以同步记录。");
          databaseWarning = true;
        }
      } else {
        try {
          const snapshot = await input.source.readDatabase(node.id);
          databases.set(node.id, snapshot);
          if (snapshot.title) node.title = snapshot.title;
          if (snapshot.lastEditedTime) node.lastEditedTime = snapshot.lastEditedTime;
          if (snapshot.url) node.url = snapshot.url;
          for (const row of snapshot.rows) {
            if (!input.perRecordNotes && !row.node.hasChildren) continue;
            addNode(row.node, node.id);
          }
        } catch (error) {
          record(error, node.title);
        }
      }
    }

    const shouldList = node.hasChildren || node.pageType === "folder" || node.pageType === "database";
    if (!shouldList) continue;
    try {
      const children = await input.source.listChildren(node.id);
      const snapshot = databases.get(node.id);
      for (const child of children) {
        const row = snapshot?.rows.find((item) => item.id === child.id);
        if (row) {
          child.isRecord = true;
          child.cells = row.cells;
          child.title = row.title || child.title;
        }
        if (!input.perRecordNotes && row && !child.hasChildren) continue;
        addNode(child, node.id);
      }
    } catch (error) {
      record(error, node.title);
    }
  }

  warnings.push(...(input.source.takeLimits?.() ?? []));
  if (nodeLimitHit) {
    warnings.push(`可同步的页面超过 ${maxNodes} 个，本次写入了已经读到的 ${nodes.size} 个。其余页面下次同步继续。`);
  }
  if (nodes.size === 0) {
    warnings.push("没有发现可同步的页面。请确认已把页面授权给机器人；只把页面移入空间不会自动授权。");
  }

  const stored = await input.store.list(dest);
  const existingById = new Map<string, InspectedNote>();
  const occupied = new Map<string, string | null>();
  for (const file of stored) {
    const inspected = inspectNote(file.path, file.content);
    occupied.set(file.path, inspected.flowusId);
    if (!inspected.flowusId) continue;
    const previous = existingById.get(inspected.flowusId);
    if (!previous || (inspected.locallyEdited && !previous.locallyEdited)) {
      existingById.set(inspected.flowusId, inspected);
    }
  }

  const anchor = input.mode.type === "page" ? { id: input.mode.pageId, path: input.mode.anchorPath.replace(/\\/g, "/") } : null;
  const paths = assignPaths(nodes, dest, existingById, occupied, anchor);
  await input.store.ensureFolder(dest);

  let created = 0;
  let updated = 0;
  let unchanged = 0;
  let skippedLocal = 0;
  const syncedAt = now();
  const attachmentCtx: AttachmentContext = {
    source: input.source,
    store: input.store,
    dest,
    cache: new Map(),
    names: new Map(),
    onProgress: progress,
    downloaded: { count: 0 },
  };
  let attachmentWarningCount = 0;
  let hiddenAttachmentWarnings = 0;
  let truncatedPages = 0;
  const pushAttachmentWarnings = (incoming: string[]) => {
    for (const warning of incoming) {
      if (attachmentWarningCount < 3) warnings.push(warning);
      else hiddenAttachmentWarnings += 1;
      attachmentWarningCount += 1;
    }
  };

  for (const node of nodes.values()) {
    const path = paths.get(node.id);
    if (!path || !isInsideDest(path, dest)) {
      errors.push(`「${node.title}」的目标路径超出同步目录，已跳过。`);
      continue;
    }
    const existing = existingById.get(node.id);
    if (existing?.locallyEdited) {
      skippedLocal += 1;
      continue;
    }

    if (node.pageType !== "database" && noteIsCurrent(existing, node, path, { ignoreAttachments: !downloadAttachments })) {
      unchanged += 1;
      continue;
    }

    progress(`正在写入：${node.title}`);
    let body = "";
    let freshRemote = false;
    let managed = existing?.managedFiles ?? [];
    let incomplete = false;
    try {
      if (node.pageType === "database") {
        const snapshot = databases.get(node.id);
        if (!snapshot) {
          body = `未能读取多维表「${node.title}」的记录。`;
        } else if (!downloadAttachments) {
          body = renderDatabase({
            title: snapshot.title || node.title,
            description: snapshot.description,
            columns: snapshot.columns,
            rows: snapshot.rows.map((row) => ({ id: row.id, title: row.title, cells: row.cells })),
            linkFor: (rowId, title) => {
              const rowPath = paths.get(rowId);
              return rowPath ? wikiLink(rowPath, title) : null;
            },
          });
          managed = existing?.managedFiles ?? [];
        } else {
          const linked = await renderLinkedDatabase({
            ctx: attachmentCtx,
            database: node,
            snapshot,
            paths,
            existingById,
            linkFor: (rowId, title) => {
              const rowPath = paths.get(rowId);
              return rowPath ? wikiLink(rowPath, title) : null;
            },
          });
          body = linked.body;
          managed = linked.managed;
          incomplete = linked.incomplete;
          pushAttachmentWarnings(linked.warnings);
        }
      } else if (node.pageType === "mind_map") {
        body = await input.source.readMindMap(node.id);
        freshRemote = true;
      } else if (existing?.attachmentsReady && existing.remoteLastEdited === node.lastEditedTime && existing.path !== path) {
        const moved = await relocateManagedFiles(input.store, existing.path, path, existing.body, existing.managedFiles, dest);
        body = moved.body;
        managed = moved.managed;
      } else {
        const markdown = await input.source.readMarkdown(node.id);
        freshRemote = true;
        body = markdown.trim() ? markdown : defaultBody(node);
      }
    } catch (error) {
      if (node.pageType === "folder" && error instanceof FlowUsApiError && (error.status === 400 || error.status === 404)) {
        body = defaultBody(node);
      } else if (isFatal(error)) {
        throw error;
      } else {
        record(error, node.title);
        continue;
      }
    }

    if (freshRemote && node.pageType !== "mind_map" && downloadAttachments) {
      const attached = await materializePage({
        ctx: attachmentCtx,
        node,
        notePath: path,
        body,
        previousManaged: existing?.managedFiles ?? [],
        reuse: false,
        tabular: Boolean(node.isRecord && node.cells),
      });
      body = attached.body;
      managed = attached.managed;
      incomplete = attached.incomplete;
      if (attached.truncated) truncatedPages += 1;
      pushAttachmentWarnings(attached.warnings);
      if (node.isRecord && node.cells) {
        body = renderRecord(cellsWithFiles(node.cells, attached.entries, path), body);
      }
    } else if (!downloadAttachments && freshRemote) {
      managed = existing?.managedFiles ?? [];
    }

    await removeStaleAttachments(input.store, existing?.managedFiles ?? [], managed, [path, existing?.path ?? ""], dest);

    const content = buildNote(
      {
        flowus_id: node.id,
        flowus_type: node.isRecord ? "database_row" : node.pageType,
        flowus_workspace: identity.workspaceName,
        flowus_url: node.url,
        flowus_parent: node.parentId ?? "workspace",
        flowus_last_edited: node.lastEditedTime,
        ...(node.icon ? { flowus_icon: node.icon } : {}),
        ...(downloadAttachments && !incomplete ? { flowus_attachments: ATTACHMENTS_READY } : {}),
        ...(managed.length ? { flowus_managed: [...managed].sort().join("\n") } : {}),
      },
      body,
      syncedAt,
    );
    const written = inspectNote(path, content);
    if (existing && existing.path === path && existing.fingerprint && existing.fingerprint === written.fingerprint) {
      unchanged += 1;
      continue;
    }
    await input.store.write(path, content);
    if (existing && existing.path !== path) await input.store.remove(existing.path);
    if (existing) updated += 1;
    else created += 1;
  }

  if (truncatedPages) warnings.push(`${truncatedPages} 页的附件没有列全，下次同步会继续。`);
  if (hiddenAttachmentWarnings) warnings.push(`另有 ${hiddenAttachmentWarnings} 条附件提示。`);

  await input.store.cleanupEmptyDirs(dest);
  const failed = errors.length;
  const attachments = attachmentCtx.downloaded.count;
  const summary = buildSummary({ created, updated, unchanged, skippedLocal, failed, attachments, errors, warnings });
  return { created, updated, unchanged, skippedLocal, failed, errors, attachments, summary };
}

function assignPaths(
  nodes: Map<string, FlowNode>,
  dest: string,
  existingById: Map<string, InspectedNote>,
  occupied: Map<string, string | null>,
  anchor: { id: string; path: string } | null,
): Map<string, string> {
  const childrenOf = new Map<string, FlowNode[]>();
  const roots: FlowNode[] = [];
  for (const node of nodes.values()) {
    const parent = node.parentId && nodes.has(node.parentId) && node.parentId !== node.id ? node.parentId : null;
    if (!parent) roots.push(node);
    else {
      const list = childrenOf.get(parent) ?? [];
      list.push(node);
      childrenOf.set(parent, list);
    }
  }

  const paths = new Map<string, string>();
  const usedInDir = new Map<string, Set<string>>();
  const reserve = (dir: string, stem: string) => {
    const used = usedInDir.get(dir) ?? new Set<string>();
    used.add(stem.toLowerCase());
    usedInDir.set(dir, used);
  };

  const walk = (node: FlowNode, dir: string, stack: Set<string>) => {
    if (stack.has(node.id)) return;
    stack.add(node.id);
    const existing = existingById.get(node.id);
    let notePath: string;
    if (anchor && node.id === anchor.id) {
      notePath = anchor.path;
    } else if (existing?.locallyEdited && isInsideDest(existing.path, dest)) {
      notePath = existing.path;
    } else {
      const base = sanitizeSegment(node.title);
      let segment = base;
      let candidate = joinPosix(dir, `${segment}.md`);
      const used = usedInDir.get(dir) ?? new Set<string>();
      let guard = 0;
      while (guard < 50 && (used.has(segment.toLowerCase()) || pathTaken(occupied, candidate, node.id))) {
        guard += 1;
        const suffix = node.id.replace(/-/g, "").slice(0, 8);
        segment = sanitizeSegment(guard === 1 ? `${base} ${suffix}` : `${base} ${suffix}-${guard}`);
        candidate = joinPosix(dir, `${segment}.md`);
      }
      used.add(segment.toLowerCase());
      usedInDir.set(dir, used);
      notePath = candidate;
    }
    reserve(dirnamePosix(notePath) || dir, stemOf(notePath));
    occupied.set(notePath, node.id);
    paths.set(node.id, notePath);
    const childDir = joinPosix(dirnamePosix(notePath), stemOf(notePath));
    for (const child of childrenOf.get(node.id) ?? []) walk(child, childDir, stack);
    stack.delete(node.id);
  };

  for (const root of roots) walk(root, dest, new Set());
  let guard = nodes.size + 1;
  while (guard > 0 && paths.size < nodes.size) {
    guard -= 1;
    const missing = [...nodes.values()].find((node) => !paths.has(node.id));
    if (!missing) break;
    walk(missing, dest, new Set());
  }
  return paths;
}

function pathTaken(occupied: Map<string, string | null>, path: string, selfId: string): boolean {
  if (!occupied.has(path)) return false;
  return occupied.get(path) !== selfId;
}

function defaultBody(node: FlowNode): string {
  if (node.pageType === "folder") return "这是从 FlowUs 同步的文件夹，子页面在同名子目录中。";
  return `# ${node.title}`;
}

function isFatal(error: unknown): boolean {
  return error instanceof FlowUsApiError && (error.status === 401 || error.status === 429 || error.status === 503 || error.status === 0);
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : "未知错误";
}

function buildSummary(stats: {
  created: number;
  updated: number;
  unchanged: number;
  skippedLocal: number;
  failed: number;
  attachments: number;
  errors: string[];
  warnings: string[];
}): string {
  let summary = `FlowUs 同步完成：新增 ${stats.created}，更新 ${stats.updated}，未变化 ${stats.unchanged}，本地修改已跳过 ${stats.skippedLocal}，失败 ${stats.failed}。`;
  if (stats.attachments) summary += ` 已下载附件 ${stats.attachments} 个。`;
  if (stats.skippedLocal) summary += " 本地改过的笔记没有被覆盖。";
  if (stats.warnings.length) summary += ` ${stats.warnings.join(" ")}`;
  if (stats.errors.length) summary += ` ${stats.errors.slice(0, 3).join(" ")}`;
  return summary;
}
