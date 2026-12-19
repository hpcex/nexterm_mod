<script setup lang="ts">
import { ref } from 'vue'
import { useData, withBase } from 'vitepress'

defineProps<{ src: string; alt: string; width: string; height: string }>()
const { lang } = useData()
const viewer = ref<HTMLDialogElement>()
</script>

<template>
  <figure class="doc-image">
    <button
      type="button"
      class="enlarge"
      :aria-label="(lang === 'zh-CN' ? '放大查看' : 'Enlarge ') + alt"
      @click="viewer?.showModal()"
    >
      <img :src="withBase(src)" :alt="alt" :width="width" :height="height" loading="lazy" />
    </button>
    <dialog ref="viewer" :aria-label="alt" @click.self="viewer?.close()">
      <button
        class="close"
        :aria-label="lang === 'zh-CN' ? '关闭图片' : 'Close image'"
        @click="viewer?.close()"
      >
        ×
      </button>
      <img :src="withBase(src)" loading="lazy" :alt="alt" @click="viewer?.close()" />
    </dialog>
  </figure>
</template>
<style scoped>
.doc-image {
  width: fit-content;
  max-width: 100%;
}
.enlarge {
  display: block;
  max-width: 100%;
  cursor: zoom-in;
}
dialog {
  border: none;
  padding: 0;
  background: transparent;
  overflow: visible;
  max-width: 94vw;
  max-height: 88dvh;
}
dialog::backdrop {
  background: #050c1bce;
  backdrop-filter: blur(4px);
}
dialog img {
  max-height: 86dvh;
  max-width: 94vw;
  border-radius: 9px;
  cursor: zoom-out;
}
.close {
  position: absolute;
  right: 0;
  bottom: calc(100% + 4px);
  width: 34px;
  height: 34px;
  border-radius: 50%;
  background: #12213e;
  color: white;
  font-size: 24px;
}
</style>
