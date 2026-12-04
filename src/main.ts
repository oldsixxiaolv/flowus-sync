import { Notice, Plugin } from "obsidian";
import { FlowUsClient } from "./api/client";
import { MISSING_TOKEN_MESSAGE, redactSecret } from "./api/errors";
import { runSync } from "./core/engine";
import { sanitizeDest } from "./core/paths";
import { parseFrontmatter } from "./core/frontmatter";
import { createObsidianHttp } from "./obsidian-http";
import { ObsidianNoteStore } from "./obsidian-store";
import { normalizeSettings, type FlowUsSyncSettings } from "./settings";
import { FlowUsSettingTab } from "./settings-tab";

export default class FlowUsSyncPlugin extends Plugin {
  settings: FlowUsSyncSettings = normalizeSettings(null);
  private running = false;
  private intervalId: number | null = null;
  private statusBar: HTMLElement | null = null;

  async onload(): Promise<void> {
    this.settings = normalizeSettings(await this.loadData());
    this.statusBar = this.addStatusBarItem();
    this.setStatus("FlowUs 未同步");
    this.addRibbonIcon("refresh-cw", "同步 FlowUs", () => {
      void this.syncAll();
    });
    this.addCommand({
      id: "sync-all",
      name: "同步全部内容",
      callback: () => {
        void this.syncAll();
      },
    });
    this.addCommand({
      id: "sync-current",
      name: "同步当前页面",
      callback: () => {
        void this.syncCurrent();
      },
    });
    this.addSettingTab(new FlowUsSettingTab(this.app, this));
    this.applyInterval();
  }

  onunload(): void {
    this.clearInterval();
  }

  async saveSettings(): Promise<void> {
    await this.saveData({ settings: this.settings });
  }

  applyInterval(): void {
    this.clearInterval();
    if (this.settings.intervalMinutes <= 0) return;
    this.intervalId = window.setInterval(() => {
      void this.syncAll({ quiet: true });
    }, this.settings.intervalMinutes * 60_000);
    this.registerInterval(this.intervalId);
  }

  async testConnection(target: HTMLElement): Promise<void> {
    target.removeClass("is-ok");
    target.removeClass("is-error");
    target.setText("正在连接 FlowUs…");
    try {
      if (!this.settings.token.trim()) throw new Error(MISSING_TOKEN_MESSAGE);
      const identity = await this.client().identify();
      const scope = identity.useWorkspaceDirectory ? "整个空间" : "指定页面及其子页面";
      const exported = identity.exportDisabled ? "已禁止导出，无法同步正文" : "允许导出";
      const scopes = identity.scopes.length ? identity.scopes.join(", ") : "未返回 scope 列表";
      const readable = identity.canReadPages && identity.canReadBlocks ? "可以读取页面" : "不能读取页面正文";
      target.setText(
        [
          `已连接「${identity.workspaceName || "未命名空间"}」。`,
          `机器人：${identity.botName || "未命名"}`,
          `计划：${identity.planType || "未知"}`,
          `授权范围：${scope}`,
          `权限：${scopes}`,
          `读取：${readable}`,
          `导出：${exported}`,
        ].join("\n"),
      );
      const blocked = identity.exportDisabled || !identity.canReadPages || !identity.canReadBlocks;
      target.addClass(blocked ? "is-error" : "is-ok");
    } catch (error) {
      target.setText(this.scrub(error));
      target.addClass("is-error");
    }
  }

  async syncAll(options: { quiet?: boolean } = {}): Promise<void> {
    await this.run({ type: "all" }, options);
  }

  async syncCurrent(): Promise<void> {
    const file = this.app.workspace.getActiveFile();
    if (!file) {
      new Notice("请先打开一篇笔记。");
      return;
    }
    const raw = await this.app.vault.read(file);
    const parsed = parseFrontmatter(raw);
    const pageId = parsed?.data.flowus_id;
    if (!pageId) {
      new Notice("当前笔记没有 flowus_id。请先全量同步，再打开同步目录里的笔记。");
      return;
    }
    await this.run({ type: "page", pageId, anchorPath: file.path });
  }

  private async run(
    mode: { type: "all" } | { type: "page"; pageId: string; anchorPath: string },
    options: { quiet?: boolean } = {},
  ): Promise<void> {
    if (this.running) {
      if (!options.quiet) new Notice("FlowUs 同步仍在进行。");
      return;
    }
    if (!this.settings.token.trim()) {
      if (!options.quiet) new Notice(MISSING_TOKEN_MESSAGE);
      return;
    }
    this.running = true;
    this.setStatus("FlowUs 同步中…");
    try {
      const result = await runSync({
        source: this.client(),
        store: new ObsidianNoteStore(this.app.vault),
        destFolder: sanitizeDest(this.settings.destFolder),
        perRecordNotes: this.settings.perRecordNotes,
        downloadAttachments: this.settings.downloadAttachments,
        extraRootIds: this.settings.extraRootIds,
        mode,
        onProgress: (message) => this.setStatus(message),
      });
      this.setStatus(result.summary);
      if (!options.quiet) new Notice(result.summary, result.failed ? 12_000 : 8_000);
    } catch (error) {
      const message = `同步已停止。${this.scrub(error)}`;
      this.setStatus(message);
      if (!options.quiet) new Notice(message, 12_000);
    } finally {
      this.running = false;
    }
  }

  private client(): FlowUsClient {
    return new FlowUsClient({
      http: createObsidianHttp(),
      token: this.settings.token,
    });
  }

  private scrub(error: unknown): string {
    const message = error instanceof Error ? error.message : "同步失败";
    const token = this.settings.token.trim();
    const bare = token.toLowerCase().startsWith("bearer ") ? token.slice(7).trim() : token;
    return redactSecret(redactSecret(message, token), bare);
  }

  private setStatus(text: string): void {
    if (!this.statusBar) return;
    this.statusBar.setText(text.length > 120 ? `${text.slice(0, 120)}…` : text);
  }

  private clearInterval(): void {
    if (this.intervalId !== null) {
      window.clearInterval(this.intervalId);
      this.intervalId = null;
    }
  }
}
