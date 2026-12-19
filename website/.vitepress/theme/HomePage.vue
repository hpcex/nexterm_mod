<script setup lang="ts">
import { computed, ref, onMounted, onBeforeUnmount, nextTick } from 'vue'
import { withBase, useData } from 'vitepress'
import { VPNavBarSearch } from 'vitepress/theme'
import Icon from './HomeIcon.vue'
import { demos, features, tests } from './home'
import { version } from '../../package.json'

const { lang, isDark } = useData()
const locale = computed(() => (lang.value.startsWith('en') ? 'en' : 'zh'))
const en = computed(() => locale.value === 'en')
const repo = 'https://github.com/rty813/nexterm'
const releases = repo + '/releases'
const guide = (name: string | { zh: string; en: string }) => {
  const path = typeof name === 'string' ? name : name[locale.value]
  return withBase((en.value ? '/en' : '') + '/guide/' + path)
}
const image = (name: string) =>
  withBase('/media/' + (name.includes('{lang}') ? name.replace('{lang}', locale.value) : name + '.jpg'))
const background = {
  '--morning': 'url(' + withBase('/media/morning.png') + ')',
  '--evening': 'url(' + withBase('/media/evening.png') + ')'
}
const nav = [
  { id: 'demos', zh: '功能演示', en: 'Demos' },
  { id: 'bench', zh: '性能对比', en: 'Benchmarks' },
  { id: 'more', zh: '更多功能', en: 'Features' },
  { id: 'download', zh: '下载', en: 'Download' }
]
const openMenu = ref(false)
const menuButton = ref<HTMLButtonElement>()
const current = ref('')
const themeLabel = computed(() =>
  isDark.value
    ? en.value
      ? 'Use light theme'
      : '切换到浅色模式'
    : en.value
      ? 'Use dark theme'
      : '切换到深色模式'
)
const demoIndex = ref(0)
const demo = computed(() => demos[demoIndex.value])
const copy = computed(() => demo.value[locale.value])
const movie = ref<HTMLVideoElement>()
const playing = ref(false)
const metric = ref(0)
const test = computed(() => tests[metric.value])
const rows = computed(() => {
  const all = Math.max(...test.value.rows.flatMap((r) => r.values.map(Number)))
  return test.value.rows.map((row) => {
    const max = test.value.id === 'latency' ? Math.max(...row.values.map(Number)) : all
    return {
      label: row[locale.value],
      cells: row.values.map((value) => ({ value, width: (100 * Number(value)) / max + '%' }))
    }
  })
})
const viewer = ref<HTMLDialogElement>()
const preview = ref<{ name: string; title: string }>()
function zoom(name: string, title: string) {
  movie.value?.pause()
  preview.value = { name, title }
  viewer.value?.showModal()
}
function selectDemo(index: number) {
  if (index === demoIndex.value) return
  movie.value?.pause()
  playing.value = false
  demoIndex.value = index
}
async function play() {
  playing.value = true
  await nextTick()
  const video = movie.value
  if (video) {
    video.focus({ preventScroll: true })
    try {
      await video.play()
    } catch {
      // Switching demos interrupts pending playback. Keep the native controls for manual playback.
    }
  }
}
function tabKeys(event: KeyboardEvent) {
  const tabs = Array.from((event.currentTarget as HTMLElement).querySelectorAll<HTMLButtonElement>('button'))
  const i = tabs.indexOf(event.target as HTMLButtonElement)
  const target: Record<string, number> = {
    Home: 0,
    End: tabs.length - 1,
    ArrowLeft: (i + tabs.length - 1) % tabs.length,
    ArrowRight: (i + 1) % tabs.length
  }
  const index = target[event.key]
  if (!Number.isInteger(index)) return
  event.preventDefault()
  tabs[index].focus()
  tabs[index].click()
}
function trackSection() {
  const atEnd = window.scrollY + window.innerHeight >= document.documentElement.scrollHeight - 4
  current.value = atEnd
    ? 'download'
    : (nav
        .filter((n) => (document.getElementById(n.id)?.getBoundingClientRect().top ?? Infinity) < 120)
        .at(-1)?.id ?? '')
}
function closeMenu() {
  if (openMenu.value) {
    openMenu.value = false
    menuButton.value?.focus()
  }
}
let observer: IntersectionObserver | undefined
onMounted(() => {
  trackSection()
  window.addEventListener('scroll', trackSection, { passive: true })
  if (movie.value && 'IntersectionObserver' in window) {
    observer = new IntersectionObserver(([entry]) => {
      if (!entry.isIntersecting && !document.fullscreenElement) movie.value?.pause()
    })
    observer.observe(movie.value)
  }
})
onBeforeUnmount(() => {
  observer?.disconnect()
  window.removeEventListener('scroll', trackSection)
})
</script>

<template>
  <div id="top" class="nx-home" :style="background" @click="openMenu = false" @keydown.esc="closeMenu">
    <a href="#main" class="skip">{{ en ? 'Skip to content' : '跳到正文' }}</a>
    <header>
      <nav class="flex" :aria-label="en ? 'Main navigation' : '主导航'">
        <a class="flex brand" href="#top"><img :src="withBase('/logo.svg')" alt="" />Nexterm</a>
        <div id="links" class="flex nav-main" :class="{ open: openMenu }">
          <a
            v-for="n in nav"
            :key="n.id"
            :aria-current="current === n.id ? 'location' : undefined"
            :href="'#' + n.id"
            >{{ n[locale] }}</a
          >
          <a :href="guide('getting-started')">{{ en ? 'Docs' : '使用文档' }}</a>
        </div>
        <div class="flex nav-end">
          <VPNavBarSearch />
          <a
            class="locale"
            :href="withBase(en ? '/' : '/en/')"
            :hreflang="en ? 'zh-CN' : 'en'"
            :aria-label="en ? '简体中文' : 'English'"
            >{{ en ? '中文' : 'EN' }}</a
          >
          <a class="gh" :href="repo" target="_blank" rel="noreferrer" aria-label="GitHub"
            ><Icon name="github" /><span>GitHub</span><Icon name="external"
          /></a>
          <span class="v-line"></span>
          <button
            class="icon-btn"
            id="theme"
            :title="themeLabel"
            :aria-label="themeLabel"
            @click="isDark = !isDark"
          >
            <Icon :name="isDark ? 'sun' : 'moon'" />
          </button>
          <button
            class="icon-btn"
            id="menu"
            ref="menuButton"
            aria-controls="links"
            :aria-expanded="openMenu"
            :aria-label="en ? 'Navigation menu' : '导航菜单'"
            @click.stop="openMenu = !openMenu"
          >
            <Icon :name="openMenu ? 'x' : 'menu'" />
          </button>
        </div>
      </nav>
    </header>
    <main id="main">
      <section class="hero" aria-labelledby="heading">
        <h1 id="heading">Nexterm</h1>
        <p v-if="en">
          An open-source Windows terminal for SSH, serial ports, ADB and local shells. Edit remote files,
          query databases, test APIs and open remote desktops from one workspace.
        </p>
        <p v-else>
          一款开源的 Windows 终端，<wbr /><span>支持 SSH、串口、ADB 和本地 Shell。</span><br /><span
            >在同一个工作区编辑远程文件、查数据库、调试 API、连接远程桌面。</span
          >
        </p>
        <div class="actions">
          <a class="btn primary" :href="releases" target="_blank" rel="noreferrer"
            ><Icon name="win" />{{ en ? 'Download' : '下载' }} v{{ version }}</a
          >
          <a class="btn" :href="guide('getting-started')"
            ><Icon name="book" />{{ en ? 'Get started' : '快速开始' }}</a
          >
        </div>
        <button
          class="product"
          @click="zoom('hero', en ? 'Nexterm workspace' : 'Nexterm 主界面')"
          :aria-label="en ? 'Enlarge the Nexterm workspace' : '放大查看 Nexterm 主界面'"
        >
          <img
            :src="image('hero')"
            width="1124"
            height="680"
            :alt="
              en
                ? 'Session list, SSH terminal and file browser'
                : '会话列表、SSH 终端和同步切换目录的文件浏览器'
            "
          />
          <span class="zoom"><Icon name="zoom" /></span>
        </button>
      </section>
      <section class="wrap section" id="demos" aria-labelledby="demos-title">
        <h2 id="demos-title">{{ en ? 'Demos' : '功能演示' }}</h2>
        <div class="tabs" role="tablist" aria-labelledby="demos-title" @keydown="tabKeys">
          <button
            v-for="(d, i) in demos"
            :id="'tab-' + i"
            :key="d.file"
            role="tab"
            :aria-selected="demoIndex === i"
            :tabindex="demoIndex === i ? 0 : -1"
            aria-controls="presentation"
            @click="selectDemo(i)"
          >
            <Icon :name="d.icon" />{{ d[locale].label }}
          </button>
        </div>
        <div class="demo" role="tabpanel" id="presentation" :aria-labelledby="'tab-' + demoIndex">
          <div class="player">
            <video
              ref="movie"
              v-show="playing"
              controls
              playsinline
              preload="none"
              :src="playing ? withBase('/media/' + demo.file + '.mp4') : undefined"
              :aria-label="copy.title"
            ></video>
            <button
              class="poster"
              v-if="!playing"
              :aria-label="(en ? 'Play ' : '播放演示') + copy.title"
              @click="play"
            >
              <img :src="image(demo.file)" loading="lazy" alt="" />
              <span class="play"><Icon name="play" /></span><span class="duration">{{ demo.duration }}</span>
            </button>
          </div>
          <div class="copy" aria-live="polite" aria-atomic="true">
            <h3>{{ copy.title }}</h3>
            <p v-for="paragraph in [copy.intro, copy.detail]" :key="paragraph">
              <template v-for="(part, j) in paragraph.split('`')" :key="j"
                ><template v-if="j % 2 === 0">{{ part }}</template
                ><kbd v-else-if="part.startsWith('Ctrl+')">{{ part }}</kbd
                ><code v-else>{{ part }}</code></template
              >
            </p>
            <a class="text-link" :href="guide(demo.guide)">{{ copy.link }} <Icon name="arrow" /></a>
          </div>
        </div>
      </section>

      <section id="bench" class="section" aria-labelledby="bench-title">
        <div class="wrap">
          <div class="flex section-top">
            <h2 id="bench-title">{{ en ? 'Terminal benchmarks' : '终端性能对比' }}</h2>
            <div class="switch" role="tablist" aria-labelledby="bench-title" @keydown="tabKeys">
              <button
                v-for="(m, i) in tests"
                :key="m.id"
                :id="m.id"
                role="tab"
                :aria-selected="metric === i"
                aria-controls="results"
                :tabindex="metric === i ? 0 : -1"
                @click="metric = i"
              >
                {{ m[locale].label }}
              </button>
            </div>
          </div>
          <div id="results" role="tabpanel" :aria-labelledby="test.id" aria-live="polite">
            <p id="bench-caption">{{ test[locale].caption }}</p>
            <div class="board">
              <table aria-describedby="bench-caption">
                <thead>
                  <tr>
                    <th scope="col">{{ en ? 'Test' : '测试项目' }}</th>
                    <th scope="col"><i></i>Nexterm</th>
                    <th scope="col"><i></i>WindTerm <span>2.7.0</span></th>
                    <th scope="col"><i></i>NyaTerm <span>2.1.0</span></th>
                  </tr>
                </thead>
                <tbody>
                  <tr v-for="row in rows" :key="row.label">
                    <th scope="row">{{ row.label }}</th>
                    <td v-for="(cell, i) in row.cells" :key="i">
                      <div class="measure">
                        <div class="track" aria-hidden="true"><b :style="{ width: cell.width }"></b></div>
                        <span>{{ cell.value }}</span>
                      </div>
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
            <p id="bench-note">{{ test[locale].note }}</p>
          </div>
          <details>
            <summary>{{ en ? 'Test setup and method' : '测试环境与方法' }} <Icon name="down" /></summary>
            <p v-if="en">
              All three terminals ran on Windows 11 with a Ryzen 7 5700G and 32 GB RAM. They used the same WSL
              Ubuntu instance, 120 columns and 40 rows, with 14 px Consolas. Nexterm and WindTerm kept full
              scrollback. NyaTerm kept 10,000 lines. System memory usage ranged from 78% to 88%.
            </p>
            <p v-else>
              测试机使用 Ryzen 7 5700G 和 32 GB 内存，运行 Windows 11。三个终端都连接本机的 WSL Ubuntu，窗口为
              120 列 × 40 行，字体为 Consolas 14 px。Nexterm 和 WindTerm 开启完整历史记录，NyaTerm 保留 1
              万行。测试时系统内存占用在 78% 到 88% 之间，部分结果波动较大。
            </p>
            <a class="text-link" :href="guide('benchmark')"
              >{{ en ? 'Full results and test scripts' : '查看完整结果与测试脚本' }} <Icon name="arrow"
            /></a>
          </details>
        </div>
      </section>
      <section id="more" class="section wrap" aria-labelledby="more-title">
        <h2 id="more-title">{{ en ? 'More features' : '更多功能' }}</h2>
        <div class="grid">
          <article v-for="f in features" :key="f.image" class="feature" :class="{ 'feature-wide': f.guide === 'api' }">
            <button
              class="thumb"
              @click="zoom(f.image, f[locale][0])"
              :aria-label="(en ? 'Enlarge ' : '放大查看') + f[locale][0]"
            >
              <img
                :src="image(f.image)"
                :alt="f[locale][0]"
                loading="lazy"
                :style="{ objectPosition: f.position }"
              />
              <span class="zoom"><Icon name="zoom" /></span>
            </button>
            <div>
              <h3>
                <a :href="guide(f.guide)">{{ f[locale][0] }} <Icon name="arrow" /></a>
              </h3>
              <p>{{ f[locale][1] }}</p>
            </div>
          </article>
        </div>
      </section>
      <section id="download" class="download" aria-labelledby="download-title">
        <h2 id="download-title">{{ en ? 'Download Nexterm' : '下载 Nexterm' }}</h2>
        <p v-if="en">For 64-bit Windows 10 and 11. Portable mode is available.</p>
        <p v-else>适用于 Windows 10 / 11（64 位），<span>支持便携模式。</span></p>
        <div class="actions">
          <a class="btn primary" :href="releases" target="_blank" rel="noreferrer"
            ><Icon name="win" />{{ en ? 'Download' : '下载' }} v{{ version }}</a
          >
          <a class="btn" :href="guide('building')"
            ><Icon name="code" />{{ en ? 'Build from source' : '从源码构建' }}</a
          >
        </div>
        <a class="text-link" :href="guide('migration')"
          >{{ en ? 'Import sessions from other clients' : '从 WindTerm、Xshell 等客户端导入会话' }}
          <Icon name="arrow"
        /></a>
      </section>
    </main>
    <footer>
      <div class="wrap flex">
        <a class="brand flex" href="#top"><img :src="withBase('/logo.svg')" alt="" />Nexterm</a>
        <span class="license">{{ en ? 'MIT or Apache-2.0' : 'MIT / Apache-2.0 双许可证' }}</span>
        <div class="links flex">
          <a :href="guide('getting-started')">{{ en ? 'Docs' : '使用文档' }}</a>
          <a :href="releases" target="_blank" rel="noreferrer">{{ en ? 'All releases' : '所有版本' }}</a>
          <a :href="repo + '/issues'" target="_blank" rel="noreferrer"
            >{{ en ? 'Issues' : '反馈问题' }} <Icon name="external"
          /></a>
        </div>
      </div>
    </footer>
    <dialog id="viewer" ref="viewer" aria-labelledby="viewer-title" @click.self="viewer?.close()">
      <div class="bar flex">
        <h2 id="viewer-title">{{ preview?.title }}</h2>
        <button class="icon-btn" :aria-label="en ? 'Close image' : '关闭图片'" @click="viewer?.close()">
          <Icon name="x" />
        </button>
      </div>
      <img v-if="preview" :src="image(preview.name)" :alt="preview.title" />
    </dialog>
  </div>
</template>
<style scoped src="./home.css"></style>
