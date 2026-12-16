/** Strings of "via session" (a database / file / remote desktop session going through a saved SSH session). Deep-merged into the resources of i18n.ts. */

export const viaResources = {
  "zh-CN": {
    via: {
      label: "经由会话",
      none: "不经由会话",
      search: "搜索 SSH 会话…",
      empty: "还没有保存的 SSH 会话",
      noMatch: "没有匹配的 SSH 会话",
      missing: "已删除的会话（请重新选择）",
      notSsh: "{{name}}（不是 SSH 会话，请重新选择）",
      hint: "经这个 SSH 会话连接目标，它自己的登录、跳板机、代理和节点照常生效；目标地址在那台服务器上解析，localhost 指它自己。这个会话已在窗格中连接时，直接复用那条连接。",
      othersOff: "已选择经由会话，不再使用这里的跳板机、代理和节点。需要多跳时，把跳板机设在被经由的 SSH 会话上。",
      nodeOff: "已选择经由会话",
      route: "经 {{route}}",
      deleteTitle: "删除 SSH 会话",
      deleteMessage: "有 {{count}} 个会话经由“{{name}}”连接。删除后会清除它们的“经由会话”设置，需要时请重新选择：",
      deleteOk: "删除",
      groupNote: "另有 {{count}} 个会话经由其中的 SSH 会话连接，删除后会清除它们的“经由会话”设置：",
      managerNote: "{{count}} 个会话经由要删除的 SSH 会话连接，删除后会清除它们的“经由会话”设置：{{names}}",
      sep: "、",
    },
    db: {
      connErr: {
        via: "经由的 SSH 会话不可用",
        hint: {
          via: "请在会话设置里检查“经由会话”：选择的会话要存在、是 SSH 会话，并且能登录（密码保存在会话或凭据管理器里）。也可以先在窗格中打开那个 SSH 会话，之后会直接复用它的连接。",
        },
      },
    },
  },
  "en-US": {
    via: {
      label: "Via session",
      none: "No session",
      search: "Search SSH sessions…",
      empty: "No saved SSH sessions yet",
      noMatch: "No matching SSH session",
      missing: "Deleted session (pick another)",
      notSsh: "{{name}} (not an SSH session, pick another)",
      hint: "Connects through this SSH session, with its own login, jump host, proxy and node. The target address is resolved on that server, so localhost is the server itself. When the session is connected in a pane, that connection is reused.",
      othersOff: "A via session is selected, so the jump host, proxy and node here are not used. For more hops, set a jump host on the SSH session you go through.",
      nodeOff: "A via session is selected",
      route: "Via {{route}}",
      deleteTitle: "Delete SSH session",
      deleteMessage_one: "{{count}} session connects via \"{{name}}\". Deleting it clears that session's via setting; pick another one if needed:",
      deleteMessage_other: "{{count}} sessions connect via \"{{name}}\". Deleting it clears their via setting; pick another one if needed:",
      deleteOk: "Delete",
      groupNote_one: "{{count}} other session connects via an SSH session in it; deleting clears its via setting:",
      groupNote_other: "{{count}} other sessions connect via SSH sessions in it; deleting clears their via setting:",
      managerNote_one: "{{count}} session connects via an SSH session being deleted; its via setting will be cleared: {{names}}",
      managerNote_other: "{{count}} sessions connect via SSH sessions being deleted; their via settings will be cleared: {{names}}",
      sep: ", ",
    },
    db: {
      connErr: {
        via: "The via SSH session can't be used",
        hint: {
          via: "Check \"Via session\" in the session settings: the session must exist, be an SSH session and be able to log in (with its password saved in the session or the credential manager). You can also open that SSH session in a pane first; its connection is then reused.",
        },
      },
    },
  },
};
