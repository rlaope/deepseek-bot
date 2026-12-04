/** The companion's script: loaded on its own, after the chat, so a failure here costs only her. */
import { mountCompanion, type CompanionHandle, type MountOptions } from './character/index.ts'

const api: { mount(options: MountOptions): CompanionHandle; current: CompanionHandle | null } = {
  current: null,
  mount(options) {
    api.current = mountCompanion(options)
    return api.current
  },
}
window.DeepbotCompanion = api
