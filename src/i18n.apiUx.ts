/**
 * Strings of the API workbench's editing flow (`apiUx.*`): unsaved new requests, the "Save
 * request" / "Save as" dialog (`components/api/SaveRequestDialog.tsx`), closing tabs with edits,
 * the tab menu and the request / response layout. Deep-merged into the resources of i18n.ts after
 * the other API files. Chinese and English must stay in step.
 */

const ZH = {
  save: {
    saveNew: "保存到集合…",
    saveAs: "另存为…",
    title: "保存请求",
    titleAs: "另存为新请求",
    note: "这个新请求目前只保存在本机，保存后才会写入集合目录。",
    name: "名称",
    collection: "保存到集合",
    thisCollection: "当前集合（{{name}}）",
    folder: "文件夹",
    root: "{{name}}（集合根目录）",
    copyName: "{{name}} 副本",
    saved: "已保存：{{path}}",
  },
  unsaved: {
    badge: "新",
    tabHint: "未保存的新请求：只保存在本机，按 Ctrl+S 保存到集合",
    notKept: "“{{name}}”太大，无法保留在本机，请保存到集合（关闭前会询问）",
    ownSettings: "随这个未保存的请求保留在本机，发送时生效；保存请求时一并写入集合的 nexterm.json",
  },
  close: {
    unsaved: "“{{name}}”是还没保存的新请求。关闭前要保存到集合吗？",
    dirty: "“{{name}}”有未保存的修改。关闭前要保存吗？",
    save: "保存",
    dontSave: "不保存",
  },
  tabs: {
    close: "关闭",
    closeOthers: "关闭其他标签页",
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
    saveNew: "Save to collection…",
    saveAs: "Save as…",
    title: "Save request",
    titleAs: "Save as a new request",
    note: "This new request is only kept on this computer for now; saving writes it into the collection folder.",
    name: "Name",
    collection: "Save to collection",
    thisCollection: "This collection ({{name}})",
    folder: "Folder",
    root: "{{name}} (collection root)",
    copyName: "{{name}} copy",
    saved: "Saved: {{path}}",
  },
  unsaved: {
    badge: "new",
    tabHint: "Unsaved new request: kept on this computer only; Ctrl+S saves it to the collection",
    notKept: "“{{name}}” is too large to keep on this computer. Save it to the collection (closing asks first).",
    ownSettings: "Kept with this unsaved request on this computer and used when it is sent; saving the request writes it into the collection's nexterm.json",
  },
  close: {
    unsaved: "“{{name}}” is a new request that is not saved yet. Save it to the collection before closing?",
    dirty: "“{{name}}” has unsaved changes. Save them before closing?",
    save: "Save",
    dontSave: "Don't save",
  },
  tabs: {
    close: "Close",
    closeOthers: "Close other tabs",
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
