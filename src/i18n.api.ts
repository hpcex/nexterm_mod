/**
 * Strings of the API workbench (protocol "api", Issue #34: `components/api/**`,
 * `ApiSessionFields.tsx`). Deep-merged into the resources of i18n.ts after the other extension
 * files. Chinese and English must stay in step.
 */

const API_ZH = {
  crashed: "API 窗格出错了（其他窗格不受影响）：",
  opening: "正在打开集合…",
  session: {
    location: "集合存放位置",
    loc: { managed: "Nexterm 数据目录", folder: "本机文件夹", drafts: "草稿" },
    locHint: {
      managed: "集合保存在 Nexterm 的数据目录里，随“配置同步”同步到其他电脑。",
      folder: "集合是磁盘上的一个目录（OpenCollection 格式，与 Bruno 通用），适合放进 git 仓库，Nexterm 不同步它。",
      drafts: "临时请求放在内置的草稿集合里，可以随时另存到其他集合。",
    },
    collection: "集合",
    chooseCollection: "选择集合",
    newCollection: "新建集合",
    newCollectionName: "新集合",
    folder: "集合目录",
    browse: "浏览…",
    pickFolder: "选择集合目录",
    folderKind: {
      bru: "这是 Bruno 旧格式（.bru）的集合，请先用“导入”转换为 YAML 格式。",
      empty: "目录是空的。",
      other: "目录里没有集合（opencollection.yml）。",
      missing: "目录不存在。",
    },
    createHere: "在这里新建集合",
    environment: "默认环境",
    environmentPlaceholder: "打开会话时选中的环境（可留空）",
  },
};

const API_EN: typeof API_ZH = {
  crashed: "The API pane crashed (other panes are not affected):",
  opening: "Opening the collection…",
  session: {
    location: "Collection location",
    loc: { managed: "Nexterm data folder", folder: "Folder on this computer", drafts: "Drafts" },
    locHint: {
      managed: "The collection is kept in Nexterm's data folder and synced to other computers by Config sync.",
      folder: "The collection is a folder on disk (OpenCollection format, shared with Bruno), good for a git repository; Nexterm does not sync it.",
      drafts: "Quick requests go into the built-in drafts collection; save them to another collection at any time.",
    },
    collection: "Collection",
    chooseCollection: "Choose a collection",
    newCollection: "New collection",
    newCollectionName: "New collection",
    folder: "Collection folder",
    browse: "Browse…",
    pickFolder: "Choose the collection folder",
    folderKind: {
      bru: "This is a Bruno collection in the old .bru format. Convert it to YAML with Import first.",
      empty: "The folder is empty.",
      other: "The folder has no collection (opencollection.yml).",
      missing: "The folder does not exist.",
    },
    createHere: "Create a collection here",
    environment: "Default environment",
    environmentPlaceholder: "Environment selected when the session opens (optional)",
  },
};

export const apiResources = {
  "zh-CN": { api: API_ZH, sessionForm: { proto: { api: "API 调试" }, category: { api: "API 调试" } } },
  "en-US": { api: API_EN, sessionForm: { proto: { api: "API" }, category: { api: "API" } } },
};
