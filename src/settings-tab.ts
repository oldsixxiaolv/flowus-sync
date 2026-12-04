import { App, Plugin, PluginSettingTab, Setting } from "obsidian";
import { sanitizeDest } from "./core/paths";
import { INTERVAL_OPTIONS, type FlowUsSyncSettings } from "./settings";

export interface SyncHost {
  settings: FlowUsSyncSettings;
  saveSettings(): Promise<void>;
  applyInterval(): void;
  syncAll(options?: { quiet?: boolean }): Promise<void>;
  syncCurrent(): Promise<void>;
  testConnection(target: HTMLElement): Promise<void>;
}

export class FlowUsSettingTab extends PluginSettingTab {
  constructor(
    app: App,
    private readonly host: Plugin & SyncHost,
  ) {
    super(app, host);
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();
    containerEl.createEl("h2", { text: "FlowUs 同步" });
    containerEl.createEl("p", {
      text: "单向同步：只从 FlowUs 读取已授权的页面，写入本库的一个文件夹。不会把笔记写回 FlowUs。",
    });
    containerEl.createEl("p", {
      cls: "flowus-sync-hint",
      text: "空间必须是付费版。在开发者中心创建内部应用插件时，只勾选「读取内容」，并把要同步的页面授权给机器人。把页面移入空间不会自动授权。",
    });

    new Setting(containerEl)
      .setName("机器人授权码")
      .setDesc("只保存在本库的插件设置里，不会写入笔记，也不会出现在同步日志中。")
      .addText((text) => {
        text.inputEl.type = "password";
        text.inputEl.autocomplete = "off";
        text
          .setPlaceholder("粘贴 FlowUs 机器人授权码")
          .setValue(this.host.settings.token)
          .onChange(async (value) => {
            this.host.settings.token = value.trim();
            await this.host.saveSettings();
          });
      });

    const status = containerEl.createDiv({ cls: "flowus-sync-status" });
    status.setText("尚未测试连接。");

    new Setting(containerEl)
      .setName("测试连接")
      .setDesc("调用 GET /v2/users/me 和 GET /v2/workspace，检查授权范围、空间计划和导出开关。")
      .addButton((button) => {
        button.setButtonText("测试连接").onClick(() => {
          void this.host.testConnection(status);
        });
      });

    new Setting(containerEl)
      .setName("同步到文件夹")
      .setDesc("相对库根目录。默认 FlowUs。只会在这个文件夹里创建或更新带 flowus_id 的笔记。")
      .addText((text) => {
        text
          .setPlaceholder("FlowUs")
          .setValue(this.host.settings.destFolder)
          .onChange(async (value) => {
            this.host.settings.destFolder = sanitizeDest(value);
            await this.host.saveSettings();
          });
      });

    new Setting(containerEl)
      .setName("额外的根页面 ID")
      .setDesc("每行一个页面 UUID。页面级授权如果列不出入口，可以把已授权页面的 ID 贴在这里。")
      .addTextArea((area) => {
        area
          .setPlaceholder("11111111-1111-4111-8111-111111111111")
          .setValue(this.host.settings.extraRootIds)
          .onChange(async (value) => {
            this.host.settings.extraRootIds = value;
            await this.host.saveSettings();
          });
        area.inputEl.rows = 4;
      });

    new Setting(containerEl)
      .setName("下载图片和附件")
      .setDesc("默认开启，同步页面、多维表和文件夹里的文件。关闭后只写 Markdown；有变化的笔记不再嵌入本地附件，已经下载的文件仍留在库里。")
      .addToggle((toggle) => {
        toggle.setValue(this.host.settings.downloadAttachments).onChange(async (value) => {
          this.host.settings.downloadAttachments = value;
          await this.host.saveSettings();
        });
      });

    new Setting(containerEl)
      .setName("多维表记录写成独立笔记")
      .setDesc("打开后，每条记录是同步目录里的一篇笔记；多维表页面保留一张汇总表。关闭后只写汇总表。")
      .addToggle((toggle) => {
        toggle.setValue(this.host.settings.perRecordNotes).onChange(async (value) => {
          this.host.settings.perRecordNotes = value;
          await this.host.saveSettings();
        });
      });

    new Setting(containerEl)
      .setName("自动同步")
      .setDesc("默认关闭。FlowUs 没有内容变更 webhook，间隔同步只是定时重跑手动同步。")
      .addDropdown((dropdown) => {
        for (const option of INTERVAL_OPTIONS) dropdown.addOption(String(option.value), option.label);
        dropdown.setValue(String(this.host.settings.intervalMinutes)).onChange(async (value) => {
          this.host.settings.intervalMinutes = Number(value) || 0;
          await this.host.saveSettings();
          this.host.applyInterval();
        });
      });

    new Setting(containerEl)
      .setName("立即同步")
      .setDesc("本地改过的笔记会按正文指纹跳过，不会被覆盖。FlowUs 里已删除的页面会留在库里。")
      .addButton((button) => {
        button.setButtonText("同步全部").setCta().onClick(() => {
          void this.host.syncAll();
        });
      })
      .addButton((button) => {
        button.setButtonText("同步当前笔记").onClick(() => {
          void this.host.syncCurrent();
        });
      });
  }
}
