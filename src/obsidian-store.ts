import { normalizePath, TFile, TFolder, Vault } from "obsidian";
import type { NoteStore, StoredFile } from "./core/model";
import { dirnamePosix } from "./core/paths";

export class ObsidianNoteStore implements NoteStore {
  constructor(private readonly vault: Vault) {}

  async list(destFolder: string): Promise<StoredFile[]> {
    const dest = normalizePath(destFolder);
    const files = this.vault
      .getMarkdownFiles()
      .filter((file) => file.path === dest || file.path.startsWith(`${dest}/`));
    const stored: StoredFile[] = [];
    for (const file of files) {
      stored.push({ path: file.path, content: await this.vault.read(file) });
    }
    return stored;
  }

  async write(path: string, content: string): Promise<void> {
    const normalized = normalizePath(path);
    const folder = dirnamePosix(normalized);
    if (folder) await this.ensureFolder(folder);
    const existing = this.vault.getAbstractFileByPath(normalized);
    if (existing instanceof TFile) {
      await this.vault.modify(existing, content);
      return;
    }
    if (existing) {
      throw new Error(`无法写入「${normalized}」，这个路径已被其他类型的文件占用。`);
    }
    await this.vault.create(normalized, content);
  }

  async remove(path: string): Promise<void> {
    const existing = this.vault.getAbstractFileByPath(normalizePath(path));
    if (existing instanceof TFile) await this.vault.delete(existing);
  }

  async writeBinary(path: string, bytes: Uint8Array): Promise<void> {
    const normalized = normalizePath(path);
    const folder = dirnamePosix(normalized);
    if (folder) await this.ensureFolder(folder);
    const data = toArrayBuffer(bytes);
    const existing = this.vault.getAbstractFileByPath(normalized);
    if (existing instanceof TFile) {
      await this.vault.modifyBinary(existing, data);
      return;
    }
    if (existing) {
      throw new Error(`无法写入「${normalized}」，这个路径已被其他类型的文件占用。`);
    }
    await this.vault.createBinary(normalized, data);
  }

  async readBinary(path: string): Promise<Uint8Array | null> {
    const existing = this.vault.getAbstractFileByPath(normalizePath(path));
    if (!(existing instanceof TFile)) return null;
    return new Uint8Array(await this.vault.readBinary(existing));
  }

  async exists(path: string): Promise<boolean> {
    return this.vault.getAbstractFileByPath(normalizePath(path)) instanceof TFile;
  }

  async byteSize(path: string): Promise<number | null> {
    const existing = this.vault.getAbstractFileByPath(normalizePath(path));
    if (!(existing instanceof TFile)) return null;
    const size = existing.stat?.size;
    return typeof size === "number" && Number.isFinite(size) ? size : null;
  }

  async ensureFolder(path: string): Promise<void> {
    const normalized = normalizePath(path);
    if (!normalized) return;
    let current = "";
    for (const part of normalized.split("/")) {
      if (!part) continue;
      current = current ? `${current}/${part}` : part;
      if (this.vault.getAbstractFileByPath(current)) continue;
      try {
        await this.vault.createFolder(current);
      } catch {
        // Obsidian throws if the folder appeared between the check and the create.
      }
    }
  }

  async cleanupEmptyDirs(destFolder: string): Promise<void> {
    const dest = normalizePath(destFolder);
    const root = this.vault.getAbstractFileByPath(dest);
    if (!(root instanceof TFolder)) return;
    for (const folder of deepestFirst(root)) {
      if (folder.path === dest) continue;
      if (folder.children.length === 0) await this.vault.delete(folder);
    }
  }
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

function deepestFirst(folder: TFolder): TFolder[] {
  const nested: TFolder[] = [];
  for (const child of folder.children) {
    if (child instanceof TFolder) nested.push(...deepestFirst(child), child);
  }
  return nested;
}
