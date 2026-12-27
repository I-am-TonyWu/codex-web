import { reactive } from 'vue'
import type { ReasoningEffort } from '../types/codex'
export type FastTier = 'priority' | 'fast'
export type TurnTier = FastTier | 'default'
export type ModelCapability = {
  efforts: ReasoningEffort[]
  defaultEffort: ReasoningEffort
  displayName?: string
  isDefault?: boolean
  fastTier?: FastTier
  fastDescription?: string
}
export const modelCapabilities = reactive<Record<string, ModelCapability>>({})
export const effortLabels: Record<string,string> = { none:'None', minimal:'Minimal', low:'Low', medium:'Medium', high:'High', xhigh:'Extra high', max:'Max', ultra:'Ultra' }
