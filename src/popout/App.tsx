import { For, Index, Show, createEffect, createMemo, createSignal, onCleanup, onMount } from "solid-js"
import { translate } from "../i18n"
import {
  COLUMNS,
  COLUMN_TITLES,
  createChecklistID,
  type CardView,
  type ChecklistItem,
  type Column,
} from "../types"

const locale = typeof navigator !== "undefined" ? navigator.language : "en"
const t = (key: string, params?: Record<string, string | number | boolean>) => translate(locale, key, params)

const bridge = window.kanbanPopout

type SortField = "updated" | "created" | "title"
type SortDirection = "asc" | "desc"

interface ViewState {
  remember: boolean
  query: string
  project: string
  runningOnly: boolean
  sortField: SortField
  sortDirection: SortDirection
}

const DEFAULT_VIEW: ViewState = {
  remember: false,
  query: "",
  project: "",
  runningOnly: false,
  sortField: "updated",
  sortDirection: "desc",
}

function isSortField(value: unknown): value is SortField {
  return value === "updated" || value === "created" || value === "title"
}

function isSortDirection(value: unknown): value is SortDirection {
  return value === "asc" || value === "desc"
}

function parseView(raw: string): ViewState | null {
  if (!raw) return null
  try {
    const value = JSON.parse(raw) as Record<string, unknown>
    if (!value || typeof value !== "object") return null
    const remember = typeof value.remember === "boolean" ? value.remember : false
    const query = typeof value.query === "string" ? value.query : ""
    const project = typeof value.project === "string" ? value.project : ""
    const runningOnly = typeof value.runningOnly === "boolean" ? value.runningOnly : false
    const sortField = isSortField(value.sortField) ? value.sortField : DEFAULT_VIEW.sortField
    const sortDirection = isSortDirection(value.sortDirection) ? value.sortDirection : DEFAULT_VIEW.sortDirection
    return { remember, query, project, runningOnly, sortField, sortDirection }
  } catch {
    return null
  }
}

function isDefaultView(view: ViewState): boolean {
  return (
    view.query === DEFAULT_VIEW.query &&
    view.project === DEFAULT_VIEW.project &&
    view.runningOnly === DEFAULT_VIEW.runningOnly &&
    view.sortField === DEFAULT_VIEW.sortField &&
    view.sortDirection === DEFAULT_VIEW.sortDirection
  )
}

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message
  if (typeof error === "string") return error
  try {
    return JSON.stringify(error)
  } catch {
    return String(error)
  }
}

function columnLabel(column: Column): string {
  return t(`column.${column}`) || COLUMN_TITLES[column]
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

async function rpc<T = unknown>(method: string, input?: unknown): Promise<T> {
  return bridge.rpc(method, input ?? {}) as Promise<T>
}

function Toggle(props: { label: string; checked: boolean; onChange: (checked: boolean) => void }) {
  return (
    <label class="kb-toggle" title={props.label}>
      <input
        type="checkbox"
        role="switch"
        class="kb-toggle-input"
        checked={props.checked}
        onChange={(event) => props.onChange(event.currentTarget.checked)}
      />
      <span class="kb-toggle-track" aria-hidden="true">
        <span class="kb-toggle-thumb" />
      </span>
      <span class="kb-toggle-label">{props.label}</span>
    </label>
  )
}

interface CardModalProps {
  mode: "create" | "edit"
  card?: CardView
  cards: CardView[]
  defaultDirectory: string
  onClose: () => void
  onSaved: (card: CardView, created: boolean) => void
}

function CardModal(props: CardModalProps) {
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

  let columnSelect: HTMLSelectElement | undefined
  let parentSelect: HTMLSelectElement | undefined

  createEffect(() => {
    if (columnSelect) columnSelect.value = column()
  })
  createEffect(() => {
    if (parentSelect) parentSelect.value = parentID()
  })

  const parentOptions = () => props.cards.filter((item) => item.sessionID !== props.card?.sessionID)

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
      setError(t("error.titleRequired"))
      return
    }
    setBusy(true)
    setError(null)
    try {
      if (props.mode === "create") {
        const result = await rpc<{ card: CardView }>("create", {
          title: title(),
          prompt: prompt(),
          column: column(),
          directory: directory().trim() || null,
          parentCardID: parentID() || null,
          checklist: checklist(),
          worktree: worktree(),
          start: start(),
        })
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
        const result = await rpc<{ card: CardView }>("update", patch)
        props.onSaved(result.card, false)
      }
    } catch (err) {
      setError(errorText(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div class="kb-modal-overlay">
      <div class="kb-modal" onClick={(event) => event.stopPropagation()}>
        <div class="kb-modal-head">
          <span>
            {props.mode === "edit" && props.card?.key
              ? `${props.card.key} — ${t("dialog.edit")}`
              : t(props.mode === "create" ? "dialog.create" : "dialog.edit")}
          </span>
          <button
            type="button"
            class="kb-iconbtn"
            aria-label={t("action.cancel")}
            title={t("action.cancel")}
            disabled={busy()}
            onClick={props.onClose}
          >
            ✕
          </button>
        </div>
        <div class="kb-modal-body">
          <div class="kb-form">
            <label class="kb-field">
              <span class="kb-label">{t("field.title")}</span>
              <input
                class="kb-input"
                value={title()}
                autofocus
                onInput={(event) => setTitle(event.currentTarget.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter" && !event.metaKey && !event.ctrlKey) void save()
                }}
              />
            </label>

            <label class="kb-field">
              <span class="kb-label">{t("field.prompt")}</span>
              <textarea
                class="kb-textarea"
                rows={5}
                value={prompt()}
                placeholder={t("field.prompt.placeholder")}
                onInput={(event) => setPrompt(event.currentTarget.value)}
              />
            </label>

            <div class="kb-field">
              <span class="kb-label">{t("checklist.title")}</span>
              <div class="kb-checklist-editor">
                <Index each={checklist()}>
                  {(item, index) => (
                    <div class="kb-checklist-row">
                      <input
                        type="checkbox"
                        class="kb-checklist-checkbox"
                        checked={item().done}
                        aria-label={t("checklist.title")}
                        onChange={(event) => toggleChecklistAt(index, event.currentTarget.checked)}
                      />
                      <input
                        class="kb-input kb-checklist-input"
                        value={item().text}
                        aria-label={t("checklist.itemPlaceholder")}
                        placeholder={t("checklist.itemPlaceholder")}
                        onInput={(event) => renameChecklistAt(index, event.currentTarget.value)}
                      />
                      <button
                        type="button"
                        class="kb-iconbtn"
                        title={t("checklist.remove")}
                        aria-label={t("checklist.remove")}
                        onClick={() => removeChecklistAt(index)}
                      >
                        ✕
                      </button>
                    </div>
                  )}
                </Index>
                <Show when={checklist().length === 0}>
                  <div class="kb-hint">{t("checklist.empty")}</div>
                </Show>
                <div class="kb-checklist-add">
                  <input
                    class="kb-input"
                    value={newItem()}
                    placeholder={t("checklist.placeholder")}
                    aria-label={t("checklist.placeholder")}
                    onInput={(event) => setNewItem(event.currentTarget.value)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter") {
                        event.preventDefault()
                        addChecklistItem()
                      }
                    }}
                  />
                  <button
                    type="button"
                    class="kb-btn"
                    disabled={!newItem().trim()}
                    onClick={addChecklistItem}
                  >
                    + {t("action.add")}
                  </button>
                </div>
              </div>
            </div>

            <div class="kb-row">
              <label class="kb-field">
                <span class="kb-label">{t("field.column")}</span>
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
                        {columnLabel(item)}
                      </option>
                    )}
                  </For>
                </select>
              </label>

              <label class="kb-field">
                <span class="kb-label">{t("field.parent")}</span>
                <select
                  ref={(element) => {
                    parentSelect = element
                  }}
                  class="kb-select"
                  onChange={(event) => setParentID(event.currentTarget.value)}
                >
                  <option value="" selected={parentID() === ""}>
                    {t("field.none")}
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
                <span class="kb-label">{t("field.directory")}</span>
                <input
                  class="kb-input"
                  value={directory()}
                  onInput={(event) => setDirectory(event.currentTarget.value)}
                />
              </label>
              <Toggle label={t("field.worktree")} checked={worktree()} onChange={setWorktree} />
              <div class="kb-hint">{t("field.worktree.hint")}</div>
              <Toggle label={t("field.startNow")} checked={start()} onChange={setStart} />
            </Show>

            <Show when={props.mode === "edit"}>
              <Show
                when={props.card?.worktreeDirectory}
                fallback={
                  <Show when={!props.card?.startedAt}>
                    <Toggle label={t("field.worktree")} checked={worktree()} onChange={setWorktree} />
                    <div class="kb-hint">{t("field.worktree.hint")}</div>
                  </Show>
                }
              >
                <div class="kb-hint">
                  {t("field.worktree.locked", { path: props.card?.worktreeDirectory ?? "" })}
                </div>
              </Show>
              <label class="kb-field">
                <span class="kb-label">{t("field.summary")}</span>
                <textarea
                  class="kb-textarea"
                  rows={3}
                  value={summary()}
                  placeholder={t("field.summary.placeholder")}
                  onInput={(event) => setSummary(event.currentTarget.value)}
                />
              </label>
            </Show>

            <Show when={error()}>
              <div class="kb-error">{error()}</div>
            </Show>
          </div>
        </div>
        <div class="kb-modal-foot">
          <button type="button" class="kb-btn" disabled={busy()} onClick={props.onClose}>
            {t("action.cancel")}
          </button>
          <button
            type="button"
            class="kb-btn kb-btn-primary"
            disabled={busy()}
            onClick={() => void save()}
          >
            {busy() ? "…" : t(props.mode === "create" ? "action.create" : "action.save")}
          </button>
        </div>
      </div>
    </div>
  )
}

interface ToastState {
  title: string
  description?: string
  variant?: "success" | "error" | "default"
}

export function App() {
  const [cards, setCards] = createSignal<CardView[]>([])
  const [loading, setLoading] = createSignal(true)
  const [error, setError] = createSignal<string | null>(null)
  const [busy, setBusy] = createSignal<string | null>(null)
  const [dragged, setDragged] = createSignal<string | null>(null)
  const [dragOver, setDragOver] = createSignal<Column | null>(null)
  const [editor, setEditor] = createSignal<{ mode: "create" | "edit"; card?: CardView } | null>(null)
  const [confirmCard, setConfirmCard] = createSignal<CardView | null>(null)
  const [toast, setToast] = createSignal<ToastState | null>(null)
  const [host, setHost] = createSignal<KanbanPopoutContext>({ serverID: "", directory: "" })

  const initialView = DEFAULT_VIEW
  const [remember, setRemember] = createSignal(initialView.remember)
  const [query, setQuery] = createSignal(initialView.query)
  const [project, setProject] = createSignal(initialView.project)
  const [runningOnly, setRunningOnly] = createSignal(initialView.runningOnly)
  const [sortField, setSortField] = createSignal<SortField>(initialView.sortField)
  const [sortDirection, setSortDirection] = createSignal<SortDirection>(initialView.sortDirection)
  const [ready, setReady] = createSignal(false)

  let disposed = false
  let timer: ReturnType<typeof setInterval> | undefined
  let toastTimer: ReturnType<typeof setTimeout> | undefined

  function showToast(state: ToastState) {
    setToast(state)
    if (toastTimer) clearTimeout(toastTimer)
    toastTimer = setTimeout(() => setToast(null), 3500)
  }

  function showError(err: unknown) {
    showToast({ title: t("panel.title"), description: errorText(err), variant: "error" })
  }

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
    const state: ViewState = {
      remember: remember(),
      query: query(),
      project: project(),
      runningOnly: runningOnly(),
      sortField: sortField(),
      sortDirection: sortDirection(),
    }
    if (!ready()) return
    if (state.remember) {
      void bridge.viewSet(JSON.stringify(state)).catch(() => {})
    }
  })

  const filtersActive = () => query().trim() !== "" || project() !== "" || runningOnly()

  const canReset = () =>
    query() !== "" ||
    project() !== "" ||
    runningOnly() ||
    sortField() !== DEFAULT_VIEW.sortField ||
    sortDirection() !== DEFAULT_VIEW.sortDirection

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

  function resetView() {
    setQuery("")
    setProject("")
    setRunningOnly(false)
    setSortField(DEFAULT_VIEW.sortField)
    setSortDirection(DEFAULT_VIEW.sortDirection)
  }

  function changeRemember(next: boolean) {
    setRemember(next)
    if (!next) {
      resetView()
      void bridge.viewSet("").catch(() => {})
    }
  }

  async function refresh(silent = false) {
    if (!silent) setLoading(true)
    try {
      const result = await rpc<{ cards: CardView[] }>("list", {})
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
    void (async () => {
      try {
        const saved = parseView(await bridge.viewGet())
        if (saved) {
          setRemember(saved.remember)
          if (saved.remember) {
            setQuery(saved.query)
            setProject(saved.project)
            setRunningOnly(saved.runningOnly)
            setSortField(saved.sortField)
            setSortDirection(saved.sortDirection)
          } else if (!isDefaultView(saved)) {
            await bridge.viewSet("").catch(() => {})
          }
        }
      } catch {}
      try {
        const context = await bridge.getContext()
        if (!disposed && context && typeof context === "object") {
          setHost({
            serverID: typeof context.serverID === "string" ? context.serverID : "",
            directory: typeof context.directory === "string" ? context.directory : "",
          })
        }
      } catch {}
      if (!disposed) setReady(true)
    })()
    void refresh()
    timer = setInterval(() => void refresh(true), 2500)
  })

  onCleanup(() => {
    disposed = true
    if (timer) clearInterval(timer)
    if (toastTimer) clearTimeout(toastTimer)
  })

  async function moveCard(card: CardView, column: Column) {
    if (card.column === column) return
    const key = `move:${card.sessionID}`
    setBusy(key)
    try {
      await rpc("update", { sessionID: card.sessionID, column })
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
      await rpc("update", { sessionID: card.sessionID, checklist })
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
      const result = await rpc<{ card: CardView }>("start", { sessionID: card.sessionID })
      await refresh(true)
      showToast({ title: t("toast.started"), description: card.title, variant: "success" })
      bridge.openSession((result.card ?? card).sessionID)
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
      await rpc("refreshSummary", { sessionID: card.sessionID })
      await refresh(true)
      showToast({ title: t("toast.summary"), description: card.title, variant: "success" })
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
      await rpc("smartSummary", { sessionID: card.sessionID })
      await refresh(true)
      showToast({ title: t("toast.smartSummary"), description: card.title, variant: "success" })
    } catch (err) {
      showError(err)
    } finally {
      setBusy(null)
    }
  }

  async function deleteCard(card: CardView) {
    setConfirmCard(null)
    const key = `delete:${card.sessionID}`
    setBusy(key)
    try {
      await rpc("remove", { sessionID: card.sessionID })
      await refresh(true)
      showToast({ title: t("toast.deleted"), description: card.title, variant: "success" })
    } catch (err) {
      showError(err)
    } finally {
      setBusy(null)
    }
  }

  function openSession(card: CardView) {
    bridge.openSession(card.sessionID)
  }

  async function revealPath(path: string) {
    try {
      const ok = await bridge.reveal(path)
      if (!ok) showError(t("error.revealFailed"))
    } catch (err) {
      showError(err)
    }
  }

  function openCreate() {
    setEditor({ mode: "create" })
  }

  function openEdit(card: CardView) {
    setEditor({ mode: "edit", card })
  }

  function parentTitle(card: CardView): string | null {
    if (!card.parentCardID) return null
    const parent = cards().find((item) => item.sessionID === card.parentCardID)
    return parent?.title ?? card.parentCardID.slice(0, 10)
  }

  function outcomeLabel(outcome: string | null): string | null {
    if (!outcome) return null
    const key = outcomeKey(outcome)
    return key ? t(key) : null
  }

  function defaultDirectory(): string {
    return host().directory || cards().find((card) => card.directory)?.directory || ""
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
          title={t("action.open")}
          onClick={() => openSession(card)}
        >
          <Show when={card.key}>
            <span class="kb-card-key">{card.key}</span>{" "}
          </Show>
          {card.title}
        </button>

        <div class="kb-badges">
          <Show when={card.running}>
            <span class="kb-badge kb-badge-running">{t("status.running")}</span>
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
              title={card.worktreeDirectory ?? t("badge.worktree.pending")}
            >
              ⎇ {t("badge.worktree")}
            </span>
          </Show>
          <Show when={card.summary.trim() && card.summarySource !== "none"}>
            <span class="kb-badge kb-badge-source">{t(`source.${card.summarySource}`)}</span>
          </Show>
          <Show when={card.checklist.length > 0}>
            <span class="kb-badge kb-badge-progress" title={t("checklist.progress")}>
              ✓ {card.checklist.filter((item) => item.done).length}/{card.checklist.length}
            </span>
          </Show>
        </div>

        <Show
          when={card.summary.trim()}
          fallback={<div class="kb-summary kb-muted">{t("card.noSummary")}</div>}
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
          <button
            type="button"
            class="kb-btn"
            title={t("action.open")}
            onClick={() => openSession(card)}
          >
            {t("action.open")}
          </button>
          <Show when={!card.startedAt}>
            <button
              type="button"
              class="kb-iconbtn"
              title={t("action.start")}
              aria-label={t("action.start")}
              disabled={!!busy() && !busyKey("start")}
              onClick={() => void startCard(card)}
            >
              {busyKey("start") ? "…" : "▶"}
            </button>
          </Show>
          <Show when={card.worktreeDirectory}>
            <button
              type="button"
              class="kb-iconbtn"
              title={t("action.reveal")}
              aria-label={t("action.reveal")}
              onClick={() => void revealPath(card.worktreeDirectory ?? "")}
            >
              📁
            </button>
          </Show>
          <button
            type="button"
            class="kb-iconbtn"
            title={t("action.summary")}
            aria-label={t("action.summary")}
            onClick={() => void refreshSummary(card)}
          >
            {busyKey("summary") ? "…" : "⟳"}
          </button>
          <button
            type="button"
            class="kb-iconbtn"
            title={t("action.smartSummary")}
            aria-label={t("action.smartSummary")}
            onClick={() => void smartSummary(card)}
          >
            {busyKey("smart") ? "…" : "✦"}
          </button>
          <button
            type="button"
            class="kb-iconbtn"
            title={t("action.prev")}
            aria-label={t("action.prev")}
            disabled={index() <= 0 || busyKey("move")}
            onClick={() => void moveCard(card, COLUMNS[index() - 1])}
          >
            ←
          </button>
          <button
            type="button"
            class="kb-iconbtn"
            title={t("action.next")}
            aria-label={t("action.next")}
            disabled={index() >= COLUMNS.length - 1 || busyKey("move")}
            onClick={() => void moveCard(card, COLUMNS[index() + 1])}
          >
            →
          </button>
          <button
            type="button"
            class="kb-iconbtn"
            title={t("action.edit")}
            aria-label={t("action.edit")}
            onClick={() => openEdit(card)}
          >
            ✎
          </button>
          <button
            type="button"
            class="kb-iconbtn"
            title={t("action.delete")}
            aria-label={t("action.delete")}
            disabled={busyKey("delete")}
            onClick={() => setConfirmCard(card)}
          >
            {busyKey("delete") ? "…" : "✕"}
          </button>
        </div>
      </div>
    )
  }

  return (
    <div class="kb-root">
      <div class="kb-header">
        <div class="kb-title">
          <span>{t("panel.title")}</span>
          <span class="kb-count">{visibleCards().length}</span>
        </div>
        <div class="kb-header-actions">
          <button
            type="button"
            class="kb-btn"
            title={t("action.refresh")}
            disabled={loading()}
            onClick={() => void refresh()}
          >
            {loading() ? "…" : "⟳"} {t("action.refresh")}
          </button>
          <button type="button" class="kb-btn kb-btn-primary" onClick={openCreate}>
            + {t("action.new")}
          </button>
          <button
            type="button"
            class="kb-btn"
            title={t("popout.close")}
            aria-label={t("popout.close")}
            onClick={() => bridge.close()}
          >
            ✕
          </button>
        </div>
      </div>

      <div class="kb-toolbar">
        <input
          type="search"
          class="kb-input kb-search"
          value={query()}
          placeholder={t("filter.searchPlaceholder")}
          aria-label={t("filter.search")}
          title={t("filter.search")}
          onInput={(event) => setQuery(event.currentTarget.value)}
        />
        <div class="kb-toolbar-row">
          <select
            ref={(element) => {
              projectSelect = element
            }}
            class="kb-select kb-toolbar-select"
            aria-label={t("filter.project")}
            title={t("filter.project")}
            onChange={(event) => setProject(event.currentTarget.value)}
          >
            <option value="" selected={project() === ""}>
              {t("filter.allProjects")}
            </option>
            <For each={projectOptions()}>
              {(option) => (
                <option value={option.value} selected={option.value === project()}>
                  {option.label}
                </option>
              )}
            </For>
          </select>

          <Toggle label={t("filter.runningOnly")} checked={runningOnly()} onChange={setRunningOnly} />
        </div>
        <div class="kb-toolbar-row">
          <select
            ref={(element) => {
              sortFieldSelect = element
            }}
            class="kb-select kb-toolbar-select"
            aria-label={t("filter.sort")}
            title={t("filter.sort")}
            onChange={(event) => setSortField(event.currentTarget.value as SortField)}
          >
            <option value="updated" selected={sortField() === "updated"}>
              {t("filter.sortUpdated")}
            </option>
            <option value="created" selected={sortField() === "created"}>
              {t("filter.sortCreated")}
            </option>
            <option value="title" selected={sortField() === "title"}>
              {t("filter.sortTitle")}
            </option>
          </select>

          <select
            ref={(element) => {
              sortDirectionSelect = element
            }}
            class="kb-select kb-toolbar-select"
            aria-label={t("filter.direction")}
            title={t("filter.direction")}
            onChange={(event) => setSortDirection(event.currentTarget.value as SortDirection)}
          >
            <option value="desc" selected={sortDirection() === "desc"}>
              {t("filter.directionDesc")}
            </option>
            <option value="asc" selected={sortDirection() === "asc"}>
              {t("filter.directionAsc")}
            </option>
          </select>

          <Toggle
            label={t("filter.remember")}
            checked={remember()}
            onChange={changeRemember}
          />

          <button
            type="button"
            class="kb-btn"
            disabled={!canReset()}
            onClick={resetView}
          >
            {t("action.reset")}
          </button>
        </div>
      </div>

      <Show when={error()}>
        <div class="kb-error">
          {error()}{" "}
          <button type="button" class="kb-card-title" onClick={() => void refresh()}>
            {t("action.retry")}
          </button>
        </div>
      </Show>

      <Show
        when={!loading() || cards().length > 0}
        fallback={<div class="kb-empty">{t("board.loading")}</div>}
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
                  <span>{columnLabel(column)}</span>
                  <span>{cardsByColumn()[column].length}</span>
                </div>
                <For each={cardsByColumn()[column]}>{(card) => renderCard(card)}</For>
                <Show when={cardsByColumn()[column].length === 0}>
                  <div class="kb-empty">{t(filtersActive() ? "empty.filtered" : "empty.column")}</div>
                </Show>
              </div>
            )}
          </For>
        </div>
      </Show>

      <div class="kb-hint">{t("hint.drag")}</div>

      <Show when={editor()} keyed>
        {(current) => (
          <CardModal
            mode={current.mode}
            card={current.card}
            cards={cards()}
            defaultDirectory={defaultDirectory()}
            onClose={() => setEditor(null)}
            onSaved={(card, created) => {
              setEditor(null)
              void refresh(true)
              if (created && card.startedAt) bridge.openSession(card.sessionID)
              showToast({
                title: t(created ? "toast.created" : "toast.saved"),
                variant: "success",
              })
            }}
          />
        )}
      </Show>

      <Show when={confirmCard()} keyed>
        {(card) => (
          <div class="kb-modal-overlay" onClick={() => setConfirmCard(null)}>
            <div class="kb-modal kb-modal-small" onClick={(event) => event.stopPropagation()}>
              <div class="kb-modal-head">
                <span>{t("confirm.delete", { title: card.title })}</span>
                <button
                  type="button"
                  class="kb-iconbtn"
                  aria-label={t("action.cancel")}
                  title={t("action.cancel")}
                  onClick={() => setConfirmCard(null)}
                >
                  ✕
                </button>
              </div>
              <div class="kb-modal-body">
                <p class="kb-modal-text">
                  {t(card.worktreeDirectory ? "confirm.delete.worktree" : "confirm.delete.description")}
                </p>
              </div>
              <div class="kb-modal-foot">
                <button type="button" class="kb-btn" onClick={() => setConfirmCard(null)}>
                  {t("action.cancel")}
                </button>
                <button
                  type="button"
                  class="kb-btn kb-btn-danger"
                  disabled={busy() === `delete:${card.sessionID}`}
                  onClick={() => void deleteCard(card)}
                >
                  {t("action.delete")}
                </button>
              </div>
            </div>
          </div>
        )}
      </Show>

      <Show when={toast()}>
        {(current) => (
          <div class="kb-toast-container">
            <div
              class={`kb-toast${
                current().variant === "success"
                  ? " kb-toast-success"
                  : current().variant === "error"
                    ? " kb-toast-error"
                    : ""
              }`}
            >
              <div class="kb-toast-title">{current().title}</div>
              <Show when={current().description}>
                <div class="kb-toast-desc">{current().description}</div>
              </Show>
            </div>
          </div>
        )}
      </Show>
    </div>
  )
}
