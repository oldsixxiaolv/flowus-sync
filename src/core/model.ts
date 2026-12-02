export type PageType = "page" | "folder" | "database" | "mind_map";

export type ResourceScope = "workspace" | "pages";

export interface FlowNode {
  id: string;
  title: string;
  pageType: PageType;
  parentId: string | null;
  url: string;
  lastEditedTime: string;
  hasChildren: boolean;
  icon: string | null;
  inTrash: boolean;
  isRecord: boolean;
  cells?: Record<string, string>;
}

export interface DatabaseSnapshot {
  id: string;
  title: string;
  description: string;
  url: string;
  lastEditedTime: string;
  columns: string[];
  rows: Array<{ id: string; title: string; cells: Record<string, string>; node: FlowNode }>;
}

export interface Identity {
  botName: string;
  workspaceId: string;
  workspaceName: string;
  resourceScope: ResourceScope;
  useWorkspaceDirectory: boolean;
  scopes: string[];
  exportDisabled: boolean;
  planType: string;
  canReadPages: boolean;
  canReadBlocks: boolean;
  canReadDatabases: boolean;
}

export interface FlowUsSource {
  identify(): Promise<Identity>;
  listRoots(): Promise<FlowNode[]>;
  listChildren(parentId: string): Promise<FlowNode[]>;
  getNode(pageId: string): Promise<FlowNode>;
  readMarkdown(pageId: string): Promise<string>;
  readMindMap(pageId: string): Promise<string>;
  readDatabase(databaseId: string): Promise<DatabaseSnapshot>;
}

export interface StoredFile {
  path: string;
  content: string;
}

export interface NoteStore {
  list(destFolder: string): Promise<StoredFile[]>;
  write(path: string, content: string): Promise<void>;
  remove(path: string): Promise<void>;
  ensureFolder(path: string): Promise<void>;
  cleanupEmptyDirs(destFolder: string): Promise<void>;
}

export interface SyncResult {
  created: number;
  updated: number;
  unchanged: number;
  skippedLocal: number;
  failed: number;
  errors: string[];
  summary: string;
}
