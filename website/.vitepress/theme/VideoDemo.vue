<script setup lang="ts">
import { withBase } from 'vitepress'

defineProps<{
  src: string
  width: string
  height: string
  poster?: string
  caption?: string
}>()
</script>

<template>
  <figure class="nx-video">
    <video
      :src="withBase(src)"
      :poster="poster ? withBase(poster) : undefined"
      :width="width"
      :height="height"
      muted
      :aria-label="caption"
      playsinline
      controls
      preload="none"
    ></video>
    <figcaption v-if="caption">{{ caption }}</figcaption>
  </figure>
</template>
