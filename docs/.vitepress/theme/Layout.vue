<script setup lang="ts">
import { useRoute } from 'vitepress'
import DefaultTheme from 'vitepress/theme'
import { nextTick, onMounted, watch } from 'vue'
import InstallCommand from './components/InstallCommand.vue'

const { Layout } = DefaultTheme
const route = useRoute()

/** The guide's sidebar is longer than most screens, so a page opened from a search or a link may be below its end */
const showActivePageInSidebar = async () => {
  // The sidebar opens the page's group after the route changes
  await nextTick()
  const sidebar = document.querySelector('.VPSidebar')
  const link = sidebar?.querySelector('.is-link.is-active')
  if (!sidebar || !link) {
    return
  }
  const { top, bottom } = link.getBoundingClientRect()
  const view = sidebar.getBoundingClientRect()
  if (top < view.top || bottom > view.bottom) {
    sidebar.scrollTop += top - view.top - view.height / 2
  }
}

onMounted(showActivePageInSidebar)
watch(() => route.path, showActivePageInSidebar, { flush: 'post' })
</script>

<template>
  <Layout>
    <template #home-hero-info-after>
      <InstallCommand command="npm i @node-ts/bus-core @node-ts/bus-messages" />
    </template>
  </Layout>
</template>
