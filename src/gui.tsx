import { For, Index, Show, createEffect, createMemo, createSignal, onCleanup, onMount } from "solid-js"
import { BrowserWindow, ipcMain, screen, shell, type Rectangle } from "electron"
import { mkdirSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import popoutHtmlRaw from "../dist/popout/index.html?raw"
import popoutPreloadRaw from "../dist/popout/preload.cjs?raw"
import {
  Command,
  MenuItem,
  Panel,
  Plugin,
  SettingsPage,
  Slot,
  Store,
  Style,
  TitlebarItem,
  usePlugin,
  type Context as GuiContext,
  type PanelProps,
  type PanelTab,
  type Persisted,
  type SessionPanelMenuItem,
} from "@opencode/plugin/gui"
import { Schema } from "effect"
import css from "./gui.css?inline"
import { PopoutIpc } from "./popout-ipc"
import { KanbanRpc } from "./rpc"
import {
  COLUMNS,
  COLUMN_TITLES,
  createChecklistID,
  type CardFinishedEvent,
  type CardView,
  type ChecklistItem,
  type Column,
  type SmartSummaryModel,
} from "./types"

import { messages } from "./i18n"
function errorText(error: unknown): string {
  if (error instanceof Error) return error.message
  if (typeof error === "string") return error
  try {
    return JSON.stringify(error)
  } catch {
    return String(error)
  }
}

function columnLabel(ctx: GuiContext, column: Column): string {
  return ctx.t(`column.${column}`) || COLUMN_TITLES[column]
}

function baseName(path: string | null): string {
  if (!path) return ""
  const parts = path.split("/").filter(Boolean)
  return parts[parts.length - 1] ?? path
}

function outcomeKey(outcome: string): string | null {
  if (outcome === "succeeded") return "status.done"
  if (outcome === "failed") return "status.failed"
  if (outcome === "interrupted") return "status.interrupted"
  return null
}

type SortField = "updated" | "created" | "title"
type SortDirection = "asc" | "desc"

interface BoardViewState {
  readonly remember: boolean
  readonly query: string
  readonly project: string
  readonly runningOnly: boolean
  readonly sortField: SortField
  readonly sortDirection: SortDirection
}

const BoardViewSchema = Schema.Struct({
  remember: Schema.Boolean,
  query: Schema.String,
  project: Schema.String,
  runningOnly: Schema.Boolean,
  sortField: Schema.Literals(["updated", "created", "title"] as const),
  sortDirection: Schema.Literals(["asc", "desc"] as const),
})

const DEFAULT_BOARD_VIEW: BoardViewState = {
  remember: false,
  query: "",
  project: "",
  runningOnly: false,
  sortField: "updated",
  sortDirection: "desc",
}

function isDefaultBoardView(state: BoardViewState): boolean {
  return (
    state.remember === DEFAULT_BOARD_VIEW.remember &&
    state.query === DEFAULT_BOARD_VIEW.query &&
    state.project === DEFAULT_BOARD_VIEW.project &&
    state.runningOnly === DEFAULT_BOARD_VIEW.runningOnly &&
    state.sortField === DEFAULT_BOARD_VIEW.sortField &&
    state.sortDirection === DEFAULT_BOARD_VIEW.sortDirection
  )
}

interface CardDialogProps {
  ctx: GuiContext
  mode: "create" | "edit"
  card?: CardView
  cards: CardView[]
  defaultDirectory: string
  onClose: () => void
  onSaved: (card: CardView, created: boolean) => void
}

function CardDialog(props: CardDialogProps) {
  const ctx = props.ctx
  const [title, setTitle] = createSignal(props.card?.title ?? "")
  const [prompt, setPrompt] = createSignal(props.card?.prompt ?? "")
  const [directory, setDirectory] = createSignal(props.defaultDirectory)
  const [column, setColumn] = createSignal<Column>(props.card?.column ?? "todo")
  const [summary, setSummary] = createSignal(props.card?.summary ?? "")
  const [parentID, setParentID] = createSignal(props.card?.parentCardID ?? "")
  const [checklist, setChecklist] = createSignal<ChecklistItem[]>(props.card?.checklist ?? [])
  const [newItem, setNewItem] = createSignal("")
  const [worktree, setWorktree] = createSignal(props.card?.worktree ?? false)
  const [start, setStart] = createSignal(false)
  const [busy, setBusy] = createSignal(false)
  const [error, setError] = createSignal<string | null>(null)

  const parentOptions = () =>
    props.cards.filter((card) => card.sessionID !== props.card?.sessionID)

  let columnSelect: HTMLSelectElement | undefined
  let parentSelect: HTMLSelectElement | undefined

  createEffect(() => {
    if (columnSelect) columnSelect.value = column()
  })

  createEffect(() => {
    if (parentSelect) parentSelect.value = parentID()
  })

  function addChecklistItem() {
    const text = newItem().trim()
    if (!text) return
    setChecklist([...checklist(), { id: createChecklistID(), text, done: false }])
    setNewItem("")
  }

  function toggleChecklistAt(index: number, done: boolean) {
    setChecklist((items) => items.map((item, i) => (i === index ? { ...item, done } : item)))
  }

  function renameChecklistAt(index: number, text: string) {
    setChecklist((items) => items.map((item, i) => (i === index ? { ...item, text } : item)))
  }

  function removeChecklistAt(index: number) {
    setChecklist((items) => items.filter((_, i) => i !== index))
  }

  async function save() {
    if (busy()) return
    if (!title().trim()) {
      setError(ctx.t("error.titleRequired"))
      return
    }
    setBusy(true)
    setError(null)
    const rpc = ctx.client.rpc(KanbanRpc)
    try {
      if (props.mode === "create") {
        const result = (await rpc.create({
          title: title(),
          prompt: prompt(),
          column: column(),
          directory: directory(),
          parentCardID: parentID() || null,
          checklist: checklist(),
          worktree: worktree(),
          start: start(),
        })) as { card: CardView }
        props.onSaved(result.card, true)
      } else {
        const patch: Record<string, unknown> = {
          sessionID: props.card!.sessionID,
          title: title(),
          prompt: prompt(),
          column: column(),
          parentCardID: parentID() || null,
          checklist: checklist(),
        }
        if (summary() !== (props.card?.summary ?? "")) patch.summary = summary()
        if (!props.card?.startedAt && !props.card?.worktreeDirectory && worktree() !== (props.card?.worktree ?? false)) {
          patch.worktree = worktree()
        }
        const result = (await rpc.update(patch)) as { card: CardView }
        props.onSaved(result.card, false)
      }
    } catch (err) {
      setError(errorText(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <ctx.ui.Dialog
      title={
        props.mode === "edit" && props.card?.key
          ? `${props.card.key} — ${ctx.t("dialog.edit")}`
          : ctx.t(props.mode === "create" ? "dialog.create" : "dialog.edit")
      }
      size="large"
      footer={
        <div class="kb-dialog-footer">
          <ctx.ui.Button onClick={props.onClose} disabled={busy()}>
            {ctx.t("action.cancel")}
          </ctx.ui.Button>
          <ctx.ui.Button variant="contrast" onClick={() => void save()} busy={busy()}>
            {ctx.t(props.mode === "create" ? "action.create" : "action.save")}
          </ctx.ui.Button>
        </div>
      }
    >
      <div class="kb-form">
        <label class="kb-field">
          <span class="kb-label">{ctx.t("field.title")}</span>
          <ctx.ui.TextInput
            label={ctx.t("field.title")}
            value={title()}
            onInput={setTitle}
            size="large"
            autofocus
            onSubmit={() => void save()}
          />
        </label>

        <label class="kb-field">
          <span class="kb-label">{ctx.t("field.prompt")}</span>
          <textarea
            class="kb-textarea"
            rows={5}
            value={prompt()}
            placeholder={ctx.t("field.prompt.placeholder")}
            onInput={(event) => setPrompt(event.currentTarget.value)}
          />
        </label>

        <div class="kb-field">
          <span class="kb-label">{ctx.t("checklist.title")}</span>
          <div class="kb-checklist-editor">
            <Index each={checklist()}>
              {(item, index) => (
                <div class="kb-checklist-row">
                  <input
                    type="checkbox"
                    class="kb-checklist-checkbox"
                    checked={item().done}
                    aria-label={ctx.t("checklist.title")}
                    onChange={(event) => toggleChecklistAt(index, event.currentTarget.checked)}
                  />
                  <input
                    class="kb-input kb-checklist-input"
                    value={item().text}
                    aria-label={ctx.t("checklist.itemPlaceholder")}
                    placeholder={ctx.t("checklist.itemPlaceholder")}
                    onInput={(event) => renameChecklistAt(index, event.currentTarget.value)}
                  />
                  <ctx.ui.IconButton
                    icon="trash"
                    label={ctx.t("checklist.remove")}
                    size="small"
                    variant="ghost-muted"
                    onClick={() => removeChecklistAt(index)}
                  />
                </div>
              )}
            </Index>
            <Show when={checklist().length === 0}>
              <div class="kb-hint">{ctx.t("checklist.empty")}</div>
            </Show>
            <div class="kb-checklist-add">
              <input
                class="kb-input"
                value={newItem()}
                placeholder={ctx.t("checklist.placeholder")}
                aria-label={ctx.t("checklist.placeholder")}
                onInput={(event) => setNewItem(event.currentTarget.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault()
                    addChecklistItem()
                  }
                }}
              />
              <ctx.ui.Button size="small" variant="neutral" icon="plus" onClick={addChecklistItem}>
                {ctx.t("action.add")}
              </ctx.ui.Button>
            </div>
          </div>
        </div>

        <div class="kb-row">
          <label class="kb-field">
            <span class="kb-label">{ctx.t("field.column")}</span>
            <select
              ref={(element) => {
                columnSelect = element
              }}
              class="kb-select"
              onChange={(event) => setColumn(event.currentTarget.value as Column)}
            >
              <For each={COLUMNS}>
                {(item) => (
                  <option value={item} selected={item === column()}>
                    {columnLabel(ctx, item)}
                  </option>
                )}
              </For>
            </select>
          </label>

          <label class="kb-field">
            <span class="kb-label">{ctx.t("field.parent")}</span>
            <select
              ref={(element) => {
                parentSelect = element
              }}
              class="kb-select"
              onChange={(event) => setParentID(event.currentTarget.value)}
            >
              <option value="" selected={parentID() === ""}>
                {ctx.t("field.none")}
              </option>
              <For each={parentOptions()}>
                {(item) => (
                  <option value={item.sessionID} selected={item.sessionID === parentID()}>
                    {item.title}
                  </option>
                )}
              </For>
            </select>
          </label>
        </div>

        <Show when={props.mode === "create"}>
          <label class="kb-field">
            <span class="kb-label">{ctx.t("field.directory")}</span>
            <ctx.ui.TextInput
              label={ctx.t("field.directory")}
              value={directory()}
              onInput={setDirectory}
              size="large"
            />
          </label>
          <ctx.ui.Switch
            label={ctx.t("field.worktree")}
            checked={worktree()}
            onChange={setWorktree}
          />
          <div class="kb-hint">{ctx.t("field.worktree.hint")}</div>
          <ctx.ui.Switch
            label={ctx.t("field.startNow")}
            checked={start()}
            onChange={setStart}
          />
        </Show>

        <Show when={props.mode === "edit"}>
          <Show
            when={props.card?.worktreeDirectory}
            fallback={
              <Show when={!props.card?.startedAt}>
                <ctx.ui.Switch
                  label={ctx.t("field.worktree")}
                  checked={worktree()}
                  onChange={setWorktree}
                />
                <div class="kb-hint">{ctx.t("field.worktree.hint")}</div>
              </Show>
            }
          >
            <div class="kb-hint">
              {ctx.t("field.worktree.locked", { path: props.card?.worktreeDirectory ?? "" })}
            </div>
          </Show>
          <label class="kb-field">
            <span class="kb-label">{ctx.t("field.summary")}</span>
            <textarea
              class="kb-textarea"
              rows={3}
              value={summary()}
              placeholder={ctx.t("field.summary.placeholder")}
              onInput={(event) => setSummary(event.currentTarget.value)}
            />
          </label>
        </Show>

        <Show when={error()}>
          <div class="kb-error">{error()}</div>
        </Show>
      </div>
    </ctx.ui.Dialog>
  )
}

interface ModelListEntry {
  providerID: string
  id: string
  name?: string
  type?: string
}

function encodeModelValue(model: SmartSummaryModel): string {
  return JSON.stringify([model.providerID, model.modelID])
}

function decodeModelValue(value: string): SmartSummaryModel | null {
  if (!value || value === "session") return null
  try {
    const parsed = JSON.parse(value) as unknown
    if (
      Array.isArray(parsed) &&
      typeof parsed[0] === "string" &&
      typeof parsed[1] === "string" &&
      parsed[0] &&
      parsed[1]
    ) {
      return { providerID: parsed[0], modelID: parsed[1] }
    }
  } catch {}
  return null
}

function KanbanSettingsPage(props: { ctx: GuiContext }) {
  const ctx = props.ctx
  const [loading, setLoading] = createSignal(true)
  const [saving, setSaving] = createSignal(false)
  const [models, setModels] = createSignal<Array<{ providerID: string; modelID: string; label: string }>>([])
  const [selected, setSelected] = createSignal("")
  const [settingsError, setSettingsError] = createSignal<string | null>(null)
  const [modelsError, setModelsError] = createSignal<string | null>(null)

  const modelOptions = createMemo(() => {
    const options: Array<{ value: string; label: string }> = [
      { value: "session", label: ctx.t("settings.model.session") },
    ]
    const seen = new Set<string>(["session"])
    for (const model of models()) {
      const value = encodeModelValue({ providerID: model.providerID, modelID: model.modelID })
      if (seen.has(value)) continue
      seen.add(value)
      options.push({ value, label: `${model.providerID} · ${model.label}` })
    }
    const current = selected()
    if (current && !seen.has(current)) {
      const parsed = decodeModelValue(current)
      if (parsed) {
        options.push({
          value: current,
          label: `${parsed.providerID} · ${parsed.modelID}`,
        })
      }
    }
    return options
  })

  onMount(() => {
    void (async () => {
      try {
        const [settingsResult, modelsResult] = await Promise.allSettled([
          ctx.client.rpc(KanbanRpc).getSettings({}),
          ctx.client.model.list(),
        ])
        if (ctx.signal.aborted) return
        if (settingsResult.status === "fulfilled") {
          const settings = settingsResult.value as { smartSummaryModel?: SmartSummaryModel | null }
          const model = settings.smartSummaryModel ?? null
          setSelected(model ? encodeModelValue(model) : "session")
        } else {
          setSettingsError(errorText(settingsResult.reason))
        }
        if (modelsResult.status === "fulfilled") {
          const data = (modelsResult.value as { data?: ModelListEntry[] }).data ?? []
          const mapped = data
            .filter((model) => !model.type || model.type === "chat")
            .map((model) => ({
              providerID: model.providerID,
              modelID: model.id,
              label: model.name?.trim() || model.id,
            }))
          mapped.sort(
            (a, b) =>
              a.providerID.localeCompare(b.providerID) ||
              a.label.localeCompare(b.label) ||
              a.modelID.localeCompare(b.modelID),
          )
          setModels(mapped)
        } else {
          setModelsError(errorText(modelsResult.reason))
        }
      } finally {
        if (!ctx.signal.aborted) setLoading(false)
      }
    })()
  })

  async function changeModel(next: string) {
    if (saving()) return
    const previous = selected()
    setSelected(next)
    setSaving(true)
    try {
      const model = decodeModelValue(next)
      const result = (await ctx.client.rpc(KanbanRpc).saveSettings({
        smartSummaryModel: model,
      })) as { smartSummaryModel?: SmartSummaryModel | null }
      if (ctx.signal.aborted) return
      const saved = result.smartSummaryModel ?? model
      setSelected(saved ? encodeModelValue(saved) : "session")
      setSettingsError(null)
      ctx.toast.show({
        title: ctx.t("panel.title"),
        description: ctx.t("settings.saved"),
        variant: "success",
      })
    } catch (err) {
      if (ctx.signal.aborted) return
      setSelected(previous)
      ctx.toast.show({
        title: ctx.t("panel.title"),
        description: errorText(err),
        variant: "error",
      })
    } finally {
      if (!ctx.signal.aborted) setSaving(false)
    }
  }

  return (
    <ctx.ui.SettingsLayout title={ctx.t("settings.title")} description={ctx.t("settings.description")}>
      <ctx.ui.SettingsSection
        title={ctx.t("settings.section")}
        footer={
          <Show when={settingsError() || modelsError()}>
            <div class="kb-settings-note">
              {settingsError() ?? `${ctx.t("settings.model.loadError")}: ${modelsError()}`}
            </div>
          </Show>
        }
      >
        <ctx.ui.SettingsRow
          id="kanban-smart-summary-model"
          title={ctx.t("settings.model.title")}
          description={ctx.t("settings.model.description")}
        >
          <ctx.ui.Select
            label={ctx.t("settings.model.title")}
            options={modelOptions()}
            value={selected() || "session"}
            placeholder={loading() ? ctx.t("settings.model.loading") : undefined}
            disabled={loading() || saving()}
            onChange={(value) => void changeModel(value)}
          />
        </ctx.ui.SettingsRow>
      </ctx.ui.SettingsSection>
    </ctx.ui.SettingsLayout>
  )
}

function BoardPanel(props: { panel: PanelProps; store: Persisted<BoardViewState, BoardViewState> }) {
  const ctx = usePlugin()
  const [cards, setCards] = createSignal<CardView[]>([])
  const [loading, setLoading] = createSignal(true)
  const [error, setError] = createSignal<string | null>(null)
  const [busy, setBusy] = createSignal<string | null>(null)
  const [dragged, setDragged] = createSignal<string | null>(null)
  const [dragOver, setDragOver] = createSignal<Column | null>(null)

  const saved = props.store.value
  const restore = saved.remember
  const [remember, setRemember] = createSignal(saved.remember)
  const [query, setQuery] = createSignal(restore ? saved.query : "")
  const [project, setProject] = createSignal(restore ? saved.project : "")
  const [runningOnly, setRunningOnly] = createSignal(restore ? saved.runningOnly : false)
  const [sortField, setSortField] = createSignal<SortField>(restore ? saved.sortField : DEFAULT_BOARD_VIEW.sortField)
  const [sortDirection, setSortDirection] = createSignal<SortDirection>(
    restore ? saved.sortDirection : DEFAULT_BOARD_VIEW.sortDirection,
  )

  let projectSelect: HTMLSelectElement | undefined
  let sortFieldSelect: HTMLSelectElement | undefined
  let sortDirectionSelect: HTMLSelectElement | undefined

  createEffect(() => {
    if (projectSelect) projectSelect.value = project()
  })

  createEffect(() => {
    if (sortFieldSelect) sortFieldSelect.value = sortField()
  })

  createEffect(() => {
    if (sortDirectionSelect) sortDirectionSelect.value = sortDirection()
  })

  createEffect(() => {
    const state: BoardViewState = {
      remember: remember(),
      query: query(),
      project: project(),
      runningOnly: runningOnly(),
      sortField: sortField(),
      sortDirection: sortDirection(),
    }
    if (state.remember) props.store.set(state)
  })

  let disposed = false
  let timer: ReturnType<typeof setInterval> | undefined

  const rpc = () => ctx.client.rpc(KanbanRpc)

  const filtersActive = () => query().trim() !== "" || project() !== "" || runningOnly()

  const canReset = () =>
    query() !== "" ||
    project() !== "" ||
    runningOnly() ||
    sortField() !== DEFAULT_BOARD_VIEW.sortField ||
    sortDirection() !== DEFAULT_BOARD_VIEW.sortDirection

  const projectDirectories = createMemo(() => {
    const directories = new Set<string>()
    for (const card of cards()) {
      if (card.directory) directories.add(card.directory)
    }
    if (project()) directories.add(project())
    return [...directories].sort((a, b) => a.localeCompare(b))
  })

  const projectOptions = createMemo(() => {
    const directories = projectDirectories()
    const counts = new Map<string, number>()
    for (const directory of directories) {
      const label = baseName(directory) || directory
      counts.set(label, (counts.get(label) ?? 0) + 1)
    }
    return directories.map((directory) => {
      const label = baseName(directory) || directory
      return {
        value: directory,
        label: (counts.get(label) ?? 0) > 1 ? directory : label,
      }
    })
  })

  const visibleCards = createMemo(() => {
    const needle = query().trim().toLocaleLowerCase()
    const selectedProject = project()
    const onlyRunning = runningOnly()
    const field = sortField()
    const multiplier = sortDirection() === "asc" ? 1 : -1
    const list = cards().filter((card) => {
      if (onlyRunning && !card.running) return false
      if (selectedProject && (card.directory ?? "") !== selectedProject) return false
      if (needle) {
        const haystack = `${card.key ?? ""}\n${card.title}\n${card.summary}\n${card.prompt}`.toLocaleLowerCase()
        if (!haystack.includes(needle)) return false
      }
      return true
    })
    list.sort((a, b) => {
      let compare = 0
      if (field === "updated") compare = a.updatedAt - b.updatedAt
      else if (field === "created") compare = a.createdAt - b.createdAt
      else compare = a.title.localeCompare(b.title, undefined, { sensitivity: "base" })
      if (compare === 0) compare = a.sessionID.localeCompare(b.sessionID)
      return compare * multiplier
    })
    return list
  })

  const cardsByColumn = createMemo(() => {
    const grouped: Record<Column, CardView[]> = { todo: [], in_progress: [], test: [], done: [] }
    for (const card of visibleCards()) grouped[card.column].push(card)
    return grouped
  })

  function changeRemember(next: boolean) {
    setRemember(next)
    if (!next) {
      resetView()
      props.store.set({ ...DEFAULT_BOARD_VIEW })
    }
  }

  function resetView() {
    setQuery("")
    setProject("")
    setRunningOnly(false)
    setSortField(DEFAULT_BOARD_VIEW.sortField)
    setSortDirection(DEFAULT_BOARD_VIEW.sortDirection)
  }

  async function refresh(silent = false) {
    if (!silent) setLoading(true)
    try {
      const result = (await rpc().list({})) as { cards: CardView[] }
      if (disposed) return
      setCards(result.cards ?? [])
      setError(null)
    } catch (err) {
      if (disposed) return
      setError(errorText(err))
    } finally {
      if (!silent && !disposed) setLoading(false)
    }
  }

  onMount(() => {
    if (!saved.remember && !isDefaultBoardView(saved)) {
      props.store.set({ ...DEFAULT_BOARD_VIEW })
    }
    void refresh()
    timer = setInterval(() => void refresh(true), 2500)
  })

  onCleanup(() => {
    disposed = true
    if (timer) clearInterval(timer)
  })

  function showError(err: unknown) {
    ctx.toast.show({ title: ctx.t("panel.title"), description: errorText(err), variant: "error" })
  }

  async function openSession(card: CardView) {
    const server = props.panel.session.server
    try {
      const info = await server.client.session.get({ sessionID: card.sessionID })
      if (info.time?.archived) {
        await server.client.session.update({ sessionID: card.sessionID, archived: false })
      }
    } catch (err) {
      showError(err)
      return
    }
    ctx.tabs.open({ server: server.id, id: card.sessionID }, { focus: true })
  }

  async function moveCard(card: CardView, column: Column) {
    if (card.column === column) return
    const key = `move:${card.sessionID}`
    setBusy(key)
    try {
      await rpc().update({ sessionID: card.sessionID, column })
      await refresh(true)
    } catch (err) {
      showError(err)
    } finally {
      setBusy(null)
    }
  }

  async function toggleChecklistItem(card: CardView, itemID: string, done: boolean) {
    const key = `check:${card.sessionID}:${itemID}`
    setBusy(key)
    const checklist = card.checklist.map((item) => (item.id === itemID ? { ...item, done } : item))
    try {
      setCards((prev) => prev.map((item) => (item.sessionID === card.sessionID ? { ...item, checklist } : item)))
      await rpc().update({ sessionID: card.sessionID, checklist })
      await refresh(true)
    } catch (err) {
      showError(err)
      await refresh(true)
    } finally {
      setBusy(null)
    }
  }

  async function startCard(card: CardView) {
    const key = `start:${card.sessionID}`
    setBusy(key)
    try {
      const result = (await rpc().start({ sessionID: card.sessionID })) as { card: CardView }
      await refresh(true)
      ctx.toast.show({ title: ctx.t("toast.started"), description: card.title, variant: "success" })
      await openSession(result.card ?? card)
    } catch (err) {
      showError(err)
    } finally {
      setBusy(null)
    }
  }

  async function refreshSummary(card: CardView) {
    const key = `summary:${card.sessionID}`
    setBusy(key)
    try {
      await rpc().refreshSummary({ sessionID: card.sessionID })
      await refresh(true)
      ctx.toast.show({ title: ctx.t("toast.summary"), description: card.title, variant: "success" })
    } catch (err) {
      showError(err)
    } finally {
      setBusy(null)
    }
  }

  async function smartSummary(card: CardView) {
    const key = `smart:${card.sessionID}`
    setBusy(key)
    try {
      await rpc().smartSummary({ sessionID: card.sessionID })
      await refresh(true)
      ctx.toast.show({ title: ctx.t("toast.smartSummary"), description: card.title, variant: "success" })
    } catch (err) {
      showError(err)
    } finally {
      setBusy(null)
    }
  }

  async function revealPath(path: string) {
    try {
      const ok = ctx.desktop ? await ctx.desktop.reveal(path) : false
      if (!ok) showError(ctx.t("error.revealFailed"))
    } catch (err) {
      showError(err)
    }
  }

  async function deleteCard(card: CardView) {
    const ok = await ctx.dialogs.confirm({
      title: ctx.t("confirm.delete", { title: card.title }),
      description: ctx.t(
        card.worktreeDirectory ? "confirm.delete.worktree" : "confirm.delete.description",
      ),
      confirm: ctx.t("action.delete"),
      cancel: ctx.t("action.cancel"),
      danger: true,
    })
    if (!ok) return
    const key = `delete:${card.sessionID}`
    setBusy(key)
    try {
      await rpc().remove({ sessionID: card.sessionID })
      await refresh(true)
      ctx.toast.show({ title: ctx.t("toast.deleted"), description: card.title, variant: "success" })
    } catch (err) {
      showError(err)
    } finally {
      setBusy(null)
    }
  }

  function openCreate() {
    const dialog = ctx.dialogs.open((handle) => (
      <CardDialog
        ctx={ctx}
        mode="create"
        cards={cards()}
        defaultDirectory={props.panel.session.directory}
        onClose={() => handle.close()}
        onSaved={(card, created) => {
          handle.close()
          void refresh(true)
          if (created && card.startedAt) void openSession(card)
          ctx.toast.show({
            title: ctx.t(created ? "toast.created" : "toast.saved"),
            variant: "success",
          })
        }}
      />
    ))
  }

  function openEdit(card: CardView) {
    const dialog = ctx.dialogs.open((handle) => (
      <CardDialog
        ctx={ctx}
        mode="edit"
        card={card}
        cards={cards()}
        defaultDirectory={props.panel.session.directory}
        onClose={() => handle.close()}
        onSaved={() => {
          handle.close()
          void refresh(true)
          ctx.toast.show({ title: ctx.t("toast.saved"), variant: "success" })
        }}
      />
    ))
  }

  function parentTitle(card: CardView): string | null {
    if (!card.parentCardID) return null
    const parent = cards().find((item) => item.sessionID === card.parentCardID)
    return parent?.title ?? card.parentCardID.slice(0, 10)
  }

  function outcomeLabel(outcome: string | null): string | null {
    if (!outcome) return null
    const key = outcomeKey(outcome)
    return key ? ctx.t(key) : null
  }

  function renderCard(card: CardView) {
    const index = () => COLUMNS.indexOf(card.column)
    const busyKey = (action: string) => busy() === `${action}:${card.sessionID}`
    return (
      <div
        class={`kb-card${dragged() === card.sessionID ? " kb-card-dragging" : ""}`}
        draggable={true}
        onDragStart={(event) => {
          setDragged(card.sessionID)
          event.dataTransfer?.setData("text/plain", card.sessionID)
          if (event.dataTransfer) event.dataTransfer.effectAllowed = "move"
        }}
        onDragEnd={() => setDragged(null)}
      >
        <button
          type="button"
          class="kb-card-title"
          title={ctx.t("action.open")}
          onClick={() => void openSession(card)}
        >
          <Show when={card.key}>
            <span class="kb-card-key">{card.key}</span>{" "}
          </Show>
          {card.title}
        </button>

        <div class="kb-badges">
          <Show when={card.running}>
            <span class="kb-badge kb-badge-running">{ctx.t("status.running")}</span>
          </Show>
          <Show when={!card.running && outcomeLabel(card.outcome)}>
            <span class="kb-badge">{outcomeLabel(card.outcome)}</span>
          </Show>
          <Show when={parentTitle(card)}>
            <span class="kb-badge">↳ {parentTitle(card)}</span>
          </Show>
          <Show when={card.directory}>
            <span class="kb-badge">{baseName(card.directory)}</span>
          </Show>
          <Show when={card.worktree}>
            <span
              class={`kb-badge kb-badge-worktree${card.worktreeDirectory ? "" : " kb-badge-pending"}`}
              title={card.worktreeDirectory ?? ctx.t("badge.worktree.pending")}
            >
              ⎇ {ctx.t("badge.worktree")}
            </span>
          </Show>
          <Show when={card.summary.trim() && card.summarySource !== "none"}>
            <span class="kb-badge kb-badge-source">{ctx.t(`source.${card.summarySource}`)}</span>
          </Show>
          <Show when={card.checklist.length > 0}>
            <span class="kb-badge kb-badge-progress" title={ctx.t("checklist.progress")}>
              ✓ {card.checklist.filter((item) => item.done).length}/{card.checklist.length}
            </span>
          </Show>
        </div>

        <Show
          when={card.summary.trim()}
          fallback={<div class="kb-summary kb-muted">{ctx.t("card.noSummary")}</div>}
        >
          <div class="kb-summary">{card.summary}</div>
        </Show>

        <Show when={card.checklist.length > 0}>
          <div class="kb-checklist">
            <For each={card.checklist}>
              {(item) => (
                <label class="kb-checklist-item">
                  <input
                    type="checkbox"
                    class="kb-checklist-checkbox"
                    checked={item.done}
                    disabled={busy() === `check:${card.sessionID}:${item.id}`}
                    onChange={(event) =>
                      void toggleChecklistItem(card, item.id, event.currentTarget.checked)
                    }
                  />
                  <span class={`kb-checklist-text${item.done ? " kb-checklist-done" : ""}`}>
                    {item.text}
                  </span>
                </label>
              )}
            </For>
          </div>
        </Show>

        <div class="kb-card-actions">
          <ctx.ui.Button
            size="small"
            variant="ghost"
            icon="arrow-up-right"
            onClick={() => void openSession(card)}
          >
            {ctx.t("action.open")}
          </ctx.ui.Button>
          <Show when={!card.startedAt}>
            <ctx.ui.Tooltip value={ctx.t("action.start")}>
              <ctx.ui.IconButton
                icon="bolt"
                label={ctx.t("action.start")}
                size="small"
                busy={busyKey("start")}
                disabled={!!busy() && !busyKey("start")}
                onClick={() => void startCard(card)}
              />
            </ctx.ui.Tooltip>
          </Show>
          <Show when={card.worktreeDirectory}>
            <ctx.ui.Tooltip value={ctx.t("action.reveal")}>
              <ctx.ui.IconButton
                icon="folder"
                label={ctx.t("action.reveal")}
                size="small"
                onClick={() => void revealPath(card.worktreeDirectory ?? "")}
              />
            </ctx.ui.Tooltip>
          </Show>
          <ctx.ui.Tooltip value={ctx.t("action.summary")}>
            <ctx.ui.IconButton
              icon="refresh"
              label={ctx.t("action.summary")}
              size="small"
              busy={busyKey("summary")}
              onClick={() => void refreshSummary(card)}
            />
          </ctx.ui.Tooltip>
          <ctx.ui.Tooltip value={ctx.t("action.smartSummary")}>
            <ctx.ui.IconButton
              icon="brain"
              label={ctx.t("action.smartSummary")}
              size="small"
              busy={busyKey("smart")}
              onClick={() => void smartSummary(card)}
            />
          </ctx.ui.Tooltip>
          <ctx.ui.Tooltip value={ctx.t("action.prev")}>
            <ctx.ui.IconButton
              icon="chevron-left"
              label={ctx.t("action.prev")}
              size="small"
              disabled={index() <= 0 || busyKey("move")}
              onClick={() => void moveCard(card, COLUMNS[index() - 1])}
            />
          </ctx.ui.Tooltip>
          <ctx.ui.Tooltip value={ctx.t("action.next")}>
            <ctx.ui.IconButton
              icon="chevron-right"
              label={ctx.t("action.next")}
              size="small"
              disabled={index() >= COLUMNS.length - 1 || busyKey("move")}
              onClick={() => void moveCard(card, COLUMNS[index() + 1])}
            />
          </ctx.ui.Tooltip>
          <ctx.ui.Tooltip value={ctx.t("action.edit")}>
            <ctx.ui.IconButton
              icon="edit"
              label={ctx.t("action.edit")}
              size="small"
              onClick={() => openEdit(card)}
            />
          </ctx.ui.Tooltip>
          <ctx.ui.Tooltip value={ctx.t("action.delete")}>
            <ctx.ui.IconButton
              icon="trash"
              label={ctx.t("action.delete")}
              size="small"
              busy={busyKey("delete")}
              onClick={() => void deleteCard(card)}
            />
          </ctx.ui.Tooltip>
        </div>
      </div>
    )
  }

  return (
    <div class="kb-root">
      <div class="kb-header">
        <div class="kb-title">
          <span>{ctx.t("panel.title")}</span>
          <span class="kb-count">{visibleCards().length}</span>
        </div>
        <div class="kb-header-actions">
          <ctx.ui.Tooltip value={ctx.t("action.popout")}>
            <ctx.ui.IconButton
              icon="expand"
              label={ctx.t("action.popout")}
              size="small"
              onClick={() =>
                void openPopoutFromWindow(ctx, {
                  serverID: props.panel.session.server.id,
                  directory: props.panel.session.directory,
                })
              }
            />
          </ctx.ui.Tooltip>
          <ctx.ui.Tooltip value={ctx.t("action.refresh")}>
            <ctx.ui.IconButton
              icon="refresh"
              label={ctx.t("action.refresh")}
              size="small"
              busy={loading()}
              onClick={() => void refresh()}
            />
          </ctx.ui.Tooltip>
          <ctx.ui.Button
            size="small"
            variant="contrast"
            icon="plus"
            onClick={openCreate}
          >
            {ctx.t("action.new")}
          </ctx.ui.Button>
        </div>
      </div>

      <div class="kb-toolbar">
        <input
          type="search"
          class="kb-input kb-search"
          value={query()}
          placeholder={ctx.t("filter.searchPlaceholder")}
          aria-label={ctx.t("filter.search")}
          title={ctx.t("filter.search")}
          onInput={(event) => setQuery(event.currentTarget.value)}
        />
        <div class="kb-toolbar-row">
          <select
            ref={(element) => {
              projectSelect = element
            }}
            class="kb-select kb-toolbar-select"
            aria-label={ctx.t("filter.project")}
            title={ctx.t("filter.project")}
            onChange={(event) => setProject(event.currentTarget.value)}
          >
            <option value="" selected={project() === ""}>
              {ctx.t("filter.allProjects")}
            </option>
            <For each={projectOptions()}>
              {(option) => (
                <option value={option.value} selected={option.value === project()}>
                  {option.label}
                </option>
              )}
            </For>
          </select>

          <label class="kb-toggle" title={ctx.t("filter.runningOnly")}>
            <input
              type="checkbox"
              role="switch"
              class="kb-toggle-input"
              checked={runningOnly()}
              onChange={(event) => setRunningOnly(event.currentTarget.checked)}
            />
            <span class="kb-toggle-track" aria-hidden="true">
              <span class="kb-toggle-thumb" />
            </span>
            <span class="kb-toggle-label">{ctx.t("filter.runningOnly")}</span>
          </label>
        </div>
        <div class="kb-toolbar-row">
          <select
            ref={(element) => {
              sortFieldSelect = element
            }}
            class="kb-select kb-toolbar-select"
            aria-label={ctx.t("filter.sort")}
            title={ctx.t("filter.sort")}
            onChange={(event) => setSortField(event.currentTarget.value as SortField)}
          >
            <option value="updated" selected={sortField() === "updated"}>
              {ctx.t("filter.sortUpdated")}
            </option>
            <option value="created" selected={sortField() === "created"}>
              {ctx.t("filter.sortCreated")}
            </option>
            <option value="title" selected={sortField() === "title"}>
              {ctx.t("filter.sortTitle")}
            </option>
          </select>

          <select
            ref={(element) => {
              sortDirectionSelect = element
            }}
            class="kb-select kb-toolbar-select"
            aria-label={ctx.t("filter.direction")}
            title={ctx.t("filter.direction")}
            onChange={(event) => setSortDirection(event.currentTarget.value as SortDirection)}
          >
            <option value="desc" selected={sortDirection() === "desc"}>
              {ctx.t("filter.directionDesc")}
            </option>
            <option value="asc" selected={sortDirection() === "asc"}>
              {ctx.t("filter.directionAsc")}
            </option>
          </select>

          <label class="kb-toggle" title={ctx.t("filter.remember")}>
            <input
              type="checkbox"
              role="switch"
              class="kb-toggle-input"
              checked={remember()}
              onChange={(event) => changeRemember(event.currentTarget.checked)}
            />
            <span class="kb-toggle-track" aria-hidden="true">
              <span class="kb-toggle-thumb" />
            </span>
            <span class="kb-toggle-label">{ctx.t("filter.remember")}</span>
          </label>

          <ctx.ui.Button
            size="small"
            variant="ghost"
            disabled={!canReset()}
            onClick={resetView}
          >
            {ctx.t("action.reset")}
          </ctx.ui.Button>
        </div>
      </div>

      <Show when={error()}>
        <div class="kb-error">
          {error()}{" "}
          <button type="button" class="kb-card-title" onClick={() => void refresh()}>
            {ctx.t("action.retry")}
          </button>
        </div>
      </Show>

      <Show
        when={!loading() || cards().length > 0}
        fallback={<div class="kb-empty">{ctx.t("board.loading")}</div>}
      >
        <div class="kb-board">
          <For each={COLUMNS}>
            {(column) => (
              <div
                class={`kb-column${dragOver() === column ? " kb-column-over" : ""}`}
                onDragOver={(event) => {
                  event.preventDefault()
                  if (event.dataTransfer) event.dataTransfer.dropEffect = "move"
                  setDragOver(column)
                }}
                onDragLeave={() => {
                  if (dragOver() === column) setDragOver(null)
                }}
                onDrop={(event) => {
                  event.preventDefault()
                  const id = event.dataTransfer?.getData("text/plain") || dragged()
                  setDragOver(null)
                  setDragged(null)
                  if (!id) return
                  const card = cards().find((item) => item.sessionID === id)
                  if (card) void moveCard(card, column)
                }}
              >
                <div class="kb-column-head">
                  <span>{columnLabel(ctx, column)}</span>
                  <span>{cardsByColumn()[column].length}</span>
                </div>
                <For each={cardsByColumn()[column]}>{(card) => renderCard(card)}</For>
                <Show when={cardsByColumn()[column].length === 0}>
                  <div class="kb-empty">{ctx.t(filtersActive() ? "empty.filtered" : "empty.column")}</div>
                </Show>
              </div>
            )}
          </For>
        </div>
      </Show>

      <div class="kb-hint">{ctx.t("hint.drag")}</div>
    </div>
  )
}

function boardTarget(ctx: GuiContext) {
  return ctx.sessions.current() ?? ctx.sessions.list()[0]
}

function notifyNeedSession(ctx: GuiContext) {
  ctx.toast.show({
    title: ctx.t("panel.title"),
    description: ctx.t("toast.needSession"),
    variant: "default",
  })
}

function openBoard(ctx: GuiContext) {
  const session = boardTarget(ctx)
  if (!session) {
    notifyNeedSession(ctx)
    return
  }
  ctx.layout.open(`${ctx.id}:board`, session)
}

function toggleBoard(ctx: GuiContext) {
  const session = boardTarget(ctx)
  if (!session) {
    notifyNeedSession(ctx)
    return
  }
  const key = `${ctx.id}:board`
  if (ctx.layout.state(key, session) === "visible") {
    ctx.layout.hide(key, session)
    return
  }
  ctx.layout.open(key, session)
}

async function openPopoutFromWindow(ctx: GuiContext, host?: { serverID: string; directory: string }) {
  const session = boardTarget(ctx)
  let serverID = host?.serverID ?? session?.server.id ?? ""
  if (!serverID) serverID = notificationServerID(ctx) ?? ""
  const sessionDirectory =
    session && "directory" in session && typeof session.directory === "string" ? session.directory : ""
  const directory = host?.directory ?? sessionDirectory
  try {
    await ctx.main(PopoutIpc).open({ serverID, directory })
  } catch (err) {
    ctx.toast.show({
      title: ctx.t("panel.title"),
      description: `${ctx.t("popout.unavailable")}: ${errorText(err)}`,
      variant: "error",
    })
  }
}

async function openSessionFromPopout(
  ctx: GuiContext,
  payload: { serverID: string; sessionID: string },
): Promise<void> {
  const serverID = payload.serverID || notificationServerID(ctx) || ""
  const server = serverID ? ctx.servers.get(serverID) : undefined
  const client = server?.client ?? ctx.client
  try {
    const info = await client.session.get({ sessionID: payload.sessionID })
    if (info.time?.archived) {
      await client.session.update({ sessionID: payload.sessionID, archived: false })
    }
  } catch (err) {
    ctx.toast.show({ title: ctx.t("panel.title"), description: errorText(err), variant: "error" })
    return
  }
  const targetID = serverID || notificationServerID(ctx) || ""
  if (!targetID) {
    ctx.toast.show({ title: ctx.t("panel.title"), description: ctx.t("popout.unavailable"), variant: "error" })
    return
  }
  ctx.tabs.open({ server: targetID, id: payload.sessionID }, { focus: true })
}

const NOTIFY_MESSAGE_LIMIT = 260

function clipText(text: string, max: number): string {
  const normalized = text.replace(/\s+/g, " ").trim()
  if (normalized.length <= max) return normalized
  return normalized.slice(0, max - 1).trimEnd() + "…"
}

function wait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve()
      return
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    const finish = () => {
      if (timer) clearTimeout(timer)
      signal.removeEventListener("abort", finish)
      resolve()
    }
    timer = setTimeout(finish, ms)
    signal.addEventListener("abort", finish, { once: true })
  })
}

function notificationServerID(ctx: GuiContext): string | undefined {
  const ids = ctx.servers.list()
  const client = ctx.client
  for (const id of ids) {
    const server = ctx.servers.get(id)
    if (server && server.client === client) return id
  }
  for (const id of ids) {
    const server = ctx.servers.get(id)
    if (server?.builtin) return id
  }
  return ids.length === 1 ? ids[0] : undefined
}

function notificationDetail(ctx: GuiContext, event: CardFinishedEvent): string {
  if (event.outcome === "succeeded") return clipText(event.summary, NOTIFY_MESSAGE_LIMIT)
  const error = event.error ? clipText(event.error, NOTIFY_MESSAGE_LIMIT) : ""
  if (error) return error
  if (event.outcome === "interrupted") return ctx.t("notify.interrupted")
  return ctx.t("notify.failedDetail")
}

function notificationMessage(ctx: GuiContext, event: CardFinishedEvent): string {
  const title = clipText(event.title || ctx.t("notify.untitled"), 100)
  const detail = notificationDetail(ctx, event)
  return clipText(detail ? `${title}\n${detail}` : title, NOTIFY_MESSAGE_LIMIT)
}

async function notifyCardFinished(ctx: GuiContext, event: CardFinishedEvent): Promise<void> {
  if (!event || typeof event.sessionID !== "string" || !event.sessionID) return
  const succeeded = event.outcome === "succeeded"
  const server = notificationServerID(ctx)
  await ctx.attention.notify({
    title: ctx.t(succeeded ? "notify.completed" : "notify.failed"),
    message: notificationMessage(ctx, event),
    variant: succeeded ? "default" : "error",
    ...(server ? { session: { server, id: event.sessionID } } : {}),
    ...(event.eventID ? { id: event.eventID } : {}),
  })
}

function setupCardNotifications(ctx: GuiContext): void {
  const controller = new AbortController()
  const stop = () => controller.abort()
  if (ctx.signal.aborted) return
  ctx.signal.addEventListener("abort", stop, { once: true })
  onCleanup(() => {
    ctx.signal.removeEventListener("abort", stop)
    controller.abort()
  })

  const loop = async () => {
    while (!controller.signal.aborted) {
      try {
        const client = ctx.client
        const events = client
          .rpc(KanbanRpc)
          .events.subscribe("cardFinished", { signal: controller.signal })
        for await (const payload of events) {
          if (controller.signal.aborted) break
          try {
            await notifyCardFinished(ctx, payload.data as unknown as CardFinishedEvent)
          } catch (error) {
            console.error("[kanban] notification failed", error)
          }
        }
      } catch (error) {
        if (controller.signal.aborted) return
        console.error("[kanban] notification subscription failed", error)
      }
      if (controller.signal.aborted) return
      await wait(1500, controller.signal)
    }
  }
  void loop()
}

export default Plugin.define({
  i18n: { en: messages.en, ru: messages.ru },
  stores: {
    boardView: Store.global(BoardViewSchema, DEFAULT_BOARD_VIEW),
  },
  setup(ctx) {
    ctx.add(Style, css)
    setupCardNotifications(ctx)
    const popout = ctx.main(PopoutIpc)
    popout.on("openSession", (payload) => {
      void openSessionFromPopout(ctx, payload)
    })

    const boardTab: PanelTab = {
      id: "board",
      get title() {
        return ctx.t("panel.title")
      },
      closable: "compact",
    }

    ctx.add(Command, (): Command => ({
      id: "open",
      title: ctx.t("command.open"),
      keywords: "kanban board todo tasks cards sessions",
      group: ctx.t("panel.title"),
      run: () => openBoard(ctx),
    }))

    ctx.add(Command, (): Command => ({
      id: "popout",
      title: ctx.t("command.popout"),
      keywords: "kanban popout separate window monitor отдельное окно второй монитор",
      group: ctx.t("panel.title"),
      enabled: ctx.app.platform === "desktop",
      run: async () => {
        await openPopoutFromWindow(ctx)
      },
    }))

    ctx.add(MenuItem, (): SessionPanelMenuItem => ({
      menu: "session.panel",
      id: "board",
      title: ctx.t("panel.title"),
      icon: "task",
      order: 5,
      opened: (() => {
        const session = ctx.sessions.current()
        return !!session && ctx.layout.state(`${ctx.id}:board`, session) !== "closed"
      })(),
      run: () => openBoard(ctx),
    }))

    ctx.add(TitlebarItem, (): TitlebarItem | undefined => {
      const session = boardTarget(ctx)
      const visible = !!session && ctx.layout.state(`${ctx.id}:board`, session) === "visible"
      return {
        id: "board",
        label: ctx.t("panel.title"),
        title: ctx.t("command.open"),
        icon: "task",
        pressed: visible,
        run: () => toggleBoard(ctx),
      }
    })

    ctx.add(SettingsPage, {
      id: "kanban",
      get title() {
        return ctx.t("settings.title")
      },
      icon: "task",
      entries: [
        {
          id: "kanban-smart-summary-model",
          title: ctx.t("settings.model.title"),
          description: ctx.t("settings.model.description"),
          keywords: "kanban smart summary model ai саммари модель",
        },
      ],
      render: () => <KanbanSettingsPage ctx={ctx} />,
    })

    ctx.add(Slot, {
      at: "session.header",
      order: 10,
      render: (input) => (
        <Show
          when={!input.compact}
          fallback={
            <ctx.ui.Tooltip value={ctx.t("command.open")}>
              <ctx.ui.IconButton
                icon="task"
                label={ctx.t("command.open")}
                size="small"
                onClick={() => toggleBoard(ctx)}
              />
            </ctx.ui.Tooltip>
          }
        >
          <ctx.ui.Tooltip value={ctx.t("command.open")}>
            <ctx.ui.Button
              size="small"
              variant="ghost"
              icon="task"
              onClick={() => toggleBoard(ctx)}
            >
              {ctx.t("panel.title")}
            </ctx.ui.Button>
          </ctx.ui.Tooltip>
        </Show>
      ),
    })

    ctx.add(Panel, {
      id: "board",
      region: "side",
      width: 620,
      list: (input) => (input.open.includes("board") ? [boardTab] : []),
      render: (props) => <BoardPanel panel={props} store={ctx.stores.boardView} />,
    })
  },
  main(ctx) {
    const CHANNELS = {
      rpc: "kanban:popout:rpc",
      context: "kanban:popout:context",
      openSession: "kanban:popout:open-session",
      viewGet: "kanban:popout:view-get",
      viewSet: "kanban:popout:view-set",
      reveal: "kanban:popout:reveal",
      close: "kanban:popout:close",
    } as const
    const RPC_METHODS = new Set([
      "list",
      "create",
      "update",
      "start",
      "refreshSummary",
      "smartSummary",
      "getSettings",
      "saveSettings",
      "remove",
    ])
    const viewStore = ctx.storage.store("popoutBoardView", { schema: Schema.String, initial: "" })
    const boundsStore = ctx.storage.store("popoutBounds", { schema: Schema.String, initial: "" })

    let popoutWindow: BrowserWindow | undefined
    let targetWindowId: number | undefined
    let hostInfo = { serverID: "", directory: "" }
    let saveTimer: ReturnType<typeof setTimeout> | undefined
    let emitOpenSession:
      | ((data: { serverID: string; sessionID: string }, windowId?: number) => void)
      | undefined
    const ipcCleanups: Array<() => void> = []
    let cleaned = false

    const isPopoutSender = (event: { sender?: unknown }) =>
      !!popoutWindow && !popoutWindow.isDestroyed() && event.sender === popoutWindow.webContents

    function resolveMainWindow(): BrowserWindow | undefined {
      if (targetWindowId !== undefined) {
        const window = ctx.windows.get(targetWindowId)
        if (window && !window.isDestroyed()) return window
      }
      return ctx.windows.focused() ?? ctx.windows.list()[0]
    }

    function dispatchRpc(method: string, input: unknown): Promise<unknown> {
      const rpc = ctx.client.rpc(KanbanRpc)
      switch (method) {
        case "list":
          return rpc.list(input ?? {}) as Promise<unknown>
        case "create":
          return rpc.create(input ?? {}) as Promise<unknown>
        case "update":
          return rpc.update(input ?? {}) as Promise<unknown>
        case "start":
          return rpc.start(input ?? {}) as Promise<unknown>
        case "refreshSummary":
          return rpc.refreshSummary(input ?? {}) as Promise<unknown>
        case "smartSummary":
          return rpc.smartSummary(input ?? {}) as Promise<unknown>
        case "getSettings":
          return rpc.getSettings(input ?? {}) as Promise<unknown>
        case "saveSettings":
          return rpc.saveSettings(input ?? {}) as Promise<unknown>
        case "remove":
          return rpc.remove(input ?? {}) as Promise<unknown>
        default:
          return Promise.reject(new Error(`Unknown kanban RPC method: ${method}`))
      }
    }

    function parseBounds(): Rectangle | null {
      try {
        const raw = JSON.parse(boundsStore.value) as Partial<Rectangle>
        if (!raw || typeof raw !== "object") return null
        const { x, y, width, height } = raw
        if (
          typeof x !== "number" ||
          typeof y !== "number" ||
          typeof width !== "number" ||
          typeof height !== "number" ||
          ![x, y, width, height].every(Number.isFinite) ||
          width < 600 ||
          height < 360
        ) {
          return null
        }
        const rect: Rectangle = { x, y, width, height }
        const visible = screen.getAllDisplays().some((display) => {
          const area = display.workArea
          const intersectX = Math.max(0, Math.min(rect.x + rect.width, area.x + area.width) - Math.max(rect.x, area.x))
          const intersectY = Math.max(0, Math.min(rect.y + rect.height, area.y + area.height) - Math.max(rect.y, area.y))
          return intersectX >= 120 && intersectY >= 80
        })
        return visible ? rect : null
      } catch {
        return null
      }
    }

    function defaultBounds(): Rectangle {
      const mainWindow = resolveMainWindow()
      const mainDisplay = mainWindow ? screen.getDisplayMatching(mainWindow.getBounds()) : screen.getPrimaryDisplay()
      const displays = screen.getAllDisplays()
      const targetDisplay = displays.find((display) => display.id !== mainDisplay.id) ?? mainDisplay
      const area = targetDisplay.workArea
      const width = Math.min(1280, Math.max(640, area.width - 40))
      const height = Math.min(860, Math.max(420, area.height - 60))
      return {
        x: Math.round(area.x + (area.width - width) / 2),
        y: Math.round(area.y + (area.height - height) / 2),
        width,
        height,
      }
    }

    function persistBounds() {
      if (!popoutWindow || popoutWindow.isDestroyed()) return
      try {
        boundsStore.set(JSON.stringify(popoutWindow.getBounds()))
      } catch {}
    }

    function scheduleSaveBounds() {
      if (saveTimer) clearTimeout(saveTimer)
      saveTimer = setTimeout(() => {
        saveTimer = undefined
        persistBounds()
      }, 200)
    }

    function closePopout(): boolean {
      if (popoutWindow && !popoutWindow.isDestroyed()) {
        persistBounds()
        popoutWindow.close()
      }
      return true
    }

    function ensurePopoutFiles(): { html: string; preload: string } {
      const dir = path.join(os.tmpdir(), "opencode-kanban-popout")
      mkdirSync(dir, { recursive: true })
      const html = path.join(dir, "index.html")
      const preload = path.join(dir, "preload.cjs")
      writeFileSync(html, popoutHtmlRaw, "utf8")
      writeFileSync(preload, popoutPreloadRaw, "utf8")
      return { html, preload }
    }

    function openPopout(): boolean {
      if (popoutWindow && !popoutWindow.isDestroyed()) {
        if (popoutWindow.isMinimized()) popoutWindow.restore()
        popoutWindow.show()
        popoutWindow.focus()
        return true
      }
      const files = ensurePopoutFiles()
      const bounds = parseBounds() ?? defaultBounds()
      const window = new BrowserWindow({
        x: bounds.x,
        y: bounds.y,
        width: bounds.width,
        height: bounds.height,
        minWidth: 640,
        minHeight: 420,
        show: false,
        title: "Kanban",
        backgroundColor: "#14161b",
        webPreferences: {
          preload: files.preload,
          contextIsolation: true,
          nodeIntegration: false,
          sandbox: true,
          webSecurity: true,
        },
      })
      popoutWindow = window
      window.once("ready-to-show", () => {
        if (!window.isDestroyed()) window.show()
      })
      window.on("move", scheduleSaveBounds)
      window.on("moved", scheduleSaveBounds)
      window.on("resize", scheduleSaveBounds)
      window.on("resized", scheduleSaveBounds)
      window.on("close", persistBounds)
      window.on("closed", () => {
        if (saveTimer) {
          clearTimeout(saveTimer)
          saveTimer = undefined
        }
        if (popoutWindow === window) popoutWindow = undefined
      })
      void window.loadFile(files.html).catch((err) => {
        ctx.log.write("error", "kanban popout failed to load", { error: String(err) })
      })
      return true
    }

    function addHandle(channel: string, listener: (event: any, ...args: any[]) => unknown) {
      ipcMain.removeHandler(channel)
      ipcMain.handle(channel, listener)
      ipcCleanups.push(() => ipcMain.removeHandler(channel))
    }

    function addListener(channel: string, listener: (event: any, ...args: any[]) => void) {
      ipcMain.removeListener(channel, listener)
      ipcMain.on(channel, listener)
      ipcCleanups.push(() => ipcMain.removeListener(channel, listener))
    }

    ctx.onCleanup(() => {
      if (cleaned) return
      cleaned = true
      if (saveTimer) clearTimeout(saveTimer)
      for (const cleanup of ipcCleanups.splice(0)) cleanup()
      if (popoutWindow && !popoutWindow.isDestroyed()) {
        persistBounds()
        popoutWindow.destroy()
      }
      popoutWindow = undefined
      emitOpenSession = undefined
      if (provider) provider.dispose()
    })

    const provider = ctx.provide(PopoutIpc, {
      open(input, caller) {
        hostInfo = {
          serverID: typeof input.serverID === "string" ? input.serverID : "",
          directory: typeof input.directory === "string" ? input.directory : "",
        }
        targetWindowId = caller.window
        return openPopout()
      },
    })
    emitOpenSession = (data, windowId) => {
      provider.emit("openSession", data, windowId)
    }

    addHandle(CHANNELS.rpc, async (event, method, input) => {
      if (!isPopoutSender(event)) throw new Error("Unknown sender")
      if (typeof method !== "string" || !RPC_METHODS.has(method)) {
        throw new Error(`Unknown kanban RPC method: ${String(method)}`)
      }
      return dispatchRpc(method, input)
    })

    addHandle(CHANNELS.context, (event) => {
      if (!isPopoutSender(event)) throw new Error("Unknown sender")
      return { ...hostInfo }
    })

    addHandle(CHANNELS.viewGet, (event) => {
      if (!isPopoutSender(event)) throw new Error("Unknown sender")
      return viewStore.value
    })

    addHandle(CHANNELS.viewSet, (event, value) => {
      if (!isPopoutSender(event)) throw new Error("Unknown sender")
      if (typeof value !== "string" || value.length > 50000) throw new Error("Invalid view state")
      viewStore.set(value)
      return true
    })

    addHandle(CHANNELS.reveal, (event, targetPath) => {
      if (!isPopoutSender(event)) throw new Error("Unknown sender")
      if (typeof targetPath !== "string" || !targetPath) return false
      try {
        shell.showItemInFolder(targetPath)
        return true
      } catch {
        return false
      }
    })

    addListener(CHANNELS.openSession, (event, sessionID) => {
      if (!isPopoutSender(event)) return
      if (typeof sessionID !== "string" || !sessionID) return
      const target = resolveMainWindow()
      if (!target) return
      if (target.isMinimized()) target.restore()
      target.show()
      target.focus()
      emitOpenSession?.({ serverID: hostInfo.serverID, sessionID }, target.id)
    })

    addListener(CHANNELS.close, (event) => {
      if (!isPopoutSender(event)) return
      closePopout()
    })

    const onDisplayRemoved = () => {
      if (!popoutWindow || popoutWindow.isDestroyed()) return
      const bounds = popoutWindow.getBounds()
      const stillVisible = screen.getAllDisplays().some((display) => {
        const area = display.workArea
        const ix = Math.max(0, Math.min(bounds.x + bounds.width, area.x + area.width) - Math.max(bounds.x, area.x))
        const iy = Math.max(0, Math.min(bounds.y + bounds.height, area.y + area.height) - Math.max(bounds.y, area.y))
        return ix >= 120 && iy >= 80
      })
      if (!stillVisible) {
        const fallback = defaultBounds()
        popoutWindow.setBounds(fallback)
        persistBounds()
      }
    }
    screen.on("display-removed", onDisplayRemoved)
    ctx.onCleanup(() => {
      screen.removeListener("display-removed", onDisplayRemoved)
    })
    ctx.log.write("info", "kanban popout ready", { version: ctx.app.version })
  },
})
