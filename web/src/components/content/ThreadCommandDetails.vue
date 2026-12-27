<template>
  <slot :command="detail?.command ?? message.commandExecution?.command ?? ''"
    :output="detail?.output ?? message.commandExecution?.aggregatedOutput ?? ''" :status="status" />
</template>

<script setup lang="ts">
import { ref, watch } from 'vue'
import { useUiLanguage } from '../../composables/useUiLanguage'
import type { UiMessage } from '../../types/codex'

const props = defineProps<{ message: UiMessage; threadId: string }>()
const { t } = useUiLanguage()
const detail = ref<{ command: string; output: string }>()
const status = ref('')

watch(() => [props.threadId, props.message.turnId, props.message.id, props.message.commandExecution?.detailsDeferred] as const,
  async ([threadId, turnId, itemId, deferred], _, onCleanup) => {
    detail.value = undefined
    status.value = ''
    if (!deferred || !threadId || !turnId) return
    status.value = t('Loading…')
    const request = new AbortController()
    onCleanup(() => request.abort())
    try {
      const response = await fetch('/codex-api/thread-command-detail?' + new URLSearchParams({ threadId, turnId, itemId }),
        { signal: request.signal, cache: 'no-store' })
      if (!response.ok) throw new Error('Command detail could not be read')
      const data = await response.json() as { command: string; output: string }
      if (!request.signal.aborted) {
        detail.value = data
        status.value = ''
      }
    } catch {
      if (!request.signal.aborted) status.value = t('Command detail could not be read')
    }
  }, { immediate: true })
</script>
