/**
 * Browser-half contracts: the props composition for the two slot registrations
 * (sidebar footer action + frame-wide overlay panel) and the injected face the
 * panel drives. Data reads come from the shared workbench store; Host actions
 * arrive through the inject factories.
 */
import type { PropsRuntime, PropsStore } from '@deepseek-ai/dsh-client-ui-slots'
// Type-only: pull the sidebar's SlotMap merge (sidebar.footer.action).
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
// Type-only: pull the layout's SlotMap merge (shell.overlay).
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type {
  WorkbenchConfig, WorkbenchConfigSaveResult, WorkbenchHealth, WorkbenchMarketDetail,
  WorkbenchMarketInstallRequest, WorkbenchMarketInstallResult, WorkbenchMarketSearch,
  WorkbenchSessionFollowupResult,
  WorkbenchSkillImportRequest, WorkbenchSkillImportResult, WorkbenchSkillInstallRequest,
  WorkbenchSkillInstallResult, WorkbenchSkillLifecycleResult, WorkbenchSkillList,
  WorkbenchSkillRemoveResult, WorkbenchSkillUpdateResult, WorkbenchState,
  WorkbenchUpdateCheckResult, WorkbenchUpdateHistory, WorkbenchUpdateProgress,
  WorkbenchUpdateResult, WorkbenchUpdateRollbackResult, WorkbenchUpdateSkipResult, WorkbenchUsage,
} from '../shared.ts'
import type { createWorkbenchStore } from './store.ts'

/** Injected face shared by both registrations (plain data and callbacks only). */
export type WorkbenchInjected = {
  /** Open a web target in a new tab. */
  openUrl: (url: string) => void
  /** Open a local file/app with the Host OS default handler. */
  openPath: (path: string) => Promise<void>
  /** Start a new blank session (the skill-entry "use in session" fallback). */
  startSession: () => void
  /** Copy an arbitrary string to the clipboard. */
  copyPrompt: (text: string) => Promise<void>
  /** Fetch the workbench state (version, git, entry config) from the Host. */
  loadState: () => Promise<WorkbenchState>
  /** Persist the whole entry config; the Host writes workbench.json. */
  saveConfig: (config: WorkbenchConfig) => Promise<WorkbenchConfigSaveResult>
  /** POST the one-click update; resolves the Host's structured result. */
  update: () => Promise<WorkbenchUpdateResult>
  /**
   * Fetch + ahead/behind + incoming commit list, without touching the
   * working tree (roadmap P1-8). Surfaces the "检查更新" flow's data.
   */
  checkUpdate: () => Promise<WorkbenchUpdateCheckResult>
  /** Read the rolling update-attempt log persisted by the Host (P1-9). */
  loadUpdateHistory: () => Promise<WorkbenchUpdateHistory>
  /** Poll the running update pipeline's stage (③). */
  loadProgress: () => Promise<WorkbenchUpdateProgress>
  /** Mark the given upstream head as skipped; the checker stops nagging until the remote moves (P1-10). */
  skipUpdate: (sha: string) => Promise<WorkbenchUpdateSkipResult>
  /** Reset to the state before the last successful update and hot-inject (P1-9). */
  rollbackUpdate: () => Promise<WorkbenchUpdateRollbackResult>
  /** Read the launch-count ledger behind the 最近使用 rail (P2-12). */
  loadUsage: () => Promise<WorkbenchUsage>
  /** Bump one item's launch counter (fire-and-forget from the panel, P2-12). */
  recordUsage: (itemId: string) => Promise<{ ok: boolean }>
  /** Probe every configured entry's reachability (P2-16). */
  checkHealth: () => Promise<WorkbenchHealth>
  /** Fetch the current skill catalog (ctx.skills.snapshot) projection. */
  loadSkills: () => Promise<WorkbenchSkillList>
  /** Install a workbench-owned skill from an inline markdown body. */
  installSkill: (request: WorkbenchSkillInstallRequest) => Promise<WorkbenchSkillInstallResult>
  /** Import a skill from a git repo (bundle or flat markdown at an optional sub-path). */
  importSkill: (request: WorkbenchSkillImportRequest) => Promise<WorkbenchSkillImportResult>
  /** Remove a workbench-owned skill by name. */
  removeSkill: (name: string) => Promise<WorkbenchSkillRemoveResult>
  /** 停用 (suspended=true) / 启用 (false): park the files out of every provider's view. */
  suspendSkill: (name: string, suspended: boolean) => Promise<WorkbenchSkillLifecycleResult>
  /** Put a trashed skill's files back into the skills root. */
  restoreSkill: (name: string) => Promise<WorkbenchSkillLifecycleResult>
  /** Hard-delete a trashed skill's files and drop its record. */
  purgeSkill: (name: string) => Promise<WorkbenchSkillLifecycleResult>
  /** Re-clone a skill's recorded origin and apply a newer head (P3-21). */
  updateSkill: (name: string) => Promise<WorkbenchSkillUpdateResult>
  /** Search the aggregated skill market (SkillHub + ClawHub, Host-proxied). */
  marketSearch: (keyword: string, source?: string) => Promise<WorkbenchMarketSearch>
  /** Fetch one market skill's metadata + SKILL.md body (Host-proxied). */
  marketDetail: (source: string, slug: string, ownerHandle?: string) => Promise<WorkbenchMarketDetail>
  /** Install a market skill: download + safe-extract into $DSH_HOME/skills. */
  marketInstall: (request: WorkbenchMarketInstallRequest) => Promise<WorkbenchMarketInstallResult>
  /**
   * Queue an ordinary follow-up turn on a live agent (agent.followup).
   * Preferred over clipboard-copy + startSession when the caller knows the
   * visible session id; falls back to Host `currentInitiator()` otherwise
   * (usually unavailable inside an HTTP handler, so the browser should pass
   * the session id whenever it can).
   */
  followup: (prompt: string, sessionId?: string) => Promise<WorkbenchSessionFollowupResult>
  /**
   * Drop `/<skillName>` into the CURRENT session's composer (not a new
   * session), so the user references the skill inline via dsh's `/` trigger
   * and sends it themselves. Returns `{ ok: false, reason: 'no-session' }`
   * when no session is open to receive the draft.
   */
  referenceSkill: (name: string) => { ok: boolean; reason?: 'no-session' }
}

/** Full sidebar entry props: owner wide flag + store share + injected face. */
export type SidebarEntryProps =
  & PropsRuntime<'sidebar.footer.action'>
  & PropsStore<ReturnType<typeof createWorkbenchStore>>
  & WorkbenchInjected

/** Full panel props: overlay owner (empty) + store share + injected face. */
export type WorkbenchPanelProps =
  & PropsRuntime<'shell.overlay'>
  & PropsStore<ReturnType<typeof createWorkbenchStore>>
  & WorkbenchInjected
