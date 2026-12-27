<template>
  <div ref="rootRef" class="control-bar" aria-label="会话控制" :aria-busy="busy" :data-open="expanded">
    <button v-if="hasPendingSend" class="control-pending" type="button" :disabled="busy" @click="expanded = true; checkDelivery()">发送待确认 · 核对</button>
    <button ref="triggerRef" class="control-toggle" type="button" aria-label="网页控制选项" :title="label"
      aria-haspopup="dialog" :aria-expanded="expanded" :class="{ attention }" @click="expanded = !expanded">
      <span v-if="!hasPendingSend" role="status">{{ summary }}</span>
      <IconTablerDots />
    </button>
    <Teleport to="body">
    <div v-if="expanded" ref="panelRef" class="control-menu" :style="menuStyle" role="dialog" aria-label="网页控制选项" @keydown.esc.stop.prevent="closeMenu">
    <div class="control-actions">
      <strong class="control-heading">{{ label }}</strong>
      <p class="control-description">{{ explanation }}</p>
      <button v-if="!state?.proof || hasPendingSend" class="control-primary" type="button" :disabled="busy || retrying || state?.transferring" @click="takeover(false)">{{ otherOwner ? '接管并检查写入' : '重新连接并检查写入' }}</button>
      <button v-else-if="!isRunning" :disabled="busy || retrying" @click="checkWriter">{{ retrying ? '正在检查…' : '重新检查写入状态' }}</button>
      <button v-if="state?.proof && state.queue?.paused && state.queue.count" type="button" :disabled="busy || Boolean(state.queue.pendingMessageId)" @click="resumeQueue">继续队列</button>
      <button v-if="hasPendingSend" type="button" :disabled="busy" @click="checkDelivery">核对上一条发送</button>
      <button v-if="hasPendingSend" type="button" :disabled="busy" @click="clearUncertain">已核对历史，允许下一次发送</button>
      <button :disabled="busy" @click="refresh">刷新网页控制</button>
      <button v-if="state?.proof" :disabled="busy" @click="leave">退出控制</button>
      <button v-if="state?.turnId && isRunning" class="control-stop" :disabled="busy" @click="takeover(true)">停止任务并接管</button>
      <details class="control-help">
        <summary>交接说明</summary>
        <p>接管会保留双方草稿和运行中的任务。原网页变为只读。断线或切到后台超过 30 秒，其他网页可取得控制。</p>
        <p>接管或服务重启后，请核对队列，再点“继续队列”。发送待确认时，请先核对回执与历史，避免重复发送。</p>
        <p>网页控制只决定哪个网页可以发送。若桌面仍占用对话，请等待任务完成后再检查。返回桌面初始页或关闭聊天界面，不保证后台释放写入占用。</p>
      </details>
    </div>
      <p v-if="notice" class="control-notice" role="status">{{ notice }}</p>
      <p v-if="state?.queue?.count || state?.queue?.pendingMessageId" class="control-notice" role="status">{{ state.queue.reason || '队列正常运行' }}</p>
      <p v-if="releaseLabel" class="control-notice" role="status">{{ releaseLabel }}</p>
    </div>
    </Teleport>
  </div>
</template>
<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import IconTablerDots from '../icons/IconTablerDots.vue'
import { conversationStates, refreshControl, claimControl, releaseControl, heartbeatControl, checkPendingSend, clearPendingSend, pendingSendByThreadId, restorePendingSends, resumeQueueControl } from '../../api/conversationControl'
const props = defineProps<{ threadId: string; retrying?: boolean }>()
const emit = defineEmits<{ acquired: []; retry: [onChecked: (success: boolean) => void]; statusKnown: [known: boolean] }>()
const busy = ref(false)
const notice = ref('')
const expanded = ref(false)
const connectionKnown = ref(false)
const rootRef = ref<HTMLElement | null>(null)
const triggerRef = ref<HTMLButtonElement | null>(null)
const panelRef = ref<HTMLElement | null>(null)
const menuStyle = ref<Record<string, string>>({})
function placeMenu() {
  const rect = triggerRef.value?.getBoundingClientRect()
  if (!rect) return
  const width = panelRef.value?.getBoundingClientRect().width ?? 0
  const right = Math.min(Math.max(8, window.innerWidth - rect.right), Math.max(8, window.innerWidth - width - 8))
  menuStyle.value = { bottom: `${window.innerHeight - rect.top + 6}px`, right: `${right}px`, maxHeight: `${Math.max(48, rect.top - 12)}px` }
}
function closeMenu() { expanded.value = false; triggerRef.value?.focus() }
function onOutsidePointer(event: PointerEvent) {
  if (event.target instanceof Node && !rootRef.value?.contains(event.target) && !panelRef.value?.contains(event.target)) expanded.value = false
}
watch(expanded, async value => { if (value) { await nextTick(); placeMenu(); panelRef.value?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus() } })
onMounted(() => { window.addEventListener('pointerdown', onOutsidePointer); window.addEventListener('resize', placeMenu); window.addEventListener('scroll', placeMenu, true) })
function setKnown(known: boolean) { connectionKnown.value = known; emit('statusKnown', known) }
const state = computed(() => conversationStates[props.threadId])
const hasPendingSend = computed(() => Boolean(pendingSendByThreadId[props.threadId]))
const otherOwner = computed(() => Boolean(state.value?.owner && !state.value.proof))
const isRunning = computed(() => ['running', 'approval'].includes(state.value?.activity ?? ''))
const paused = computed(() => state.value?.queue?.paused && (state.value.queue.count || state.value.queue.pendingMessageId))
const attention = computed(() => Boolean(otherOwner.value || paused.value || state.value?.activity === 'external' || (!connectionKnown.value && notice.value)))
const summary = computed(() => {
  if (!connectionKnown.value) return notice.value ? '连接异常' : '会话'
  if (state.value?.transferring) return '交接中'
  if (otherOwner.value) return '只读 · 接管'
  if (state.value?.activity === 'external') return '占用 · 检查'
  if (paused.value) return state.value?.queue?.pendingMessageId ? '队列待核对' : '队列暂停'
  return state.value?.executionSource === 'desktop' ? '桌面协同' : '会话'
})
const explanation = computed(() => {
  if (!connectionKnown.value) return '正在确认连接。草稿会保留在本页。'
  if (otherOwner.value) return '接管后可在这里发送。当前任务会继续，双方草稿都不会自动发送。'
  if (state.value?.activity === 'external') return '桌面或其他后台可能仍在写入。任务结束后请重新检查。'
  if (paused.value) return '请先核对待发消息和顺序，确认后再继续。'
  if (state.value?.proof) return '可在本页发送。退出控制可让其他网页接手，当前任务会继续。'
  return '发送时自动取得控制，无需提前操作。'
})
const releaseLabel = computed(() => {
  const release = state.value?.writerRelease
  return release ? { pending: '原生写入权释放待确认', confirmed: '本次原生写入权释放已确认；下次发送仍需检查', invalidated: '先前释放结果已失效，需要重新检查' }[release.status] : ''
})
const label = computed(() => {
  const value = state.value
  if (!connectionKnown.value || !value) return '控制状态待确认'
  if (value.transferring) return '正在交接，请稍候'
  if (value.activity === 'external' && value.owner && !value.proof) return `其他${value.owner.label}控制 · 当前只读`
  if (value.activity === 'external') return '上次检查时原对话被占用'
  const owner = value.proof ? '本网页控制' : value.owner ? `其他${value.owner.label}控制 · 只读` : '发送时自动连接'
  return owner + (value.executionSource === 'desktop' ? ' · 桌面协同' : '')
})
async function run(action: () => Promise<unknown>) {
  if (busy.value) return
  busy.value = true; notice.value = ''
  try { await action() } catch (error) { notice.value = error instanceof Error ? error.message : '连接失败，请刷新状态。' } finally { busy.value = false }
}
async function refresh() { await run(async () => { try { await refreshControl(props.threadId); notice.value = ''; setKnown(true) } catch (error) { setKnown(false); throw error } }) }
async function takeover(stop: boolean) {
  const threadId = props.threadId
  const target = { expectedTurnId: state.value?.turnId ?? '', expectedConnectionId: state.value?.connectionId ?? '' }
  if (stop && !window.confirm('停止会保留已经完成的文件修改，不能撤销已执行操作。确认停止当前任务并接管？')) return
  await run(async () => {
    const claimed = await claimControl(threadId, true, stop, target)
    if (props.threadId !== threadId) return
    setKnown(true)
    notice.value = stop ? ['running', 'approval'].includes(claimed.activity) ? '目标轮次已结束，但已有新任务，请核对当前状态。草稿尚未发送。' : '目标轮次已确认结束，正在检查写入；草稿尚未发送。' : '网页控制已恢复，正在检查实际写入；草稿尚未发送。'
    emit('acquired'); checkWriter()
  })
}
async function resumeQueue() { await run(async () => { await resumeQueueControl(props.threadId); notice.value = '已明确继续队列；按当前顺序检查并发送，不会重发待确认消息。' }) }
function checkWriter() {
  const threadId = props.threadId
  emit('retry', success => {
    if (props.threadId !== threadId) return
    if (!success) notice.value = '本次写入检查未通过。请查看对话中的错误，草稿尚未发送。'
    else if (state.value?.activity === 'idle') notice.value = hasPendingSend.value ? '写入检查通过，但上一条发送仍待核对。请先核对发送结果。' : '原对话写入检查通过。请手动发送草稿，不会自动重发。'
    else notice.value = '网页控制已恢复；执行状态请查看会话控制栏。草稿尚未发送。'
  })
}
async function leave() { await run(async () => { await releaseControl(props.threadId); notice.value = '已退出控制，正在执行的任务继续运行。' }) }
async function checkDelivery() { await run(async () => { notice.value = await checkPendingSend(props.threadId) }) }
function clearUncertain() {
  if (window.confirm('请先核对最新历史和活动任务。确认已经核对，并自行决定下一条消息？')) { clearPendingSend(props.threadId); notice.value = '已清除待确认标记，没有自动发送消息。' }
}
let timer: ReturnType<typeof setTimeout> | undefined
let generation = 0
let polling = false
function schedulePoll() {
  clearTimeout(timer)
  const urgent = attention.value || isRunning.value || expanded.value || !connectionKnown.value
  timer = setTimeout(poll, urgent ? 5000 : 12_000)
}
async function poll() {
  const threadId = props.threadId
  if (!threadId || document.hidden || polling) return
  if (busy.value) { schedulePoll(); return }
  const current = generation
  polling = true
  try {
    if (conversationStates[threadId]?.proof) {
      await heartbeatControl(threadId).catch(() => refreshControl(threadId))
    } else await refreshControl(threadId)
    if (current === generation) {
      if (!connectionKnown.value) notice.value = ''
      setKnown(true)
    }
  } catch (error) {
    if (current === generation) {
      notice.value = error instanceof Error ? error.message : '正在重新连接，请刷新。'
      setKnown(false)
    }
  } finally {
    if (current === generation) {
      polling = false
      if (!document.hidden) schedulePoll()
    }
  }
}
function onVisibilityChange() {
  clearTimeout(timer)
  if (!document.hidden) void poll()
}
onMounted(() => document.addEventListener('visibilitychange', onVisibilityChange))
watch(() => props.threadId, (threadId, previous) => {
  restorePendingSends()
  generation++; notice.value = ''; expanded.value = false; clearTimeout(timer)
  if (previous && conversationStates[previous]?.proof) void releaseControl(previous).catch(() => undefined)
  setKnown(false)
  polling = false
  if (threadId) void poll()
}, { immediate: true })
onBeforeUnmount(() => { generation++; clearTimeout(timer); document.removeEventListener('visibilitychange', onVisibilityChange); window.removeEventListener('pointerdown', onOutsidePointer); window.removeEventListener('resize', placeMenu); window.removeEventListener('scroll', placeMenu, true); if (conversationStates[props.threadId]?.proof) void releaseControl(props.threadId).catch(() => undefined) })
</script>
<style scoped>
.control-bar { display: flex; align-items: center; gap: 4px; min-width: 0; max-width: 100%; color: inherit; font-size: 0.75rem; }
.control-bar .control-toggle { display: inline-flex; align-items: center; gap: 5px; min-height: 28px; padding: 3px 7px; border-radius: 7px; white-space: nowrap; }
.control-toggle svg { width: 15px; height: 15px; }
.control-toggle[aria-expanded='true'] { background: rgb(128 128 128 / 12%); }
.control-bar .attention { color: #a14b00; background: rgb(234 179 8 / 12%); }
:global(:root.dark .control-bar .attention) { color: #fbbf24; }
.control-heading { font-size: .875rem; padding: 7px 9px 0; }
.control-description { margin: 0; padding: 2px 9px 8px; line-height: 1.55; opacity: .8; }
.control-actions .control-primary { color: #1767cc; background: rgb(59 130 246 / 9%); }
:global(:root.dark .control-primary) { color: #93c5fd; }
.control-actions .control-stop { color: #be123c; }
:global(:root.dark .control-stop) { color: #fb7185; }
.control-menu { position: fixed; z-index: 400; width: min(22rem, calc(100vw - 16px)); overflow-y: auto; padding: 5px; border: 1px solid #e4e4e7; border-radius: 9px; background: #fff; color: #3f3f46; font-size: .8125rem; box-shadow: 0 8px 25px #0002; animation: control-open .12s ease-out; }
:global(:root.dark .control-menu) { background: #202223; color: #e4e4e7; border-color: #52525b; }
@keyframes control-open { from { opacity: 0; transform: translateY(4px); } to { opacity: 1; transform: translateY(0); } }
.control-pending { color: #be123c; border: 1px solid currentColor; }
:global(:root.dark .control-pending) { color: #fb7185; }
.control-actions { display: flex; flex-direction: column; gap: 2px; }
button, .control-help > summary { border: 0; border-radius: 5px; padding: 7px 9px; color: inherit; background: transparent; cursor: pointer; font: inherit; text-align: left; }
.control-actions > button { width: 100%; }
button:disabled { opacity: .5; cursor: default; } button:hover:enabled { background: rgb(128 128 128 / 12%); }
.control-help { min-width: 0; width: 100%; } .control-help > summary { width: 100%; }
.control-help p, .control-notice { font-size: 0.8125rem; line-height: 1.65; margin: 6px 0 0; overflow-wrap: anywhere; }
.control-help button { display: block; width: 100%; margin-top: 4px; } .control-notice { color: inherit; padding: 0 9px; }
@media (prefers-reduced-motion: reduce) { .control-toggle { transition: none; } .control-menu { animation: none; } }
</style>
