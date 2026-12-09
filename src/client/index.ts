/**
 * whaletv-workbench browser half: two slot registrations sharing one
 * store — the sidebar entry and the frame-wide dashboard panel.
 *
 * - SidebarEntry fills `sidebar.footer.action` with the workbench trigger.
 * - WorkbenchPanel fills `shell.overlay` with the dashboard (groups /
 *   skills / update flow).
 *
 * The plugin's scalar preference (updateRepo) is edited through the dsh
 * ≥ 0.1.7 auto-generated config page projected from the Host Config schema —
 * no custom settings card anymore (0.7.1).
 *
 * Slot declarations from the shipped shell are awaited via
 * `ctx.slots.inject`, so apply order against ui-sidebar / ui-layout is free.
 */
import type { Context as ClientContext } from '@deepseek-ai/cordis'
// Type-only: ctx.remote (openWorkspacePath) Context merge from the API remotes.
import type {} from '@deepseek-ai/dsh-api-remotes/client'
// The client Session object layer. Imported as an explicit type (not the
// ambient `ctx.sessions` merge) because the Host half also pulls in core
// dsh-session's conflicting `sessions: SessionStore` merge into the shared
// tsc program — the cast below picks the client ISessions unambiguously.
import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client'
// Type-only: ctx.slots (SlotRegistry) Context merge, owned by ui-renderer.
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
// The per-session input resolver, acquired by explicit type for symmetry with
// ISessions above.
import type { IConversation } from '@deepseek-ai/dsh-client-ui-conversation/client'
import { writeClipboard } from '@deepseek-ai/dsh-client-ui-primitives'
// Type-only: pull the uiWorkspace Context merge (startSession navigation).
import type {} from '@deepseek-ai/dsh-client-ui-workspace/client'
import type { WorkbenchInjected } from './contract.ts'
import type {
  WorkbenchConfigSaveResult, WorkbenchHealth, WorkbenchMarketDetail,
  WorkbenchMarketInstallRequest, WorkbenchMarketInstallResult, WorkbenchMarketSearch,
  WorkbenchSessionFollowupResult,
  WorkbenchSkillImportRequest, WorkbenchSkillImportResult, WorkbenchSkillInstallRequest,
  WorkbenchSkillInstallResult, WorkbenchSkillLifecycleResult, WorkbenchSkillList,
  WorkbenchSkillRemoveResult, WorkbenchSkillUpdateResult, WorkbenchState,
  WorkbenchUpdateCheckResult, WorkbenchUpdateHistory, WorkbenchUpdateProgress,
  WorkbenchUpdateResult, WorkbenchUpdateRollbackResult, WorkbenchUpdateSkipResult, WorkbenchUsage,
  WorkbenchUsageRecordResult,
} from '../shared.ts'
import { trackedFetch } from './net.ts'
import { createWorkbenchStore } from './store.ts'
import { SidebarEntry } from './SidebarEntry.tsx'
import { WorkbenchPanel } from './WorkbenchPanel.tsx'

export type { SidebarEntryProps, WorkbenchPanelProps, WorkbenchInjected } from './contract.ts'
export type {
  WorkbenchItem, WorkbenchGroup, WorkbenchConfig, WorkbenchState, WorkbenchUpdateResult,
  WorkbenchSkillSummary, WorkbenchSkillList,
} from '../shared.ts'

/**
 * Required client services:
 * - slots: keyed / list slot registrations
 * - uiWorkspace: startSession navigation (the workspaces controller no longer
 *   carries it; dsh moved session-start to the uiWorkspace service)
 * - remote / remote.session: Host RPC for the native path opener
 *   (`session.openWorkspacePath` replaced the old client workspaces.openPath)
 * - sessions: current-session selection + per-session scope resolution
 * - conversation: per-session input resolver, to drop `/<skill>` into the
 *   current session's composer
 */
export const inject = [
  'slots', 'uiWorkspace', 'remote', 'remote.session', 'sessions', 'conversation',
]

/**
 * Raise a Host route's JSON payload; non-ok results throw their error text.
 * Tolerant of non-JSON bodies so a stale Host (route not yet loaded, e.g.
 * before a dsh web restart) surfaces as an actionable message instead of a
 * cryptic JSON parse error.
 */
async function fetchJson<T extends { ok: boolean; error?: string }>(url: string, init?: RequestInit): Promise<T> {
  const response = await trackedFetch(url, init)
  const text = await response.text()
  let body: unknown = null
  if (text !== '') {
    try { body = JSON.parse(text) } catch { body = null }
  }
  if (response.ok && body !== null && typeof body === 'object' && (body as { ok?: unknown }).ok === true) {
    return body as T
  }
  if (body !== null && typeof body === 'object' && typeof (body as { error?: unknown }).error === 'string') {
    throw new Error((body as { error: string }).error)
  }
  if (text === '') {
    throw new Error(`服务端返回空响应（HTTP ${response.status}）。工作台的服务端接口可能尚未加载：请重启 dsh web 后重试。`)
  }
  if (text.trimStart().startsWith('<!doctype') || text.trimStart().startsWith('<html')) {
    throw new Error(`接口 ${url} 未在服务端注册（HTTP ${response.status} 返回了页面）。请重启 dsh web 后重试。`)
  }
  throw new Error(`HTTP ${response.status}`)
}

/**
 * Register the sidebar entry and the panel once their slot declarations land
 * on the ledger; one store handle is shared by both registrations. The
 * plugin's preferences live on the dsh ≥ 0.1.7 auto-generated config page
 * (Host Config schema projection) — no settings card here anymore.
 * @param ctx - client root context.
 */
export function apply(ctx: ClientContext): void {
  const store = createWorkbenchStore()

  const injected = (): WorkbenchInjected => ({
    openUrl: (url) => {
      // Inside the Electron desktop client (dsh-web-launcher), hand the URL
      // to the client's own tabbed browser: its window-open handler treats
      // the 'dsh-tab' window feature as "open a client tab" instead of
      // shell.openExternal. Plain browsers ignore the unknown feature and
      // open a normal tab in the default browser.
      const inDesktop = (window as unknown as { dshDesktop?: unknown }).dshDesktop !== undefined
      window.open(url, '_blank', inDesktop ? 'noopener,noreferrer,dsh-tab' : 'noopener,noreferrer')
    },
    openPath: async (path) => {
      // Native path opening moved between dsh generations: the
      // session-controller RPC `session.openWorkspacePath` (≤ 0.2.0-rc.2)
      // became the workspace-files API `desktopFiles.open({ path })` on
      // current master. Access both structurally — typed against the
      // minimal shape each returns — so one build spans every running dsh
      // without an inject-list change (older hosts simply leave
      // `desktopFiles` undefined and take the legacy branch).
      const remotes = ctx.remote as unknown as {
        desktopFiles?: {
          open: (request: { path: string }) => Promise<{ ok: boolean; error?: { message: string } }>
        }
        session?: {
          openWorkspacePath?: (request: { path: string }) => Promise<{ ok: boolean; error?: { message: string } }>
        }
      }
      const viaDesktop = await remotes.desktopFiles?.open({ path })
      if (viaDesktop !== undefined) {
        if (!viaDesktop.ok) throw new Error(`打开路径失败：${viaDesktop.error?.message ?? '未知错误'}`)
        return
      }
      const viaSession = await remotes.session?.openWorkspacePath?.({ path })
      if (viaSession === undefined) {
        throw new Error('当前 dsh 未提供打开本地路径的 remote 接口（desktopFiles 与 session.openWorkspacePath 均不可用）')
      }
      if (!viaSession.ok) {
        throw new Error(`打开路径失败：${viaSession.error?.message ?? '未知错误'}`)
      }
    },
    startSession: () => {
      ctx.uiWorkspace.startSession()
    },
    copyPrompt: async (text) => {
      await writeClipboard(text)
    },
    loadState: () => fetchJson<WorkbenchState>('/whaletv/workbench/state'),
    saveConfig: (config) => fetchJson<WorkbenchConfigSaveResult>('/whaletv/workbench/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(config),
    }),
    update: () => fetchJson<WorkbenchUpdateResult>('/whaletv/workbench/update', { method: 'POST' }),
    checkUpdate: () => fetchJson<WorkbenchUpdateCheckResult>('/whaletv/workbench/update/check'),
    loadUpdateHistory: () => fetchJson<WorkbenchUpdateHistory>('/whaletv/workbench/update/history'),
    loadProgress: () => fetchJson<WorkbenchUpdateProgress>('/whaletv/workbench/update/progress'),
    skipUpdate: (sha: string) =>
      fetchJson<WorkbenchUpdateSkipResult>('/whaletv/workbench/update/skip', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sha }),
      }),
    rollbackUpdate: () => fetchJson<WorkbenchUpdateRollbackResult>('/whaletv/workbench/update/rollback', { method: 'POST' }),
    loadUsage: () => fetchJson<WorkbenchUsage>('/whaletv/workbench/usage'),
    recordUsage: async (itemId: string) => {
      // Fire-and-forget telemetry: a failed ledger write must never break the
      // launch the user asked for.
      try {
        return await fetchJson<WorkbenchUsageRecordResult>('/whaletv/workbench/usage/record', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ itemId }),
        })
      } catch {
        return { ok: false }
      }
    },
    checkHealth: () => fetchJson<WorkbenchHealth>('/whaletv/workbench/health'),
    loadSkills: () => fetchJson<WorkbenchSkillList>('/whaletv/workbench/skills'),
    installSkill: (request: WorkbenchSkillInstallRequest) =>
      fetchJson<WorkbenchSkillInstallResult>('/whaletv/workbench/skills/install', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(request),
      }),
    importSkill: (request: WorkbenchSkillImportRequest) =>
      fetchJson<WorkbenchSkillImportResult>('/whaletv/workbench/skills/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(request),
      }),
    removeSkill: (name: string) =>
      fetchJson<WorkbenchSkillRemoveResult>('/whaletv/workbench/skills/remove', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name }),
      }),
    suspendSkill: (name: string, suspended: boolean) =>
      fetchJson<WorkbenchSkillLifecycleResult>('/whaletv/workbench/skills/suspend', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, suspended }),
      }),
    restoreSkill: (name: string) =>
      fetchJson<WorkbenchSkillLifecycleResult>('/whaletv/workbench/skills/restore', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name }),
      }),
    purgeSkill: (name: string) =>
      fetchJson<WorkbenchSkillLifecycleResult>('/whaletv/workbench/skills/purge', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name }),
      }),
    updateSkill: (name: string) =>
      fetchJson<WorkbenchSkillUpdateResult>('/whaletv/workbench/skills/update', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name }),
      }),
    marketSearch: (keyword: string, source?: string) => {
      const params = new URLSearchParams({ q: keyword })
      if (source !== undefined && source !== '' && source !== 'all') params.set('source', source)
      return fetchJson<WorkbenchMarketSearch>(`/whaletv/workbench/skills/market/search?${params.toString()}`)
    },
    marketDetail: (source: string, slug: string, ownerHandle?: string) => {
      const params = new URLSearchParams({ source, slug })
      if (ownerHandle !== undefined && ownerHandle !== '') params.set('owner', ownerHandle)
      return fetchJson<WorkbenchMarketDetail>(`/whaletv/workbench/skills/market/detail?${params.toString()}`)
    },
    marketInstall: (request: WorkbenchMarketInstallRequest) =>
      fetchJson<WorkbenchMarketInstallResult>('/whaletv/workbench/skills/market/install', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(request),
      }),
    followup: (prompt, sessionId) =>
      fetchJson<WorkbenchSessionFollowupResult>('/whaletv/workbench/session/followup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt, ...(sessionId !== undefined ? { sessionId } : {}) }),
      }),
    referenceSkill: (name) => {
      // Reference the skill inline in the CURRENT session: write `/<name>`
      // into its composer draft and let the user send it (dsh's `/` skill
      // trigger resolves it), instead of spawning a new session.
      //
      // dsh ≥ 0.1.6 moved "which session is on screen" out of the sessions
      // catalog (SessionListState lost `current`; navigation belongs to view
      // owners). The canonical client-side read is the `mainView` retention
      // source — the same heuristic ui-layout's DocumentTitle and the
      // workspace browser use: exactly one session is retained by the main
      // view, and that is the one whose composer the user sees.
      const sessions = ctx.get('sessions') as unknown as ISessions | undefined
      const conversation = ctx.get('conversation') as unknown as IConversation | undefined
      if (sessions === undefined || conversation === undefined) return { ok: false, reason: 'no-session' }
      const list = sessions.list.getSnapshot()
      const currentId = Object.values(list.byId).find(session => (session.retainedBy.mainView ?? 0) > 0)?.id
      if (currentId === undefined) return { ok: false, reason: 'no-session' }
      const actx = sessions.scope(currentId)
      if (actx === undefined) return { ok: false, reason: 'no-session' }
      conversation.input.for(actx).setDraft(`/${name}`)
      return { ok: true }
    },
  })

  ctx.slots.inject('sidebar.footer.action', () => ctx.slots.register(
    {
      // name = the declared slot key being filled; id = this entry's identity
      // inside the list slot (required for kind 'list').
      name: 'sidebar.footer.action',
      id: 'whaletv-workbench.sidebar',
      store,
      inject: injected,
    },
    SidebarEntry,
  ))
  ctx.slots.inject('shell.overlay', () => ctx.slots.register(
    {
      name: 'shell.overlay',
      id: 'whaletv-workbench.panel',
      store,
      inject: injected,
    },
    WorkbenchPanel,
  ))
}
