/**
 * Strings of the API workbench's editing flow (`apiUx.*`): unsaved new requests, the "Save
 * request" / "Save as" dialog (`components/api/SaveRequestDialog.tsx`), closing tabs with edits,
 * the tab menu and the request / response layout. Deep-merged into the resources of i18n.ts after
 * the other API files. Chinese and English must stay in step.
 */

const ZH = {
  save: {
    saveNew: "保存请求…",
    saveAs: "另存为…",
    title: "保存请求",
    titleAs: "另存为新请求",
    name: "名称",
    session: "保存到",
    thisSession: "当前会话（{{name}}）",
    chooseSession: "选择目标 API 会话",
    noSessions: "当前会话只读，请先新建可写的 API 会话",
    folder: "文件夹",
    root: "{{name}}（根目录）",
    copyName: "{{name}} 副本",
    saved: "已保存：{{path}}",
  },
  unsaved: {
    badge: "新",
    tabHint: "草稿仅保存在本机，按 Ctrl+S 保存。",
    notKept: "“{{name}}”太大，无法保留在本机，请保存请求（关闭前会询问）",
    ownSettings: "随草稿保存，发送时生效。",
  },
  close: {
    unsaved: "“{{name}}”是还没保存的新请求。关闭前要保存请求吗？",
    dirty: "“{{name}}”有未保存的修改。关闭前要保存吗？",
    save: "保存",
    dontSave: "不保存",
  },
  tabs: {
    close: "关闭",
    closeOthers: "关闭其他",
    closeAll: "关闭全部",
    reopenRequest: "重新打开关闭的请求",
    forceClose: "强制关闭",
    forceCloseOthers: "强制关闭其他",
    forceCloseAll: "强制关闭全部",
    discardHint: "直接丢弃未保存的修改和草稿",
    scrollLeft: "向左滚动标签",
    scrollRight: "向右滚动标签",
  },
  settings: {
    commaList: "多个时用英文逗号分隔",
  },
  layout: {
    narrow: "窗格较窄时自动改为上下排列",
  },
};

const EN: typeof ZH = {
  save: {
    saveNew: "Save request…",
    saveAs: "Save as…",
    title: "Save request",
    titleAs: "Save as a new request",
    name: "Name",
    session: "Save to",
    thisSession: "This session ({{name}})",
    chooseSession: "Choose an API session",
    noSessions: "This session is read-only. Create a writable API session first.",
    folder: "Folder",
    root: "{{name}} (root)",
    copyName: "{{name}} copy",
    saved: "Saved: {{path}}",
  },
  unsaved: {
    badge: "new",
    tabHint: "Local draft. Press Ctrl+S to save.",
    notKept: "“{{name}}” is too large to keep on this computer. Save the request (closing asks first).",
    ownSettings: "Saved with the draft and applied when sent.",
  },
  close: {
    unsaved: "“{{name}}” is a new request that is not saved yet. Save the request before closing?",
    dirty: "“{{name}}” has unsaved changes. Save them before closing?",
    save: "Save",
    dontSave: "Don't save",
  },
  tabs: {
    close: "Close",
    closeOthers: "Close other tabs",
    closeAll: "Close all tabs",
    reopenRequest: "Reopen closed request",
    forceClose: "Force close",
    forceCloseOthers: "Force close other tabs",
    forceCloseAll: "Force close all tabs",
    discardHint: "Discard unsaved edits and drafts without asking",
    scrollLeft: "Scroll tabs left",
    scrollRight: "Scroll tabs right",
  },
  settings: {
    commaList: "Separate several with commas",
  },
  layout: {
    narrow: "Stacked automatically while the pane is narrow",
  },
};

export const apiUxResources = {
  "zh-CN": { apiUx: ZH },
  "en-US": { apiUx: EN },
};
