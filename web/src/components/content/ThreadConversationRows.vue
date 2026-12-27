<template>
  <template v-for="message in messages" :key="message.id">
    <li v-if="activityByAnchor.has(message.id)" class="turn-activity">
      <details v-if="activityByAnchor.get(message.id)!.messages.length" :open="opened.has(message.id)" @toggle="onToggle(message.id, $event)">
        <summary>{{ durationLabel(message.id) }}</summary>
        <ul v-if="opened.has(message.id)" class="turn-activity-steps">
          <template v-for="step in activityByAnchor.get(message.id)!.messages" :key="step.id">
            <slot :message="step" />
          </template>
        </ul>
      </details>
      <span v-else>{{ durationLabel(message.id) }}</span>
    </li>
    <slot v-if="activityByAnchor.get(message.id)?.keepAnchor !== false" :message="message" />
  </template>
</template>

<script setup lang="ts">
import { reactive } from 'vue'
import { useUiLanguage } from '../../composables/useUiLanguage'
import type { UiMessage } from '../../types/codex'
import { formatTurnDuration, type CompletedTurnActivity } from '../../utils/conversationPresentation'

const props = defineProps<{ messages: UiMessage[]; activityByAnchor: Map<string, CompletedTurnActivity> }>()
defineSlots<{ default(props: { message: UiMessage }): unknown }>()
const { t } = useUiLanguage()
const opened = reactive(new Set<string>())

function durationLabel(anchorId: string): string {
  const durationMs = props.activityByAnchor.get(anchorId)?.durationMs
  return durationMs === undefined ? t('Task activity') : t('Worked for {duration}', { duration: formatTurnDuration(durationMs) })
}

function onToggle(anchorId: string, event: Event): void {
  if ((event.currentTarget as HTMLDetailsElement).open) opened.add(anchorId)
  else opened.delete(anchorId)
}
</script>

<style scoped>
.turn-activity {
  color: var(--text-muted, #71717a);
  font-size: 0.875rem;
}

.turn-activity summary {
  width: fit-content;
  cursor: pointer;
}

.turn-activity-steps {
  list-style: none;
  margin: 0.5rem 0;
  padding: 0 0 0 0.75rem;
  border-inline-start: 1px solid currentColor;
}
</style>
