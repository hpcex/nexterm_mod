import { defineConfig } from 'vitepress'

export default defineConfig({
  title: 'Nexterm',
  base: '/nexterm/',
  lastUpdated: true,
  cleanUrls: true,
  // Leave room for both the top bar and the sticky document outline.
  scrollOffset: 120,

  head: [
    ['link', { rel: 'icon', type: 'image/svg+xml', href: '/nexterm/logo.svg' }],
    ['meta', { name: 'theme-color', content: '#3b82ff' }]
  ],

  themeConfig: {
    logo: '/logo.svg',
    socialLinks: [{ icon: 'github', link: 'https://github.com/rty813/nexterm' }],
    search: {
      provider: 'local',
      options: {
        locales: {
          root: {
            translations: {
              button: {
                buttonText: '搜索文档',
                buttonAriaLabel: '搜索文档'
              },
              modal: {
                noResultsText: '没有找到相关内容',
                displayDetails: '显示详细内容',
                backButtonTitle: '返回',
                resetButtonTitle: '清除查询条件',
                footer: {
                  selectText: '选择',
                  navigateText: '切换',
                  closeText: '关闭'
                }
              }
            }
          }
        }
      }
    }
  },

  locales: {
    root: {
      label: '简体中文',
      lang: 'zh-CN',
      description:
        'Nexterm 是一款开源的 Windows 终端，支持 SSH、串口、ADB 和本地 Shell，内置远程桌面、文件管理器、数据库客户端和 API 调试工具。',
      themeConfig: {
        nav: [
          { text: '首页', link: '/' },
          { text: '快速开始', link: '/guide/getting-started' },
          {
            text: '功能',
            items: [
              {
                text: '连接与终端',
                items: [
                  { text: '连接与协议', link: '/guide/protocols' },
                  { text: '分屏与快捷命令', link: '/guide/workspace' },
                  { text: '终端历史与搜索', link: '/guide/performance' },
                  { text: '性能对比', link: '/guide/benchmark' }
                ]
              },
              {
                text: '服务器与设备',
                items: [
                  { text: '服务器资源监控', link: '/guide/server-monitor' },
                  { text: '文件管理', link: '/guide/file-manager' },
                  { text: '数据库客户端', link: '/guide/database' },
                  { text: 'API 调试', link: '/guide/api' },
                  { text: 'Android 设备', link: '/guide/adb' }
                ]
              },
              {
                text: 'AI 与远程',
                items: [
                  { text: 'AI Agent 与 MCP', link: '/guide/mcp' },
                  { text: '会话分享', link: '/guide/session-share' },
                  { text: '浏览器远程访问', link: '/guide/remote-access' },
                  { text: '远程节点', link: '/guide/remote-node' }
                ]
              }
            ]
          },
          { text: '下载', link: 'https://github.com/rty813/nexterm/releases' }
        ],
        sidebar: {
          '/guide/': [
            {
              text: '开始',
              items: [
                { text: '安装与首次连接', link: '/guide/getting-started' },
                { text: '导入会话与配置', link: '/guide/migration' }
              ]
            },
            {
              text: '连接与终端',
              items: [
                { text: '连接与协议', link: '/guide/protocols' },
                { text: '分屏与快捷命令', link: '/guide/workspace' },
                { text: '终端历史与搜索', link: '/guide/performance' },
                { text: '性能对比', link: '/guide/benchmark' }
              ]
            },
            {
              text: '服务器与设备',
              items: [
                { text: '服务器资源监控', link: '/guide/server-monitor' },
                { text: '文件管理', link: '/guide/file-manager' },
                { text: '数据库客户端', link: '/guide/database' },
                { text: 'API 调试', link: '/guide/api' },
                { text: 'Android 设备 (ADB)', link: '/guide/adb' }
              ]
            },
            {
              text: 'AI 与远程访问',
              items: [
                { text: 'AI Agent 与 MCP', link: '/guide/mcp' },
                { text: '会话分享', link: '/guide/session-share' },
                { text: '浏览器远程访问', link: '/guide/remote-access' },
                { text: '远程节点', link: '/guide/remote-node' },
                { text: '自建中继', link: '/guide/relay' }
              ]
            },
            {
              text: '扩展与开发',
              items: [
                { text: '插件 (实验性)', link: '/guide/plugins' },
                { text: '从源码构建', link: '/guide/building' }
              ]
            }
          ]
        },
        outline: { label: '本页内容', level: [2, 3] },
        darkModeSwitchLabel: '外观',
        darkModeSwitchTitle: '切换到深色模式',
        lightModeSwitchTitle: '切换到浅色模式',
        sidebarMenuLabel: '文档目录',
        returnToTopLabel: '返回顶部',
        langMenuLabel: '选择语言',
        skipToContentLabel: '跳到正文',
        docFooter: { prev: '上一页', next: '下一页' },
        lastUpdated: { text: '最后更新于' },
        editLink: {
          pattern: 'https://github.com/rty813/nexterm/edit/main/website/:path',
          text: '在 GitHub 上编辑此页'
        },
        footer: {
          message: '基于 MIT / Apache-2.0 双许可证开源',
          copyright: 'Copyright © 2026 Nexterm Contributors'
        }
      }
    },
    en: {
      label: 'English',
      lang: 'en-US',
      link: '/en/',
      description:
        'Nexterm is an open-source Windows terminal for SSH, serial ports, ADB and local shells, with remote desktops, file management, database access and API testing.',
      themeConfig: {
        nav: [
          { text: 'Home', link: '/en/' },
          { text: 'Get started', link: '/en/guide/getting-started' },
          {
            text: 'Features',
            items: [
              {
                text: 'Terminal',
                items: [
                  { text: 'Connections and protocols', link: '/en/guide/protocols' },
                  { text: 'Panes and quick commands', link: '/en/guide/workspace' },
                  { text: 'Scrollback and search', link: '/en/guide/performance' },
                  { text: 'Benchmarks', link: '/en/guide/benchmark' }
                ]
              },
              {
                text: 'Servers and devices',
                items: [
                  { text: 'Server monitoring', link: '/en/guide/server-monitor' },
                  { text: 'File management', link: '/en/guide/file-manager' },
                  { text: 'Databases', link: '/en/guide/database' },
                  { text: 'API testing', link: '/en/guide/api' },
                  { text: 'Android devices', link: '/en/guide/adb' }
                ]
              },
              {
                text: 'AI & Remote',
                items: [
                  { text: 'AI agents and MCP', link: '/en/guide/mcp' },
                  { text: 'Session sharing', link: '/en/guide/session-share' },
                  { text: 'Browser access', link: '/en/guide/remote-access' },
                  { text: 'Remote nodes', link: '/en/guide/remote-node' }
                ]
              }
            ]
          },
          { text: 'Download', link: 'https://github.com/rty813/nexterm/releases' }
        ],
        sidebar: {
          '/en/guide/': [
            {
              text: 'Start',
              items: [
                { text: 'Install and connect', link: '/en/guide/getting-started' },
                { text: 'Import sessions', link: '/en/guide/migration' }
              ]
            },
            {
              text: 'Terminal',
              items: [
                { text: 'Connections and protocols', link: '/en/guide/protocols' },
                { text: 'Panes and quick commands', link: '/en/guide/workspace' },
                { text: 'Scrollback and search', link: '/en/guide/performance' },
                { text: 'Benchmarks', link: '/en/guide/benchmark' }
              ]
            },
            {
              text: 'Servers and devices',
              items: [
                { text: 'Server monitoring', link: '/en/guide/server-monitor' },
                { text: 'File management', link: '/en/guide/file-manager' },
                { text: 'Databases', link: '/en/guide/database' },
                { text: 'API testing', link: '/en/guide/api' },
                { text: 'Android devices (ADB)', link: '/en/guide/adb' }
              ]
            },
            {
              text: 'AI & Remote',
              items: [
                { text: 'AI agents and MCP', link: '/en/guide/mcp' },
                { text: 'Session sharing', link: '/en/guide/session-share' },
                { text: 'Browser access', link: '/en/guide/remote-access' },
                { text: 'Remote nodes', link: '/en/guide/remote-node' },
                { text: 'Self-hosted relay', link: '/en/guide/relay' }
              ]
            },
            {
              text: 'Extend & Build',
              items: [
                { text: 'Plugins (Experimental)', link: '/en/guide/plugins' },
                { text: 'Build from source', link: '/en/guide/building' }
              ]
            }
          ]
        },
        editLink: {
          pattern: 'https://github.com/rty813/nexterm/edit/main/website/:path',
          text: 'Edit this page on GitHub'
        },
        footer: {
          message: 'Released under the MIT / Apache-2.0 dual license.',
          copyright: 'Copyright © 2026 Nexterm Contributors'
        }
      }
    }
  }
})
