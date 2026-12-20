'use client'

import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useState, useRef, useSyncExternalStore } from 'react'
import Link from 'next/link'
import { useI18n } from '@/app/LocaleProvider'
import { LanguageSwitch } from '@/app/LanguageSwitch'
import { ServiceShareLink } from '@/app/ServiceShareLink'
import { LinkifiedText } from '@/app/LinkifiedText'
import { eventClient } from '@/lib/supabase'
import { newEditToken, readEditToken, storeEditToken, consumeEditKey } from '@/lib/edit-keys'
import { useLanguageDraft } from '@/app/useLanguageDraft'
import { OPEN_ENDED_HOURS, calendarBusyPeriods, firstMatchingValue, overlapsCalendar, type BusyPeriod, type TimeWindow, type WindowRule } from '@/lib/calendar'
import { siteShortName } from '@/lib/site'
import { recordHistory } from '@/lib/history'
import { answerValuesFor } from '@/lib/answer-choices'
import { describeCalendarFileError, describeCalendarFileRead, readCalendarFileTexts } from '@/lib/calendar-files'
import type { Event, Candidate, Answer, AnswerValue } from '@/lib/database.types'

// ---- 型定義 ----
type ResponseWithAnswers = {
  id: string
  event_id: string
  name: string
  note: string | null
  created_at: string
  edit_protected: boolean
  answers: Answer[]
}

type Props = {
  shareId: string
  event: Event
  candidates: Candidate[]
  responses: ResponseWithAnswers[]
}

const ANSWER_OPTIONS = [
  {
    value: '◎' as AnswerValue,
    idle: 'border-stone-300 text-stone-500 hover:border-teal-400 hover:text-teal-500',
    active: 'answer-mark-strong border-teal-600 bg-teal-100 text-teal-700 font-bold',
  },
  {
    value: '○' as AnswerValue,
    idle: 'border-stone-300 text-stone-500 hover:border-emerald-300 hover:text-emerald-400',
    active: 'border-emerald-500 bg-emerald-50 text-emerald-700 font-bold',
  },
  {
    value: '△' as AnswerValue,
    idle: 'border-stone-300 text-stone-500 hover:border-amber-300 hover:text-amber-500',
    active: 'border-amber-400 bg-amber-50 text-amber-700 font-bold',
  },
  {
    value: '✕' as AnswerValue,
    idle: 'border-stone-300 text-stone-500 hover:border-stone-400 hover:text-stone-600',
    active: 'border-stone-400 bg-stone-100 text-stone-700 font-bold',
  },
  {
    value: '-' as AnswerValue,
    idle: 'border-stone-300 text-stone-500 hover:border-blue-300 hover:text-blue-400',
    active: 'border-blue-300 bg-blue-50 text-blue-600 font-bold',
  },
]

type ClockRange = {
  start: number
  end: number | null
}

type LastSetAllAnswers = {
  value: AnswerValue
  candidateIds: string[]
}

// カレンダーと比べる時間帯の入力。終日でも時刻指定でもなければ「未設定」
type TimeWindowInput = {
  allDay: boolean
  start: string
  end: string
}

function toTimeWindow(input: TimeWindowInput): TimeWindow | null {
  if (input.allDay) return 'allDay'
  if (!input.start || !input.end || input.start === input.end) return null
  return { start: input.start, end: input.end }
}

// .ics 取り込みを「空いている時間で記号を決める」ときの、記号1つ分の入力。
// 時間は2つまで入れられ、どちらかが空いていればその記号にする
type IcsRuleInput = { allDay: boolean; ranges: { start: string; end: string }[] }
const MAX_ICS_RULE_RANGES = 2
const emptyIcsRange = { start: '', end: '' }
const emptyIcsRule: IcsRuleInput = { allDay: false, ranges: [emptyIcsRange] }

// .ics 取り込みで、予定のある日・ない日などに入れる記号を選ぶ。選んでいる記号をもう一度押すと「入れない」
function CalendarValuePicker({ label, options, value, onChange, setLabel, clearLabel }: {
  label: string
  options: (typeof ANSWER_OPTIONS)[number][]
  value: AnswerValue | null
  onChange: (value: AnswerValue | null) => void
  setLabel: (value: AnswerValue) => string
  clearLabel: string
}) {
  return (
    <div className="flex items-center gap-1.5">
      <span className="shrink-0">{label}</span>
      <div className="flex gap-0.5">
        {options.map((opt) => (
          <button
            key={opt.value}
            type="button"
            onClick={() => onChange(value === opt.value ? null : opt.value)}
            aria-label={value === opt.value ? clearLabel : setLabel(opt.value)}
            className={`h-6 w-6 rounded-full border text-[11px] transition-all ${
              value === opt.value ? opt.active : opt.idle
            }`}
          >
            {opt.value}
          </button>
        ))}
      </div>
    </div>
  )
}

type AnswerHistorySnapshot = {
  answers: Record<string, AnswerValue>
  detailNotes: Record<string, string>
  lastSetAllAnswers: LastSetAllAnswers | null
}

type AnswerPaintSession = {
  pointerId: number
  pointerType: string
  startCandidateId: string
  value: AnswerValue
  startX: number
  startY: number
  isReady: boolean
  didPaint: boolean
  activationTimer: number | null
  paintedValuesByCandidate: Map<string, AnswerValue>
  originalSnapshot: AnswerHistorySnapshot
  workingSnapshot: AnswerHistorySnapshot
}

const MAX_ANSWER_HISTORY = 50
const ANSWER_PAINT_LONG_PRESS_MS = 220
const ANSWER_PAINT_MOVE_THRESHOLD = 8
// ペイント中に指が画面の上下端からこの距離内に入ったら自動スクロールする
const ANSWER_PAINT_EDGE_SCROLL_ZONE = 72
const ANSWER_PAINT_EDGE_SCROLL_MIN_SPEED = 3
const ANSWER_PAINT_EDGE_SCROLL_MAX_SPEED = 14

const emptySubscribe = () => () => {}

// 「みんなの回答」の表示設定。端末内に覚えておく
type TablePrefs = { counts: boolean; sticky: boolean; layout: 'h' | 'v'; notes: 'name' | 'bottom' }
const TABLE_PREFS_KEY = 'nittei-table-prefs'
const DEFAULT_TABLE_PREFS: TablePrefs = { counts: true, sticky: true, layout: 'v', notes: 'name' }

function readTablePrefs(): TablePrefs | null {
  try {
    const raw = window.localStorage.getItem(TABLE_PREFS_KEY)
    if (!raw) return null
    const parsed: Record<string, unknown> = JSON.parse(raw)
    return {
      counts: typeof parsed.counts === 'boolean' ? parsed.counts : DEFAULT_TABLE_PREFS.counts,
      sticky: typeof parsed.sticky === 'boolean' ? parsed.sticky : DEFAULT_TABLE_PREFS.sticky,
      layout: parsed.layout === 'h' || parsed.layout === 'v' ? parsed.layout : DEFAULT_TABLE_PREFS.layout,
      notes: parsed.notes === 'name' || parsed.notes === 'bottom' ? parsed.notes : DEFAULT_TABLE_PREFS.notes,
    }
  } catch {
    // localStorage が使えない環境では既定値のまま
    return null
  }
}

function writeTablePrefs(prefs: TablePrefs) {
  try {
    window.localStorage.setItem(TABLE_PREFS_KEY, JSON.stringify(prefs))
  } catch {
    // 保存できなくても表示には影響しない
  }
}

// 「.ics / zip から自動入力」の設定。回答を直しに来たときに入れ直さなくて済むよう、イベントごとに端末内に覚えておく
type IcsSettings = {
  // 記号の決め方。'busy' は日程の時間に予定があるか、'rules' は記号ごとに決めた時間が空いているか（埋まっているか）
  mode: 'busy' | 'rules'
  busyValue: AnswerValue | null
  freeValue: AnswerValue | null
  // 時間で決めるとき、その時間が「空いていたら」か「埋まっていたら」か。時間の入力と「どれも…」の記号は向きごとに持つ
  ruleWhen: 'free' | 'busy'
  ruleInputs: Record<'free' | 'busy', Partial<Record<AnswerValue, IcsRuleInput>>>
  fallbackValues: Record<'free' | 'busy', AnswerValue | null>
}
const DEFAULT_ICS_SETTINGS: IcsSettings = {
  mode: 'busy',
  busyValue: '✕',
  freeValue: '○',
  ruleWhen: 'free',
  ruleInputs: { free: {}, busy: {} },
  fallbackValues: { free: '✕', busy: '○' },
}
const icsSettingsKey = (shareId: string) => `nittei-ics-${shareId}`

// 壊れた値や、このイベントで使えない記号は捨てて既定値に戻す
function readIcsSettings(shareId: string, allowed: readonly AnswerValue[]): IcsSettings | null {
  try {
    const raw = window.localStorage.getItem(icsSettingsKey(shareId))
    if (!raw) return null
    const parsed: Record<string, unknown> = JSON.parse(raw)
    // 「−」はもう選べないので、前に保存した「−」は「入れない」として読む
    const symbol = (value: unknown, fallback: AnswerValue | null) =>
      value === null || value === '-' ? null : allowed.includes(value as AnswerValue) ? value as AnswerValue : fallback
    const clock = (value: unknown) => typeof value === 'string' && /^\d{2}:\d{2}$/.test(value) ? value : ''
    const rules = (value: unknown) => {
      const result: Partial<Record<AnswerValue, IcsRuleInput>> = {}
      if (!value || typeof value !== 'object') return result
      for (const [key, rule] of Object.entries(value as Record<string, unknown>)) {
        if (!allowed.includes(key as AnswerValue) || !rule || typeof rule !== 'object') continue
        const { allDay, ranges } = rule as Record<string, unknown>
        const kept = (Array.isArray(ranges) ? ranges : []).slice(0, MAX_ICS_RULE_RANGES).map((range: unknown) => {
          const { start, end } = (range ?? {}) as Record<string, unknown>
          return { start: clock(start), end: clock(end) }
        })
        result[key as AnswerValue] = { allDay: allDay === true, ranges: kept.length > 0 ? kept : [emptyIcsRange] }
      }
      return result
    }
    const inputs = (parsed.ruleInputs ?? {}) as Record<string, unknown>
    const fallbacks = (parsed.fallbackValues ?? {}) as Record<string, unknown>
    return {
      mode: parsed.mode === 'rules' ? 'rules' : 'busy',
      busyValue: symbol(parsed.busyValue, DEFAULT_ICS_SETTINGS.busyValue),
      freeValue: symbol(parsed.freeValue, DEFAULT_ICS_SETTINGS.freeValue),
      ruleWhen: parsed.ruleWhen === 'busy' ? 'busy' : 'free',
      ruleInputs: { free: rules(inputs.free), busy: rules(inputs.busy) },
      fallbackValues: {
        free: symbol(fallbacks.free, DEFAULT_ICS_SETTINGS.fallbackValues.free),
        busy: symbol(fallbacks.busy, DEFAULT_ICS_SETTINGS.fallbackValues.busy),
      },
    }
  } catch {
    // localStorage が使えない環境では既定値のまま
    return null
  }
}

function writeIcsSettings(shareId: string, settings: IcsSettings) {
  try {
    window.localStorage.setItem(icsSettingsKey(shareId), JSON.stringify(settings))
  } catch {
    // 保存できなくても読み込みには影響しない
  }
}

function readLocalUpdatedAt(shareId: string) {
  try {
    return window.localStorage.getItem(`nittei-updated-${shareId}`)
  } catch {
    // プライベートモードなどで localStorage が使えないときは表示しないだけ
    return null
  }
}

function answerColor(v: AnswerValue | undefined) {
  if (v === '◎') return 'answer-mark-strong text-teal-700 font-bold'
  if (v === '○') return 'text-emerald-700 font-bold'
  if (v === '△') return 'text-amber-700 font-bold'
  if (v === '✕') return 'text-stone-600'
  if (v === '-') return 'text-blue-600'
  return 'text-stone-500'
}

function cloneLastSetAllAnswers(value: LastSetAllAnswers | null): LastSetAllAnswers | null {
  if (!value) return null
  return { value: value.value, candidateIds: [...value.candidateIds] }
}

function cloneAnswerSnapshot(snapshot: AnswerHistorySnapshot): AnswerHistorySnapshot {
  return {
    answers: { ...snapshot.answers },
    detailNotes: { ...snapshot.detailNotes },
    lastSetAllAnswers: cloneLastSetAllAnswers(snapshot.lastSetAllAnswers),
  }
}

function areRecordsEqual<T>(a: Record<string, T>, b: Record<string, T>) {
  const aKeys = Object.keys(a)
  const bKeys = Object.keys(b)
  if (aKeys.length !== bKeys.length) return false

  return aKeys.every((key) => Object.is(a[key], b[key]))
}

function areLastSetAllAnswersEqual(a: LastSetAllAnswers | null, b: LastSetAllAnswers | null) {
  if (!a || !b) return a === b
  if (a.value !== b.value || a.candidateIds.length !== b.candidateIds.length) return false

  return a.candidateIds.every((id, index) => id === b.candidateIds[index])
}

function areAnswerSnapshotsEqual(a: AnswerHistorySnapshot, b: AnswerHistorySnapshot) {
  return (
    areRecordsEqual(a.answers, b.answers) &&
    areRecordsEqual(a.detailNotes, b.detailNotes) &&
    areLastSetAllAnswersEqual(a.lastSetAllAnswers, b.lastSetAllAnswers)
  )
}

function clockToMinutes(value: string): number | null {
  const match = value.match(/^(\d{1,2}):(\d{2})$/)
  if (!match) return null

  const hours = Number(match[1])
  const minutes = Number(match[2])
  if (hours < 0 || hours > 23 || minutes < 0 || minutes > 59) return null

  return hours * 60 + minutes
}

function parseCandidateClockRange(timeLabel: string | null): ClockRange | null {
  if (!timeLabel) return null

  const times = timeLabel.match(/\d{1,2}:\d{2}/g) ?? []
  const start = times[0] ? clockToMinutes(times[0]) : null
  if (start === null) return null

  const end = times[1] ? clockToMinutes(times[1]) : null
  return { start, end }
}

function adjustedRangeEnd(start: number, end: number) {
  return end <= start ? end + 24 * 60 : end
}

function clockRangesOverlap(candidate: ClockRange, rangeStart: number, rangeEnd: number) {
  if (rangeStart === rangeEnd) return false

  const adjustedRange = { start: rangeStart, end: adjustedRangeEnd(rangeStart, rangeEnd) }
  const adjustedCandidate = {
    start: candidate.start,
    // 開始だけの候補は、.ics の自動入力と同じ長さの予定として扱う
    end: candidate.end === null
      ? candidate.start + OPEN_ENDED_HOURS * 60
      : adjustedRangeEnd(candidate.start, candidate.end),
  }

  return [-24 * 60, 0, 24 * 60].some((offset) => {
    const candidateStart = adjustedCandidate.start + offset
    const candidateEnd = adjustedCandidate.end + offset
    // 端点で接しているだけ（共有時間0分）は重なりとみなさない
    return candidateStart < adjustedRange.end && candidateEnd > adjustedRange.start
  })
}

function getFirstCandidateMonthRange(candidates: Candidate[]) {
  const firstDate = candidates.find((c) => c.date)?.date
  if (!firstDate) return null

  const firstMonth = firstDate.slice(0, 7)
  const datesInFirstMonth = candidates
    .map((c) => c.date)
    .filter((date) => date.startsWith(firstMonth))
    .sort((a, b) => a.localeCompare(b))

  if (datesInFirstMonth.length === 0) return null

  return {
    start: datesInFirstMonth[0],
    end: datesInFirstMonth[datesInFirstMonth.length - 1],
  }
}

// ---- メインコンポーネント ----
export function ResponsePage({ shareId, event, candidates, responses }: Props) {
  const { locale, t, path, formatDate, formatDateTime, weekdays: DAYS } = useI18n()
  const [responseRows, setResponseRows] = useState<ResponseWithAnswers[]>(responses)
  const [isLoadingResponses, setIsLoadingResponses] = useState(false)
  const [responsesError, setResponsesError] = useState<string | null>(null)
  const hasLoadedResponsesRef = useRef(false)
  const [name, setName] = useState('')
  const [answers, setAnswers] = useState<Record<string, AnswerValue>>({})
  // 個別メモ：記号を選んでいない日に書く。「-」の回答として answers.note に保存
  const [detailNotes, setDetailNotes] = useState<Record<string, string>>({})
  // 上の「✎ メモ」で、記号を選んでいない日のメモ欄を開く。ふだんは閉じて各行を狭く保つ
  const [showMemos, setShowMemos] = useState(false)
  // 共通メモ：常時表示、回答全体で1つ（responses.note に保存）
  const [sharedNote, setSharedNote] = useState('')
  const [isSubmitting, setIsSubmitting] = useState(false)
  const [submitSuccess, setSubmitSuccess] = useState<'created' | 'updated' | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [tablePrefsOverride, setTablePrefsOverride] = useState<TablePrefs | null>(null)
  // 見出し列（名前・候補日）を横スクロール時に固定するか
  // 「今の時刻」「端末の記録」はビルド時のHTMLとズレるため、マウント後に描画する
  const infoMounted = useSyncExternalStore(emptySubscribe, () => true, () => false)
  // 表示設定は端末に覚えさせる。サーバーでは読めないのでマウント後に反映する
  const tablePrefs =
    tablePrefsOverride ?? (infoMounted ? readTablePrefs() : null) ?? DEFAULT_TABLE_PREFS
  const { counts: showAnswerCounts, sticky: stickyHeadColumn, layout: tableLayout, notes: notePosition } = tablePrefs
  const updateTablePrefs = (patch: Partial<TablePrefs>) => {
    const next = { ...tablePrefs, ...patch }
    setTablePrefsOverride(next)
    writeTablePrefs(next)
  }
  const resultsTableRef = useRef<HTMLTableElement>(null)
  useLayoutEffect(() => {
    const labels = Array.from(resultsTableRef.current?.querySelectorAll<HTMLElement>('.response-name') ?? [])
    labels.forEach(element => { element.style.width = '' })
    // Measure centered lines before resizing any columns, avoiding repeated table layout.
    const widths = labels.map(element => {
      const range = document.createRange()
      range.selectNodeContents(element)
      return Math.ceil(range.getBoundingClientRect().width)
    })
    labels.forEach((element, index) => { element.style.width = `${widths[index]}px` })
  }, [responseRows, tableLayout])
  // 送信直後にその場で反映するための上書き値
  const [localUpdatedOverride, setLocalUpdatedOverride] = useState<string | null>(null)
  const [showPeerAnswers, setShowPeerAnswers] = useState(true)
  const [editingResponseId, setEditingResponseId] = useState<string | null>(null)
  const [pendingIdentity, setPendingIdentity] = useState<{id: string; token: string} | null>(null)
  const [keysReady, setKeysReady] = useState(false)
  const [requestedResponseId, setRequestedResponseId] = useState<string | null>(null)
  const [deletingResponseId, setDeletingResponseId] = useState<string | null>(null)

  // 範囲で一括回答
  const [bulkOpen, setBulkOpen] = useState(false)
  const [bulkStart, setBulkStart] = useState('')
  const [bulkEnd, setBulkEnd] = useState('')
  const [bulkValue, setBulkValue] = useState<AnswerValue>('○')
  const [bulkTimeStart, setBulkTimeStart] = useState('')
  const [bulkTimeEnd, setBulkTimeEnd] = useState('')
  const [bulkTimeValue, setBulkTimeValue] = useState<AnswerValue>('✕')
  // 時間にかぶる日程を変えるか、かぶらない日程を変えるか
  const [bulkTimeWhen, setBulkTimeWhen] = useState<'overlap' | 'apart'>('overlap')
  // 「適用」の結果。何もしなかったときに黙らないよう、何件に入れたかを出す
  const [bulkMessage, setBulkMessage] = useState('')
  const [bulkTimeMessage, setBulkTimeMessage] = useState('')
  // 一括回答パネル共通の曜日フィルター（空＝全曜日が対象）
  const [bulkWeekdays, setBulkWeekdays] = useState<Set<number>>(new Set())
  const [keepExistingAnswers, setKeepExistingAnswers] = useState(true)
  // 読み込んだカレンダーの予定（開始・終了だけ）をファイルごとに。ページを開いている間だけ持ち、保存も送信もしない。
  // 同じ名前のファイルを読み直したとき（設定を変えたときや、書き出し直したとき）は、足さずに置き換える
  const calendarFilesRef = useRef(new Map<string, BusyPeriod[]>())
  const [calendarFileCount, setCalendarFileCount] = useState(0)
  // カレンダーから自動で入れた値。手で直していない行は「入力済」とみなさず、入れ直せるようにする
  const calendarFilledRef = useRef<Record<string, AnswerValue>>({})
  const [lastSetAllAnswers, setLastSetAllAnswers] = useState<LastSetAllAnswers | null>(null)
  const [answerPast, setAnswerPast] = useState<AnswerHistorySnapshot[]>([])
  const [answerFuture, setAnswerFuture] = useState<AnswerHistorySnapshot[]>([])
  const answerPaintRef = useRef<AnswerPaintSession | null>(null)
  const answerPaintAutoScrollRef = useRef<{ rafId: number | null; x: number; y: number }>({
    rafId: null,
    x: 0,
    y: 0,
  })
  const suppressNextAnswerClickRef = useRef(false)

  // 共有URLコピー
  const [copied, setCopied] = useState(false)

  const loadEditKey = useEffectEvent(() => {
    const responseId = new URLSearchParams(window.location.search).get('response')
    if (responseId) consumeEditKey('response', responseId)
    setRequestedResponseId(responseId)
    setKeysReady(true)
  })
  // Private fragments are available only in the browser, never during SSR.
  // eslint-disable-next-line react-hooks/set-state-in-effect
  useEffect(() => loadEditKey(), [])

  const canEditEvent = !event.edit_protected || (keysReady && Boolean(readEditToken('event', shareId)))
  function canEditResponse(response: ResponseWithAnswers) {
    return !response.edit_protected || canEditEvent || (keysReady && Boolean(readEditToken('response', response.id)))
  }

  async function handleCopyEditUrl(kind: 'event' | 'response', id: string) {
    const token = readEditToken(kind, id)
    if (!token) return
    const route = kind === 'event' ? `/?edit=${shareId}` : `/e/${shareId}?response=${id}`
    const url = `${window.location.origin}${path(route)}#key=${token}`
    try {
      await navigator.clipboard.writeText(url)
      setCopied(true)
      setTimeout(() => setCopied(false), 2000)
    } catch { window.prompt(t("このURLをコピーしてください"), url) }
  }

  useLanguageDraft(keysReady ? `response-${shareId}` : null, {
    name, sharedNote, answers, detailNotes, editingResponseId, pendingIdentity,
    lastSetAllAnswers, answerPast, answerFuture, keepExistingAnswers, showPeerAnswers, showMemos,
  }, draft => {
    setName(draft.name)
    setSharedNote(draft.sharedNote)
    setAnswers(draft.answers)
    setDetailNotes(draft.detailNotes)
    setEditingResponseId(draft.editingResponseId)
    setPendingIdentity(draft.pendingIdentity)
    setLastSetAllAnswers(draft.lastSetAllAnswers)
    setAnswerPast(draft.answerPast)
    setAnswerFuture(draft.answerFuture)
    setKeepExistingAnswers(draft.keepExistingAnswers)
    setShowPeerAnswers(draft.showPeerAnswers)
    setShowMemos(draft.showMemos === true)
  })

  async function handleCopyUrl() {
    const url = `${window.location.origin}${path(`/e/${shareId}`)}`
    try {
      if (!navigator.clipboard) throw new Error('clipboard unavailable')
      await navigator.clipboard.writeText(url)
      setCopied(true)
      setTimeout(() => setCopied(false), 2000)
    } catch {
      // 非HTTPSやWebViewなどクリップボードが使えない環境では手動コピー用に提示する
      window.prompt(t("このURLをコピーしてください"), url)
    }
  }

  function jumpToElement(id: string, topPadding = 32) {
    const element = document.getElementById(id)
    if (!element) return

    window.scrollTo({
      top: Math.max(0, element.getBoundingClientRect().top + window.scrollY - topPadding),
      behavior: 'auto',
    })
  }

  function scrollToResponses() {
    jumpToElement('answer-submit-area', 16)
  }

  function scrollToAnswerForm() {
    window.scrollTo({ top: 0, behavior: 'auto' })
  }

  // 最新ステートを参照するための ref。.ics 解析のように await を挟んだ後に
  // スナップショットを取る処理が、await 前の古いクロージャ値で
  // 解析中の手入力を上書きしないようにする。
  const answersRef = useRef(answers)
  const detailNotesRef = useRef(detailNotes)
  const lastSetAllAnswersRef = useRef(lastSetAllAnswers)
  useEffect(() => {
    answersRef.current = answers
    detailNotesRef.current = detailNotes
    lastSetAllAnswersRef.current = lastSetAllAnswers
  }, [answers, detailNotes, lastSetAllAnswers])

  function getAnswerSnapshot(): AnswerHistorySnapshot {
    return {
      answers: { ...answersRef.current },
      detailNotes: { ...detailNotesRef.current },
      lastSetAllAnswers: cloneLastSetAllAnswers(lastSetAllAnswersRef.current),
    }
  }

  function restoreAnswerSnapshot(snapshot: AnswerHistorySnapshot) {
    const next = cloneAnswerSnapshot(snapshot)
    setAnswers(next.answers)
    setDetailNotes(next.detailNotes)
    setLastSetAllAnswers(next.lastSetAllAnswers)
  }

  function resetAnswerHistory() {
    setAnswerPast([])
    setAnswerFuture([])
    calendarFilledRef.current = {}
  }

  function commitAnswerChange(
    updater: (current: AnswerHistorySnapshot) => AnswerHistorySnapshot
  ) {
    const current = getAnswerSnapshot()
    const next = cloneAnswerSnapshot(updater(cloneAnswerSnapshot(current)))
    if (areAnswerSnapshotsEqual(current, next)) return

    setAnswerPast((past) => [
      ...past.slice(-(MAX_ANSWER_HISTORY - 1)),
      cloneAnswerSnapshot(current),
    ])
    setAnswerFuture([])
    restoreAnswerSnapshot(next)
  }

  function undoAnswerChange() {
    if (answerPast.length === 0) return

    const previous = answerPast[answerPast.length - 1]
    setAnswerPast((past) => past.slice(0, -1))
    setAnswerFuture((future) => [
      getAnswerSnapshot(),
      ...future.slice(0, MAX_ANSWER_HISTORY - 1),
    ])
    restoreAnswerSnapshot(previous)
  }

  function redoAnswerChange() {
    if (answerFuture.length === 0) return

    const next = answerFuture[0]
    setAnswerPast((past) => [
      ...past.slice(-(MAX_ANSWER_HISTORY - 1)),
      getAnswerSnapshot(),
    ])
    setAnswerFuture((future) => future.slice(1))
    restoreAnswerSnapshot(next)
  }

  function toggleBulkOpen() {
    if (bulkOpen) {
      setBulkOpen(false)
      return
    }

    if (!bulkStart || !bulkEnd) {
      const firstMonthRange = getFirstCandidateMonthRange(candidates)
      if (firstMonthRange) {
        setBulkStart(firstMonthRange.start)
        setBulkEnd(firstMonthRange.end)
      }
    }

    setBulkOpen(true)
  }

  // .ics 自動入力ステータス
  const [icsStatus, setIcsStatus] = useState<'idle' | 'loading' | 'done' | 'error'>('idle')
  const [isIcsDragOver, setIsIcsDragOver] = useState(false)
  const [icsMessage, setIcsMessage] = useState('')
  const [icsOptionsOpen, setIcsOptionsOpen] = useState(false)
  const [icsGuideOpen, setIcsGuideOpen] = useState(false)
  // 設定は端末に覚えさせる。サーバーでは読めないのでマウント後に反映する
  const [icsSettingsOverride, setIcsSettingsOverride] = useState<IcsSettings | null>(null)
  const storedIcsSettings = useMemo(
    () => (infoMounted ? readIcsSettings(shareId, answerValuesFor(event.answer_choices)) : null),
    [infoMounted, shareId, event.answer_choices]
  )
  const icsSettings = icsSettingsOverride ?? storedIcsSettings ?? DEFAULT_ICS_SETTINGS
  const {
    mode: icsMode,
    busyValue: icsBusyValue,
    freeValue: icsFreeValue,
    ruleWhen: icsRuleWhen,
    ruleInputs: icsRuleInputs,
    fallbackValues: icsFallbackValues,
  } = icsSettings
  const updateIcsSettings = (patch: Partial<IcsSettings>) => {
    const next = { ...icsSettings, ...patch }
    setIcsSettingsOverride(next)
    writeIcsSettings(shareId, next)
    reapplyCalendars(next)
  }
  const loadResponses = useCallback(async () => {
    setIsLoadingResponses(true)
    setResponsesError(null)

    try {
      const { data, error } = await eventClient(shareId)
        .from('responses')
        .select('id, event_id, name, note, created_at, edit_protected, answers(id, response_id, candidate_id, value, note)')
        .eq('event_id', event.id)
        .order('created_at')

      if (error) throw error

      setResponseRows((data ?? []) as ResponseWithAnswers[])
    } catch (err) {
      console.error(err)
      setResponsesError(t("回答一覧の読み込みに失敗しました。再読み込みしてください。"))
    } finally {
      setIsLoadingResponses(false)
    }
  }, [event.id, shareId, t])

  // 開いたイベントを端末内の「ページ表示履歴」に記録する（サーバーには送らない）
  useEffect(() => {
    recordHistory(shareId, event.name)
  }, [shareId, event.name])

  useEffect(() => {
    if (hasLoadedResponsesRef.current) return
    hasLoadedResponsesRef.current = true
    void loadResponses()
  }, [loadResponses])

  const answerByResponseAndCandidate = useMemo(() => {
    const map = new Map<string, Answer>()
    for (const response of responseRows) {
      for (const answer of response.answers) {
        map.set(`${response.id}:${answer.candidate_id}`, answer)
      }
    }
    return map
  }, [responseRows])
  // 見出し列の固定クラス。OFF のときは普通のセルとして流す
  const stickyHeadClass = (z: string) =>
    stickyHeadColumn ? `response-sticky-cell sticky left-0 ${z} ` : ''

  const answerCountsByCandidate = useMemo(() => {
    const counts = new Map<string, Partial<Record<AnswerValue, number>>>()
    const allowed = answerValuesFor(event.answer_choices)

    for (const candidate of candidates) {
      counts.set(candidate.id, Object.fromEntries(allowed.map((v) => [v, 0])))
    }

    for (const response of responseRows) {
      for (const answer of response.answers) {
        const candidateCounts = counts.get(answer.candidate_id)
        if (candidateCounts) candidateCounts[answer.value] = (candidateCounts[answer.value] ?? 0) + 1
      }
    }

    return counts
  }, [candidates, responseRows, event.answer_choices])
  const bestCandidateIds = useMemo(() => {
    let max = 0
    const best = new Set<string>()
    for (const [id, counts] of answerCountsByCandidate) {
      const available = (counts['◎'] ?? 0) + (counts['○'] ?? 0)
      if (available > max) {
        max = available
        best.clear()
      }
      if (available > 0 && available === max) best.add(id)
    }
    return best
  }, [answerCountsByCandidate])
  const editingResponse = editingResponseId
    ? responseRows.find((response) => response.id === editingResponseId) ?? null
    : null
  const hasResponses = responseRows.length > 0
  const responsesWithNotes = useMemo(() => responseRows.filter(response => response.note?.trim()), [responseRows])
  // このイベントで使える選択肢（主催者が作成時に選んだセット）
  const answerOptions = useMemo(() => {
    const allowed = answerValuesFor(event.answer_choices)
    return ANSWER_OPTIONS.filter((opt) => allowed.includes(opt.value))
  }, [event.answer_choices])
  // 入力で選ぶ記号。何も選ばなかった日は「−」として保存するので、「−」のボタンは出さない
  const inputOptions = useMemo(() => answerOptions.filter((opt) => opt.value !== '-'), [answerOptions])
  // 「空いていたら」は ◎○△、「埋まっていたら」は ✕△ の順に、上から時間を決められる
  function icsRulesFor(settings: IcsSettings) {
    const options = settings.ruleWhen === 'free'
      ? answerOptions.filter((opt) => opt.value !== '✕' && opt.value !== '-')
      : answerOptions.filter((opt) => opt.value === '✕' || opt.value === '△').reverse()
    const rules = options.flatMap((opt): WindowRule<AnswerValue>[] => {
      const input = settings.ruleInputs[settings.ruleWhen][opt.value] ?? emptyIcsRule
      const windows = input.allDay
        ? ['allDay' as const]
        : input.ranges.flatMap((range) => {
          const window = toTimeWindow({ allDay: false, ...range })
          return window ? [window] : []
        })
      return windows.length > 0 ? [{ value: opt.value, windows }] : []
    })
    return { options, rules, fallback: settings.fallbackValues[settings.ruleWhen] }
  }
  const { options: icsRuleOptions, rules: icsRules, fallback: icsFallbackValue } = icsRulesFor(icsSettings)
  // 例は、このイベントで使える記号だけで書く（◎ のある組み合わせには △ もある）
  function icsRuleExample() {
    const has = (value: AnswerValue) => answerOptions.some((opt) => opt.value === value)
    if (icsRuleWhen === 'busy') {
      return has('△')
        ? t("例：✕ 夜に予定あり、△ 夕方に予定あり なら、✕ 19:00〜22:00、△ 17:00〜19:00。")
        : t("例：夜に予定がある日を ✕ にするなら、✕ 19:00〜22:00。")
    }
    if (has('◎')) return t("例：◎ 1日OK、○ 夜だけOK、△ 遅れて参加 なら、◎ 10:00〜22:00、○ 18:00〜22:00、△ 20:00〜22:00。")
    if (has('△')) return t("例：○ 1日OK、△ 夜だけOK なら、○ 10:00〜22:00、△ 18:00〜22:00。")
    return t("例：夜に参加できる日を ○ にするなら、○ 18:00〜22:00。")
  }
  // 時刻のある候補がなければ、候補の時刻と比べる一括回答は使えない
  const hasTimedCandidates = candidates.some((c) => parseCandidateClockRange(c.time_label) !== null)
  const countOptions = useMemo(() => {
    const values = new Set(answerValuesFor(event.answer_choices))
    for (const response of responseRows) for (const answer of response.answers) values.add(answer.value)
    // 「−」は記号を選ばなかった日なので集計には出さない（各人の列には残る）
    return ANSWER_OPTIONS.filter(option => option.value !== '-' && values.has(option.value))
  }, [event.answer_choices, responseRows])
  const viewedAt = useMemo(() => (infoMounted ? new Date() : null), [infoMounted])
  const localUpdatedAt =
    localUpdatedOverride ?? (infoMounted ? readLocalUpdatedAt(shareId) : null)
  // 最終更新は「イベントの更新」と「いちばん新しい回答の投稿」の遅いほうを採る
  const lastUpdatedAt = useMemo(() => {
    let latest = new Date(event.updated_at).getTime()
    for (const response of responseRows) {
      const t = new Date(response.created_at).getTime()
      if (!Number.isNaN(t) && t > latest) latest = t
    }
    return Number.isNaN(latest) ? null : new Date(latest)
  }, [event.updated_at, responseRows])
  const peerResponses = useMemo(
    () => responseRows.filter((response) => response.id !== editingResponseId),
    [responseRows, editingResponseId]
  )
  const hasVisiblePeerAnswers = showPeerAnswers && peerResponses.length > 0
  const memoCount = candidates.filter((c) => (answers[c.id] ?? '-') === '-' && detailNotes[c.id]?.trim()).length
  const answerScrollRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    answerScrollRef.current?.scrollTo({ left: 0, behavior: 'auto' })
  }, [showPeerAnswers, editingResponseId])

  const openResponseEditLink = useEffectEvent(() => {
    if (!requestedResponseId || !responseRows.length) return
    const response = responseRows.find(r => r.id === requestedResponseId)
    if (!response) return
    setRequestedResponseId(null)
    if (!canEditResponse(response)) { setError(t("編集用URLから開いてください。")); return }
    handleEdit(response)
    const url = new URL(window.location.href)
    url.searchParams.delete('response')
    window.history.replaceState(null, '', url)
  })
  // Consume a recovery link once, after its response has loaded.
  // eslint-disable-next-line react-hooks/set-state-in-effect
  useEffect(() => openResponseEditLink(), [requestedResponseId, responseRows])

  function handleEdit(r: ResponseWithAnswers) {
    if (!canEditResponse(r)) return
    setName(r.name)
    const newAnswers: Record<string, AnswerValue> = {}
    const newDetailNotes: Record<string, string> = {}
    for (const a of r.answers) {
      // メモの無い「−」は何も選ばなかった日なので空欄として読む（一括入力で埋められる）
      if (a.value === '-' && !a.note?.trim()) continue
      newAnswers[a.candidate_id] = a.value
      if (a.note) newDetailNotes[a.candidate_id] = a.note
    }
    setAnswers(newAnswers)
    setDetailNotes(newDetailNotes)
    setShowMemos(Object.keys(newDetailNotes).length > 0)
    setSharedNote(r.note ?? '')
    setEditingResponseId(r.id)
    setLastSetAllAnswers(null)
    resetAnswerHistory()
    setSubmitSuccess(null)
    setError(null)
    window.scrollTo({ top: 0, behavior: 'smooth' })
  }

  function handleCancelEdit() {
    setName('')
    setAnswers({})
    setDetailNotes({})
    setShowMemos(false)
    setSharedNote('')
    setEditingResponseId(null)
    setLastSetAllAnswers(null)
    resetAnswerHistory()
    setError(null)
  }

  async function handleDeleteResponse(r: ResponseWithAnswers) {
    const ok = window.confirm(t("{0} さんの回答を削除します。", r.name))
    if (!ok) return

    setDeletingResponseId(r.id)
    setError(null)

    try {
      const { error: deleteError } = await eventClient(shareId).rpc('nittei_delete_response', {
        p_id: r.id,
        p_edit_token: readEditToken('response', r.id),
      })
      if (deleteError) throw deleteError

      if (editingResponseId === r.id) {
        handleCancelEdit()
      }

      setResponseRows((prev) => prev.filter((response) => response.id !== r.id))
    } catch (err) {
      console.error(err)
      setError(t("回答の削除に失敗しました。もう一度試してください。"))
    } finally {
      setDeletingResponseId(null)
    }
  }

  // ---- .ics ファイルから日程を読み取り ----
  const icsInputRef = useRef<HTMLInputElement>(null)

  function updateIcsRule(value: AnswerValue, update: (rule: IcsRuleInput) => IcsRuleInput) {
    updateIcsSettings({
      ruleInputs: {
        ...icsRuleInputs,
        [icsRuleWhen]: { ...icsRuleInputs[icsRuleWhen], [value]: update(icsRuleInputs[icsRuleWhen][value] ?? emptyIcsRule) },
      },
    })
  }

  function updateIcsRange(value: AnswerValue, index: number, patch: Partial<typeof emptyIcsRange>) {
    updateIcsRule(value, (rule) => ({
      ...rule,
      ranges: rule.ranges.map((range, i) => (i === index ? { ...range, ...patch } : range)),
    }))
  }

  // busyPeriods は、これまでに読み込んだカレンダーすべての予定。settings は、変えたばかりでまだ画面に出ていない設定でもよい
  function applyBusyPeriodsToAnswers(busyPeriods: BusyPeriod[], doneMessage: string, settings: IcsSettings = icsSettings) {
    const { rules, fallback } = icsRulesFor(settings)
    const newAnswers: Record<string, AnswerValue | null> = {}
    for (const c of candidates) {
      if (settings.mode === 'rules') {
        // 上の記号から順に、その時間が空いている（「埋まっていたら」なら、埋まっている）最初の記号にする
        newAnswers[c.id] = firstMatchingValue<AnswerValue | null>(c.date, rules, fallback, busyPeriods, settings.ruleWhen)
        continue
      }
      // 日程の時間（時間がなければ終日）に予定があるかで決める
      const isBusy = overlapsCalendar({ date: c.date, timeLabel: c.time_label }, busyPeriods)
      newAnswers[c.id] = isBusy ? settings.busyValue : settings.freeValue
    }

    // 手で「予定あり」にあたる記号にした日程は戻さない。時間で決めるときは、「空いていたら」なら「どれも空いていない日」の記号、
    // 「埋まっていたら」ならいちばん上の記号がそれにあたる。カレンダーで入れたままの日程は、今の設定で入れ直す
    const busyValue = settings.mode !== 'rules' ? settings.busyValue : settings.ruleWhen === 'free' ? fallback : rules[0]?.value ?? null
    commitAnswerChange((current) => {
      const merged: Record<string, AnswerValue> = { ...current.answers }
      for (const [id, val] of Object.entries(newAnswers)) {
        if (val === null) continue
        const setByHand = current.answers[id] !== calendarFilledRef.current[id]
        if (setByHand && current.answers[id] === busyValue && val !== busyValue) continue
        merged[id] = val
        calendarFilledRef.current[id] = val
      }
      return {
        ...current,
        answers: merged,
        lastSetAllAnswers: null,
      }
    })
    setIcsStatus('done')
    setIcsMessage(doneMessage)
  }

  function handleIcsUpload(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0]
    e.target.value = ''
    if (!file) return
    void processIcsFile(file)
  }

  // ファイルをフォームに落としても読み込めるようにする
  function handleIcsDragOver(e: React.DragEvent) {
    if (!e.dataTransfer.types.includes('Files')) return
    e.preventDefault()
    setIsIcsDragOver(true)
  }

  function handleIcsDragLeave(e: React.DragEvent) {
    if (e.currentTarget.contains(e.relatedTarget as Node | null)) return
    setIsIcsDragOver(false)
  }

  function handleIcsDrop(e: React.DragEvent) {
    if (!e.dataTransfer.types.includes('Files')) return
    e.preventDefault()
    setIsIcsDragOver(false)
    const file = e.dataTransfer.files?.[0]
    if (file) void processIcsFile(file)
  }

  async function processIcsFile(file: File) {
    if (candidates.length === 0) {
      setIcsStatus('error')
      setIcsMessage(t("候補日がないため自動入力できません。"))
      return
    }
    if (icsMode === 'rules' && icsRules.length === 0) {
      setIcsStatus('error')
      setIcsMessage(t("時間を入れた記号がありません。記号ごとに時間を入れてください。"))
      return
    }

    setIcsStatus('loading')
    setIcsMessage('')

    try {
      const calendarFiles = await readCalendarFileTexts(file)
      const busyPeriods = await calendarBusyPeriods(calendarFiles, candidates.map(c => ({ date: c.date, timeLabel: c.time_label })))
      // 別のファイルを続けて読んだときは、予定を足し合わせて判定する
      calendarFilesRef.current.set(file.name, busyPeriods)
      setCalendarFileCount(calendarFilesRef.current.size)
      const doneMessage = t("{0} 内容を確認してから送信してください。", describeCalendarFileRead(calendarFiles, locale))

      applyBusyPeriodsToAnswers([...calendarFilesRef.current.values()].flat(), doneMessage)
    } catch (err) {
      const message = describeCalendarFileError(err, locale) ??
        t("読み取りに失敗しました。.ics または .zip ファイルか確認して、手動で入力してください。")
      setIcsStatus('error')
      setIcsMessage(message)
    }
  }

  // 読み込んだカレンダーがあれば、設定を変えたその場で入れ直す（ファイルを選び直さなくてよい）。
  // 時間で決めるのに時間がまだ1つもないときは、入れ直さずに待つ
  function reapplyCalendars(settings: IcsSettings) {
    if (calendarFilesRef.current.size === 0) return
    if (settings.mode === 'rules' && icsRulesFor(settings).rules.length === 0) return
    applyBusyPeriodsToAnswers([...calendarFilesRef.current.values()].flat(), t("今の設定で入れ直しました。内容を確認してから送信してください。"), settings)
  }

  // 間違えて読み込んだときのために、読み込んだカレンダーと、それで入れたままの回答を消す（手で直した行は残す）
  function removeCalendars() {
    const filled = calendarFilledRef.current
    commitAnswerChange((current) => {
      const answers = { ...current.answers }
      for (const [id, value] of Object.entries(filled)) {
        if (answers[id] === value) delete answers[id]
      }
      return { ...current, answers, lastSetAllAnswers: null }
    })
    calendarFilesRef.current = new Map()
    calendarFilledRef.current = {}
    setCalendarFileCount(0)
    setIcsStatus('done')
    setIcsMessage(t("カレンダーを外して、カレンダーで入れた回答を消しました。"))
  }

  // 設定を閉じていても、既定から変えた設定が効いていることが分かるようにする
  function icsSettingsSummary() {
    if (icsMode === 'rules') {
      return icsRuleWhen === 'free'
        ? t("今の設定：時間で記号を決める（その時間が空いていたら）")
        : t("今の設定：時間で記号を決める（その時間が埋まっていたら）")
    }
    if (icsBusyValue === DEFAULT_ICS_SETTINGS.busyValue && icsFreeValue === DEFAULT_ICS_SETTINGS.freeValue) return null
    const show = (value: AnswerValue | null) => (value === null ? t("入れない") : value)
    return t("今の設定：予定あり {0}、予定なし {1}", show(icsBusyValue), show(icsFreeValue))
  }

  function toggleBulkWeekday(weekdayIndex: number) {
    setBulkWeekdays((prev) => {
      const next = new Set(prev)
      if (next.has(weekdayIndex)) next.delete(weekdayIndex)
      else next.add(weekdayIndex)
      return next
    })
  }

  function matchesBulkWeekdays(date: string) {
    if (bulkWeekdays.size === 0) return true
    return bulkWeekdays.has(new Date(date + 'T00:00:00').getDay())
  }

  // 一括回答の結果を伝える文。「入力済の行は変更しない」で飛ばした行があれば、そう伝える
  function bulkResultMessage(filled: number, kept: number) {
    if (filled === 0 && kept === 0) return t("当てはまる日程はありませんでした。")
    if (filled === 0) return t("入力済みの{0}件は変えていません。変えるには「入力済の行は変更しない」を外してください。", kept)
    if (kept > 0) return t("{0}件に入れました（入力済みの{1}件は変えていません）。", filled, kept)
    return t("{0}件に入れました。", filled)
  }

  function applyBulkAnswer() {
    if (!bulkStart || !bulkEnd || bulkStart > bulkEnd) return
    const targets = candidates.filter(
      (c) => c.date >= bulkStart && c.date <= bulkEnd && matchesBulkWeekdays(c.date)
    )
    let filled = 0
    let kept = 0
    commitAnswerChange((current) => {
      const updates: Record<string, AnswerValue> = {}
      for (const c of targets) {
        // 「入力済の行は変更しない」がONなら、まだ回答していない候補日だけ書き換える
        if (keepExistingAnswers && current.answers[c.id] !== undefined) {
          kept += 1
          continue
        }
        updates[c.id] = bulkValue
      }
      filled = Object.keys(updates).length

      const nextDetailNotes = { ...current.detailNotes }
      // 「-」以外なら個別メモをクリア
      if (bulkValue !== '-') {
        for (const id of Object.keys(updates)) delete nextDetailNotes[id]
      }

      return {
        answers: { ...current.answers, ...updates },
        detailNotes: nextDetailNotes,
        lastSetAllAnswers: null,
      }
    })
    setBulkMessage(bulkResultMessage(filled, kept))
  }

  // かぶる・かぶらないを切り替えたとき、記号がもう一方のいつもの記号のままなら、こちらのいつもの記号にする
  function changeBulkTimeWhen(when: 'overlap' | 'apart') {
    const usual = (value: 'overlap' | 'apart'): AnswerValue => (value === 'overlap' ? '✕' : '○')
    setBulkTimeWhen(when)
    setBulkTimeValue((current) => (current === usual(when === 'overlap' ? 'apart' : 'overlap') ? usual(when) : current))
  }

  function applyBulkTimeAnswer() {
    const rangeStart = clockToMinutes(bulkTimeStart)
    const rangeEnd = clockToMinutes(bulkTimeEnd)
    if (
      !bulkStart ||
      !bulkEnd ||
      bulkStart > bulkEnd ||
      rangeStart === null ||
      rangeEnd === null ||
      rangeStart === rangeEnd
    ) {
      return
    }

    const targets = candidates.filter((c) => {
      if (c.date < bulkStart || c.date > bulkEnd) return false
      if (!matchesBulkWeekdays(c.date)) return false

      // 時間のない日程は比べられないので変えない
      const candidateRange = parseCandidateClockRange(c.time_label)
      if (!candidateRange) return false
      return clockRangesOverlap(candidateRange, rangeStart, rangeEnd) === (bulkTimeWhen === 'overlap')
    })

    if (targets.length === 0) {
      setBulkTimeMessage(bulkResultMessage(0, 0))
      return
    }

    let filled = 0
    let kept = 0
    commitAnswerChange((current) => {
      const updates: Record<string, AnswerValue> = {}
      for (const c of targets) {
        // 「入力済の行は変更しない」がONなら、まだ回答していない候補日だけ書き換える
        if (keepExistingAnswers && current.answers[c.id] !== undefined) {
          kept += 1
          continue
        }
        updates[c.id] = bulkTimeValue
      }
      filled = Object.keys(updates).length

      const nextDetailNotes = { ...current.detailNotes }
      if (bulkTimeValue !== '-') {
        for (const id of Object.keys(updates)) delete nextDetailNotes[id]
      }

      return {
        answers: { ...current.answers, ...updates },
        detailNotes: nextDetailNotes,
        lastSetAllAnswers: null,
      }
    })
    setBulkTimeMessage(bulkResultMessage(filled, kept))
  }

  function handleSetAllAnswers(value: AnswerValue) {
    if (keepExistingAnswers) {
      if (lastSetAllAnswers?.value === value) {
        const idsToClear = lastSetAllAnswers.candidateIds
        commitAnswerChange((current) => {
          const nextAnswers = { ...current.answers }
          const nextDetailNotes = { ...current.detailNotes }
          for (const id of idsToClear) {
            if (nextAnswers[id] === value) delete nextAnswers[id]
            delete nextDetailNotes[id]
          }

          return {
            answers: nextAnswers,
            detailNotes: nextDetailNotes,
            lastSetAllAnswers: null,
          }
        })
        return
      }

      commitAnswerChange((current) => {
        const candidateIds = candidates
          .filter((c) => current.answers[c.id] === undefined)
          .map((c) => c.id)
        const updates: Record<string, AnswerValue> = Object.fromEntries(
          candidateIds.map((id) => [id, value])
        )

        return {
          answers: { ...current.answers, ...updates },
          detailNotes: current.detailNotes,
          lastSetAllAnswers: candidateIds.length > 0 ? { value, candidateIds } : null,
        }
      })
      return
    }

    commitAnswerChange((current) => {
      const isAlreadyAllSelected =
        candidates.length > 0 && candidates.every((c) => current.answers[c.id] === value)

      if (isAlreadyAllSelected) {
        return {
          answers: {},
          detailNotes: {},
          lastSetAllAnswers: null,
        }
      }

      return {
        answers: Object.fromEntries(candidates.map((c) => [c.id, value])),
        detailNotes: value === '-' ? current.detailNotes : {},
        lastSetAllAnswers: null,
      }
    })
  }

  function clearAnswerPaintTimer(session: AnswerPaintSession) {
    if (session.activationTimer === null) return
    window.clearTimeout(session.activationTimer)
    session.activationTimer = null
  }

  function getAnswerValue(value: string | undefined) {
    return answerOptions.find((opt) => opt.value === value)?.value ?? null
  }

  function getAnswerPaintTargetAtPoint(clientX: number, clientY: number) {
    const element = document.elementFromPoint(clientX, clientY) as HTMLElement | null
    const target = element?.closest<HTMLElement>(
      '[data-answer-candidate-id], [data-answer-row-id]'
    )
    const candidateId = target?.dataset.answerCandidateId ?? target?.dataset.answerRowId ?? null
    if (!candidateId) return null

    return {
      candidateId,
      value: getAnswerValue(target?.dataset.answerValue),
    }
  }

  function applyAnswerPaintToSnapshot(
    snapshot: AnswerHistorySnapshot,
    originalSnapshot: AnswerHistorySnapshot,
    candidateId: string,
    value: AnswerValue
  ) {
    if (originalSnapshot.answers[candidateId] === value) {
      delete snapshot.answers[candidateId]
    } else {
      snapshot.answers[candidateId] = value
    }

    if (value !== '-') delete snapshot.detailNotes[candidateId]
    snapshot.lastSetAllAnswers = null
  }

  function paintAnswerCandidate(candidateId: string, value: AnswerValue) {
    const session = answerPaintRef.current
    if (!session || session.paintedValuesByCandidate.get(candidateId) === value) return

    session.value = value
    session.paintedValuesByCandidate.set(candidateId, value)
    session.didPaint = true
    applyAnswerPaintToSnapshot(
      session.workingSnapshot,
      session.originalSnapshot,
      candidateId,
      value
    )
    restoreAnswerSnapshot(session.workingSnapshot)
  }

  function startAnswerPaintSession(
    pointerId: number,
    pointerType: string,
    candidateId: string,
    value: AnswerValue,
    startX: number,
    startY: number
  ) {
    const originalSnapshot = getAnswerSnapshot()
    const session: AnswerPaintSession = {
      pointerId,
      pointerType,
      startCandidateId: candidateId,
      value,
      startX,
      startY,
      // マウスは即ペイント開始。タッチは長押し(ANSWER_PAINT_LONG_PRESS_MS)が経過するまで
      // 作動させず、スクロール目的のスワイプでペイントが誤発火しないようにする
      isReady: pointerType === 'mouse',
      didPaint: false,
      activationTimer: null,
      paintedValuesByCandidate: new Map(),
      originalSnapshot,
      workingSnapshot: cloneAnswerSnapshot(originalSnapshot),
    }

    if (!session.isReady) {
      session.activationTimer = window.setTimeout(() => {
        const current = answerPaintRef.current
        if (!current || current.pointerId !== session.pointerId) return
        current.isReady = true
        current.activationTimer = null
        // 長押し成立を指を動かす前に視覚で伝えるため、起点のマークを即ペイントする
        // （タップと同じトグル挙動なので、そのまま離してもタップと結果が変わらない）
        paintAnswerCandidate(current.startCandidateId, current.value)
      }, ANSWER_PAINT_LONG_PRESS_MS)
    }

    answerPaintRef.current = session
  }

  function handleAnswerPaintStart(
    e: React.PointerEvent<HTMLButtonElement>,
    candidateId: string,
    value: AnswerValue
  ) {
    if (e.pointerType !== 'mouse' || e.button !== 0) return

    startAnswerPaintSession(e.pointerId, e.pointerType, candidateId, value, e.clientX, e.clientY)
    e.currentTarget.setPointerCapture(e.pointerId)
  }

  // 画面の上下端からの距離に応じた自動スクロール速度（端に深く入るほど速い）。0なら対象外
  function answerPaintEdgeScrollVelocity(clientY: number) {
    const zone = ANSWER_PAINT_EDGE_SCROLL_ZONE
    const range = ANSWER_PAINT_EDGE_SCROLL_MAX_SPEED - ANSWER_PAINT_EDGE_SCROLL_MIN_SPEED

    const bottomDepth = clientY - (window.innerHeight - zone)
    if (bottomDepth > 0) {
      return ANSWER_PAINT_EDGE_SCROLL_MIN_SPEED + range * Math.min(1, bottomDepth / zone)
    }

    const topDepth = zone - clientY
    if (topDepth > 0) {
      return -(ANSWER_PAINT_EDGE_SCROLL_MIN_SPEED + range * Math.min(1, topDepth / zone))
    }

    return 0
  }

  function stopAnswerPaintAutoScroll() {
    const state = answerPaintAutoScrollRef.current
    if (state.rafId === null) return

    window.cancelAnimationFrame(state.rafId)
    state.rafId = null
  }

  // ペイント中、指が画面の上下端に近づいたらページを自動スクロールする。
  // スクロールで指の下に流れ込んできた行は touchmove が発生しなくても塗る必要が
  // あるため、rAF ループ内で毎フレーム指の位置の行を塗り直す。
  function updateAnswerPaintAutoScroll(clientX: number, clientY: number) {
    const state = answerPaintAutoScrollRef.current
    state.x = clientX
    state.y = clientY

    if (answerPaintEdgeScrollVelocity(clientY) === 0) {
      stopAnswerPaintAutoScroll()
      return
    }
    if (state.rafId !== null) return

    const step = () => {
      const session = answerPaintRef.current
      const velocity = session?.isReady ? answerPaintEdgeScrollVelocity(state.y) : 0
      if (velocity === 0) {
        state.rafId = null
        return
      }

      window.scrollBy(0, velocity)
      const target = getAnswerPaintTargetAtPoint(state.x, state.y)
      if (target && session) paintAnswerCandidate(target.candidateId, target.value ?? session.value)
      state.rafId = window.requestAnimationFrame(step)
    }

    state.rafId = window.requestAnimationFrame(step)
  }

  function cancelAnswerPaint(pointerId: number) {
    const session = answerPaintRef.current
    if (!session || session.pointerId !== pointerId) return

    clearAnswerPaintTimer(session)
    stopAnswerPaintAutoScroll()
    answerPaintRef.current = null
  }

  function handleAnswerPaintMove(e: React.PointerEvent<HTMLButtonElement>) {
    const session = answerPaintRef.current
    if (!session || session.pointerId !== e.pointerId) return

    const distance = Math.hypot(e.clientX - session.startX, e.clientY - session.startY)
    if (!session.isReady) {
      if (distance > ANSWER_PAINT_MOVE_THRESHOLD) cancelAnswerPaint(e.pointerId)
      return
    }

    // 画面の端に来たら自動スクロール（タッチだけでなくマウスのドラッグでも効かせる）
    updateAnswerPaintAutoScroll(e.clientX, e.clientY)

    const target = getAnswerPaintTargetAtPoint(e.clientX, e.clientY)
    if (!target) return
    if (!session.didPaint && distance < ANSWER_PAINT_MOVE_THRESHOLD) return

    e.preventDefault()
    if (!session.didPaint) paintAnswerCandidate(session.startCandidateId, session.value)
    paintAnswerCandidate(target.candidateId, target.value ?? session.value)
  }

  function finishAnswerPaint(pointerId: number) {
    const session = answerPaintRef.current
    if (!session || session.pointerId !== pointerId) return

    clearAnswerPaintTimer(session)
    stopAnswerPaintAutoScroll()
    answerPaintRef.current = null

    if (!session.didPaint) return

    suppressNextAnswerClickRef.current = true
    window.setTimeout(() => {
      suppressNextAnswerClickRef.current = false
    }, 160)

    if (areAnswerSnapshotsEqual(session.originalSnapshot, session.workingSnapshot)) return

    setAnswerPast((past) => [
      ...past.slice(-(MAX_ANSWER_HISTORY - 1)),
      cloneAnswerSnapshot(session.originalSnapshot),
    ])
    setAnswerFuture([])
    restoreAnswerSnapshot(session.workingSnapshot)
  }

  function handleAnswerPaintEnd(e: React.PointerEvent<HTMLButtonElement>) {
    finishAnswerPaint(e.pointerId)
  }

  function getTouchById(touches: React.TouchList, identifier: number) {
    for (let i = 0; i < touches.length; i += 1) {
      const touch = touches.item(i)
      if (touch?.identifier === identifier) return touch
    }

    return null
  }

  function handleAnswerTouchStart(
    e: React.TouchEvent<HTMLButtonElement>,
    candidateId: string,
    value: AnswerValue
  ) {
    if (e.touches.length !== 1) return

    const touch = e.touches.item(0)
    if (!touch) return

    startAnswerPaintSession(
      touch.identifier,
      'touch',
      candidateId,
      value,
      touch.clientX,
      touch.clientY
    )
  }

  // タッチのドラッグペイントは touchmove で preventDefault してスクロールを止める必要があるが、
  // React の onTouchMove は passive なので preventDefault が効かない。そのため touchmove を
  // 非 passive で直接登録する。長押しが成立するまで（isReady=false）は preventDefault せず、
  // ブラウザのスクロールに任せる（マークの上を起点にしたスワイプでもスクロールできる）。
  useEffect(() => {
    function handleTouchMove(e: TouchEvent) {
      const session = answerPaintRef.current
      if (!session || session.pointerType !== 'touch') return

      let touch: Touch | null = null
      for (let i = 0; i < e.touches.length; i += 1) {
        const candidate = e.touches.item(i)
        if (candidate?.identifier === session.pointerId) {
          touch = candidate
          break
        }
      }
      if (!touch) return

      const distance = Math.hypot(touch.clientX - session.startX, touch.clientY - session.startY)
      if (!session.isReady) {
        // 長押し前に動いたらスクロール操作とみなしてペイントを中止し、スクロールはブラウザに任せる
        if (distance > ANSWER_PAINT_MOVE_THRESHOLD) cancelAnswerPaint(session.pointerId)
        return
      }

      // 長押し成立後はこのジェスチャーをペイント専用にするため、毎回 preventDefault する。
      // 最初の touchmove を素通しするとブラウザがジェスチャーを「スクロール」として確定し、
      // 以降の preventDefault が無効（cancelable=false）になり指の移動でページが流れてしまう。
      e.preventDefault()
      updateAnswerPaintAutoScroll(touch.clientX, touch.clientY)

      const target = getAnswerPaintTargetAtPoint(touch.clientX, touch.clientY)
      if (!target) return

      if (!session.didPaint) paintAnswerCandidate(session.startCandidateId, session.value)
      paintAnswerCandidate(target.candidateId, target.value ?? session.value)
    }

    document.addEventListener('touchmove', handleTouchMove, { passive: false })
    return () => {
      document.removeEventListener('touchmove', handleTouchMove)
      stopAnswerPaintAutoScroll()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  function handleAnswerTouchEnd(e: React.TouchEvent<HTMLButtonElement>) {
    const session = answerPaintRef.current
    if (!session || session.pointerType !== 'touch') return
    if (!getTouchById(e.changedTouches, session.pointerId)) return

    finishAnswerPaint(session.pointerId)
  }

  // メモを書いた日は「−」の回答として扱う（「入力済の行は変更しない」で守られる）。空にしたら未回答に戻す
  function changeDetailNote(candidateId: string, note: string) {
    setDetailNotes((prev) => ({ ...prev, [candidateId]: note }))
    setAnswers((prev) => {
      if (prev[candidateId] !== undefined && prev[candidateId] !== '-') return prev
      const next = { ...prev }
      if (note.trim()) next[candidateId] = '-'
      else delete next[candidateId]
      return next
    })
  }

  function handleAnswerChange(candidateId: string, value: AnswerValue) {
    commitAnswerChange((current) => {
      const nextAnswers = { ...current.answers }
      const nextDetailNotes = { ...current.detailNotes }

      if (nextAnswers[candidateId] === value) {
        delete nextAnswers[candidateId]
      } else {
        nextAnswers[candidateId] = value
      }

      if (value !== '-') {
        delete nextDetailNotes[candidateId]
      }

      return {
        answers: nextAnswers,
        detailNotes: nextDetailNotes,
        lastSetAllAnswers: null,
      }
    })
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault()
    if (deletingResponseId || isSubmitting) return

    setIsSubmitting(true)
    setError(null)

    try {
      const answerRows = candidates.map((c) => ({
        candidate_id: c.id,
        value: (answers[c.id] ?? '-') as AnswerValue,
        // 個別メモは「-」のときのみ保存、それ以外はnull
        note: answers[c.id] === '-' ? (detailNotes[c.id] || null) : null,
      }))

      const identity = pendingIdentity ?? { id: crypto.randomUUID(), token: newEditToken() }
      if (!editingResponseId) {
        setPendingIdentity(identity)
        storeEditToken('response', identity.id, identity.token)
      }
      const { error: saveError } = await eventClient(shareId).rpc('nittei_save_response', {
        p_id: editingResponseId ?? identity.id,
        p_edit_token: editingResponseId ? readEditToken('response', editingResponseId) : identity.token,
        p_name: name.trim(),
        p_note: sharedNote || null,
        p_answers: answerRows,
      })
      if (saveError) throw saveError
      setPendingIdentity(null)

      setName('')
      setAnswers({})
      setDetailNotes({})
      setShowMemos(false)
      setSharedNote('')
      // editingResponseId はこの後クリアするので、新規か更新かを先に確定させる
      setSubmitSuccess(editingResponseId ? 'updated' : 'created')
      const updatedNow = new Date().toISOString()
      setLocalUpdatedOverride(updatedNow)
      try {
        window.localStorage.setItem(`nittei-updated-${shareId}`, updatedNow)
      } catch {
        // 保存できなくても回答自体には影響しない
      }
      setEditingResponseId(null)
      setLastSetAllAnswers(null)
      resetAnswerHistory()

      await loadResponses()
      setTimeout(() => setSubmitSuccess(null), 3000)
    } catch (err) {
      console.error(err)
      const message = err && typeof err === 'object' && 'message' in err ? String(err.message) : ''
      setError(message.includes('EDIT_FORBIDDEN')
        ? t("編集用URLから開いてください。")
        : message.includes('INVALID_ANSWER') ? t("選択肢または候補日が更新されています。再読み込みして回答を確認してください。")
        : t("送信中にエラーが発生しました。もう一度試してください。"))
    } finally {
      setIsSubmitting(false)
    }
  }

  const icsSummary = icsSettingsSummary()

  return (
    <div className="min-h-screen px-4 py-2">
      <div className="w-full">

        {/* サイトヘッダー */}
        <div className="mb-1 grid min-h-8 grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center gap-x-2">
          {canEditEvent && <Link
            href={path(`/?edit=${shareId}`)}
            className="hit-area col-start-3 row-start-1 justify-self-end whitespace-nowrap text-xs text-stone-600 transition-colors hover:text-rose-700 sm:ml-8 sm:justify-self-start sm:text-sm"
          >{t("日程を編集")}</Link>}
          <Link
            href={path("/")}
            aria-label={t("日程組で新しいイベントを作成")}
            className="group col-start-2 row-start-1 inline-flex items-baseline justify-self-center gap-1 whitespace-nowrap border-b border-transparent pb-0.5 font-serif text-xl text-stone-700 transition-colors hover:border-stone-400 hover:text-stone-900 sm:gap-1.5 sm:text-2xl"
          >
            <span>{t("日程組")}</span>
            {locale === 'ja' && <>
              <span className="font-sans text-[10px] font-normal text-stone-600 transition-colors group-hover:text-stone-700 sm:text-xs">略して{siteShortName}</span>
              <span className="text-xs text-stone-600 transition-colors group-hover:text-stone-700 sm:text-sm">で作成</span>
            </>}
          </Link>
        </div>

        {/* イベントヘッダー（PCでは下の回答フォームの中身と同じ左端に揃える） */}
        <div className="mb-1 min-w-0 lg:mx-6">
          <h1 className="event-title py-0.5 font-serif text-lg leading-6">{event.name}</h1>
          {event.description && (
            <p className="mt-1 max-w-2xl whitespace-pre-wrap break-words text-stone-700"><LinkifiedText text={event.description} /></p>
          )}
          <div id="answer-actions" className="mt-0.5 flex scroll-mt-4 flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={handleCopyUrl}
              className="hit-area inline-flex items-center gap-1.5 rounded-lg bg-white/50 px-2 py-0.5 text-xs text-stone-600 transition-colors hover:bg-rose-50 hover:text-rose-700"
            >
              {copied ? (
                <>{t("✓ コピーしました")}</>
              ) : (
                <>{path(`/e/${shareId}`)} ⧉</>
              )}
            </button>
            <button
              type="button"
              onClick={scrollToResponses}
              className="hit-area inline-flex items-center rounded-lg bg-white/50 px-2 py-0.5 text-xs text-stone-600 transition-colors hover:bg-rose-50 hover:text-rose-700"
            >{t("↓ みんなの回答へ")}</button>
            {keysReady && readEditToken('event', shareId) && (
              <button type="button" onClick={() => handleCopyEditUrl('event', shareId)}
                className="hit-area text-xs text-stone-600 hover:text-rose-700">
                {t("管理用URLをコピー")}
              </button>
            )}
          </div>
        </div>

        {/* 回答フォーム */}
        <form
          id="answer-form"
          onSubmit={handleSubmit}
          onDragOver={handleIcsDragOver}
          onDragLeave={handleIcsDragLeave}
          onDrop={handleIcsDrop}
          className={`mb-2 scroll-mt-4 -mx-4 rounded-2xl bg-white/70 px-1 py-2 shadow-sm backdrop-blur transition-shadow lg:mx-0 lg:px-6 ${
            hasVisiblePeerAnswers
              ? 'lg:w-fit lg:max-w-full'
              : 'lg:max-w-2xl'
          } ${isIcsDragOver ? 'ring-2 ring-rose-400' : ''}`}
        >
          <div className="mb-1 flex items-center justify-between">
            <h2 className="font-serif text-xl text-stone-700">
              {editingResponseId ? t("回答を編集") : t("回答する")}
            </h2>
            {editingResponseId && (
              <div className="flex items-center gap-3">
                {editingResponse && (
                  <button
                    type="button"
                    onClick={() => handleDeleteResponse(editingResponse)}
                    disabled={deletingResponseId === editingResponse.id}
                    className="text-sm text-stone-600 transition-colors hover:text-rose-700 disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    {deletingResponseId === editingResponse.id ? t("削除中...") : t("削除")}
                  </button>
                )}
                <button
                  type="button"
                  onClick={handleCancelEdit}
                  className="text-sm text-stone-600 transition-colors hover:text-rose-700"
                >{t("キャンセル")}</button>
              </div>
            )}
          </div>

          {editingResponseId && keysReady && readEditToken('response', editingResponseId) && (
            <button type="button" onClick={() => handleCopyEditUrl('response', editingResponseId)}
              className="hit-area mb-2 text-xs text-stone-600 hover:text-rose-700">
              {t("回答の編集用URLをコピー")}
            </button>
          )}
          {/* 名前 */}
          <div className="mb-1.5">
            <label className="mb-1 block text-sm font-medium text-stone-700">{t("お名前")}<span className="text-rose-700">*</span>
            </label>
            <input
              type="text"
              required
              maxLength={200}
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={t("例：山田")}
              className="w-full max-w-xs rounded-lg border border-stone-300 bg-white px-4 py-2 text-stone-800 placeholder-stone-500 focus:border-rose-300 focus:outline-none focus:ring-2 focus:ring-rose-100 disabled:bg-stone-50 disabled:text-stone-600"
            />
          </div>

          {/* .ics ファイルから日程を読み取り */}
          <div className="mb-2">
            <input
              ref={icsInputRef}
              type="file"
              accept=".ics,.zip"
              className="hidden"
              onChange={handleIcsUpload}
            />
            <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
              <button
                type="button"
                onClick={() => icsInputRef.current?.click()}
                disabled={icsStatus === 'loading'}
                className="flex items-center gap-2 rounded-full border border-stone-300 px-4 py-2 text-sm text-stone-700 transition-colors hover:border-rose-300 hover:bg-rose-50 hover:text-rose-800 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {icsStatus === 'loading' ? (
                  <>
                    <span className="animate-spin">⟳</span>{t("解析中...")}</>
                ) : (
                  <>
                    <svg className="h-4 w-4" viewBox="0 0 24 24" fill="currentColor">
                      <path d="M19 4h-1V2h-2v2H8V2H6v2H5C3.89 4 3 4.9 3 6v14c0 1.1.89 2 2 2h14c1.1 0 2-.9 2-2V6c0-1.1-.9-2-2-2zm0 16H5V9h14v11zM5 7V6h14v1H5z"/>
                    </svg>{t(".ics / zip から自動入力")}</>
                )}
              </button>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setIcsOptionsOpen((v) => !v)}
                  aria-expanded={icsOptionsOpen}
                  className="rounded-full border border-stone-300 px-3 py-1.5 text-xs text-stone-600 transition-colors hover:border-rose-200 hover:bg-rose-50 hover:text-rose-700"
                >{t("設定")}{icsOptionsOpen ? '▲' : '▼'}
                </button>
                <button
                  type="button"
                  onClick={() => setIcsGuideOpen((v) => !v)}
                  aria-expanded={icsGuideOpen}
                  className="hit-area shrink-0 whitespace-nowrap text-[11px] text-stone-600 underline hover:text-rose-700"
                >{t("書き出し方法を見る")}{icsGuideOpen ? '▲' : '▼'}
                </button>
              </div>
            </div>
            <p className="mt-1 hidden text-[11px] text-stone-600 sm:block">{t(".ics / zip ファイルはこの枠にドラッグ&ドロップしても読み込めます。")}</p>
            {!icsOptionsOpen && icsSummary && <p data-ics-summary className="mt-1 text-[11px] text-stone-600">{icsSummary}</p>}
            {icsOptionsOpen && (
              <div className="mt-1 rounded-xl border border-stone-300 bg-stone-50/70 px-3 py-2">
                {/* 記号の決め方。日程の時間に予定があるか、記号ごとに決めた時間が空いているか */}
                <div role="radiogroup" aria-label={t("記号の決め方")} className="space-y-2 text-xs text-stone-600">
                  <label className="hit-area flex w-fit cursor-pointer items-center gap-1.5">
                    <input
                      type="radio"
                      name="ics-mode"
                      checked={icsMode === 'busy'}
                      onChange={() => updateIcsSettings({ mode: 'busy' })}
                      className="h-3.5 w-3.5 accent-rose-700"
                    />{t("予定があるかないかで入れる")}</label>
                  {icsMode === 'busy' && (
                    <div className="ml-5 flex flex-wrap items-center gap-x-4 gap-y-2 leading-none">
                      <CalendarValuePicker
                        label={t("予定あり：")}
                        options={inputOptions}
                        value={icsBusyValue}
                        onChange={(value) => updateIcsSettings({ busyValue: value })}
                        setLabel={(value) => t("予定ありを{0}にする", value)}
                        clearLabel={t("予定ありの入力を解除する")}
                      />
                      <CalendarValuePicker
                        label={t("予定なし：")}
                        options={inputOptions}
                        value={icsFreeValue}
                        onChange={(value) => updateIcsSettings({ freeValue: value })}
                        setLabel={(value) => t("予定なしを{0}にする", value)}
                        clearLabel={t("予定なしの入力を解除する")}
                      />
                    </div>
                  )}
                  <label className="hit-area flex w-fit cursor-pointer items-center gap-1.5">
                    <input
                      type="radio"
                      name="ics-mode"
                      checked={icsMode === 'rules'}
                      onChange={() => updateIcsSettings({ mode: 'rules' })}
                      className="h-3.5 w-3.5 accent-rose-700"
                    />{t("時間で記号を決める")}</label>
                  {icsMode === 'rules' && (
                    <div data-ics-rules className="ml-5 space-y-1.5">
                      {/* 「その時間が [空いていたら|埋まっていたら]」のすぐ下に「その記号を入れます」と続ける */}
                      <div className="flex flex-wrap items-center gap-x-1 gap-y-1.5 leading-relaxed">
                        <span>{t("その時間が")}</span>
                        <div role="group" aria-label={t("空いていたらか、埋まっていたらか")} className="flex overflow-hidden rounded-full border border-stone-300">
                          {(['free', 'busy'] as const).map((when) => (
                            <button
                              key={when}
                              type="button"
                              onClick={() => updateIcsSettings({ ruleWhen: when })}
                              aria-pressed={icsRuleWhen === when}
                              className={`px-2.5 py-1 transition-colors ${when === 'busy' ? 'border-l border-stone-300 ' : ''}${
                                icsRuleWhen === when ? 'bg-rose-800 text-white' : 'text-stone-600 hover:bg-stone-50'
                              }`}
                            >{when === 'free' ? t("空いていたら") : t("埋まっていたら")}</button>
                          ))}
                        </div>
                      </div>
                      <p className="leading-relaxed">{t("その記号を入れます。上の記号から順に確かめます。")}</p>
                      <p className="leading-relaxed">{icsRuleExample()}</p>
                      {icsRuleOptions.map((opt) => {
                        const rule = icsRuleInputs[icsRuleWhen][opt.value] ?? emptyIcsRule
                        const isUsed = icsRules.some((item) => item.value === opt.value)
                        return (
                          <div key={opt.value} data-ics-rule={opt.value} role="group" aria-label={t("{0}にする時間", opt.value)} className="flex items-start gap-1.5">
                            <span
                              className={`mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-full border text-[11px] ${
                                isUsed ? opt.active : 'border-stone-300 text-stone-400'
                              }`}
                            >
                              {opt.value}
                            </span>
                            {/* 折り返しても記号の右にそろえる */}
                            <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                              <label className="hit-area flex items-center gap-1">
                                <input
                                  type="checkbox"
                                  checked={rule.allDay}
                                  onChange={(e) => updateIcsRule(opt.value, (current) => ({ ...current, allDay: e.target.checked }))}
                                  className="h-3.5 w-3.5 rounded border-stone-300 text-rose-800 focus:ring-rose-200"
                                />{t("終日")}</label>
                              {!rule.allDay && rule.ranges.map((range, index) => (
                                <span key={index} className="flex items-center gap-1">
                                  {index > 0 && <span>{t("か")}</span>}
                                  <input
                                    type="time"
                                    value={range.start}
                                    onChange={(e) => updateIcsRange(opt.value, index, { start: e.target.value })}
                                    aria-label={index === 0 ? t("{0}の開始時刻", opt.value) : t("{0}の2つ目の開始時刻", opt.value)}
                                    className="rounded-lg border border-stone-300 bg-white px-2 py-1 text-xs text-stone-800 focus:border-rose-300 focus:outline-none focus:ring-2 focus:ring-rose-100"
                                  />
                                  <span>〜</span>
                                  <input
                                    type="time"
                                    value={range.end}
                                    onChange={(e) => updateIcsRange(opt.value, index, { end: e.target.value })}
                                    aria-label={index === 0 ? t("{0}の終了時刻", opt.value) : t("{0}の2つ目の終了時刻", opt.value)}
                                    className="rounded-lg border border-stone-300 bg-white px-2 py-1 text-xs text-stone-800 focus:border-rose-300 focus:outline-none focus:ring-2 focus:ring-rose-100"
                                  />
                                  {index > 0 && (
                                    <button
                                      type="button"
                                      onClick={() => updateIcsRule(opt.value, (current) => ({ ...current, ranges: current.ranges.filter((_, i) => i !== index) }))}
                                      aria-label={t("{0}の2つ目の時間を消す", opt.value)}
                                      className="flex h-6 w-6 items-center justify-center rounded-full text-stone-500 transition-colors hover:bg-rose-50 hover:text-rose-700"
                                    >✕</button>
                                  )}
                                </span>
                              ))}
                              {!rule.allDay && rule.ranges.length < MAX_ICS_RULE_RANGES && (
                                <button
                                  type="button"
                                  onClick={() => updateIcsRule(opt.value, (current) => ({ ...current, ranges: [...current.ranges, emptyIcsRange] }))}
                                  className="hit-area rounded-full border border-stone-300 px-2 py-0.5 text-[11px] text-stone-600 transition-colors hover:border-rose-200 hover:bg-rose-50 hover:text-rose-700"
                                >{t("＋別の時間")}</button>
                              )}
                            </div>
                          </div>
                        )
                      })}
                      <div className="flex flex-wrap items-center pt-0.5 leading-none">
                        <CalendarValuePicker
                          label={icsRuleWhen === 'free' ? t("どれも空いていない日：") : t("どれも埋まっていない日：")}
                          options={inputOptions}
                          value={icsFallbackValue}
                          onChange={(value) => updateIcsSettings({ fallbackValues: { ...icsFallbackValues, [icsRuleWhen]: value } })}
                          setLabel={(value) => (icsRuleWhen === 'free' ? t("どれも空いていない日を{0}にする", value) : t("どれも埋まっていない日を{0}にする", value))}
                          clearLabel={icsRuleWhen === 'free' ? t("どれも空いていない日の入力を解除する") : t("どれも埋まっていない日の入力を解除する")}
                        />
                      </div>
                      <p className="leading-relaxed">{t("時間を2つ入れた記号は、どちらかが当てはまれば入れます。26時は 02:00 と入力します。")}</p>
                    </div>
                  )}
                </div>
                <p className="mt-2 text-xs leading-relaxed text-stone-600">{t("ファイルはこの端末の中だけで読み取り、送信も保存もしません。zip の中の誕生日カレンダーは自動で除きます。")}</p>
              </div>
            )}
            {icsGuideOpen && (
              <div className="mt-1 space-y-2 rounded-xl border border-stone-300 bg-stone-50 px-4 py-2 text-xs text-stone-700">
                <div>
                  <a href="https://calendar.google.com/calendar/u/0/r/settings/export" target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 rounded-full border border-rose-200 bg-white px-2.5 py-1 font-medium text-rose-700 underline-offset-2 transition-colors hover:bg-rose-50 hover:underline">{t("Google カレンダーを開く")}<span aria-hidden="true">↗</span>
                  </a>
                  <ol className="mt-1 list-decimal pl-4 space-y-0.5 text-stone-600">
                    <li>{t("開いたページで「エクスポート」をクリック")}</li>
                    <li>{t("ZIP がダウンロードされる")}</li>
                    <li>{t("その ZIP をそのままアップロード（誕生日カレンダーは自動で除外）")}</li>
                  </ol>
                </div>
                <div>
                  <a href="https://www.icloud.com/calendar" target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 rounded-full border border-rose-200 bg-white px-2.5 py-1 font-medium text-rose-700 underline-offset-2 transition-colors hover:bg-rose-50 hover:underline">{t("Apple カレンダー（iCloud）を開く")}<span aria-hidden="true">↗</span>
                  </a>
                  <ol className="mt-1 list-decimal pl-4 space-y-0.5 text-stone-600">
                    <li>{t("PC ブラウザで開く")}</li>
                    <li>{t("カレンダー名の横の共有マークから書き出し")}</li>
                    <li>{t("その .ics をアップロード")}</li>
                  </ol>
                </div>
                <div>
                  <a href="https://outlook.live.com/calendar/options/calendar/SharedCalendars" target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 rounded-full border border-rose-200 bg-white px-2.5 py-1 font-medium text-rose-700 underline-offset-2 transition-colors hover:bg-rose-50 hover:underline">{t("Outlook カレンダーを開く")}<span aria-hidden="true">↗</span>
                  </a>
                  <ol className="mt-1 list-decimal pl-4 space-y-0.5 text-stone-600">
                    <li>{t("Outlook の URL 先で .ics ファイルをダウンロード")}</li>
                    <li>{t("その .ics をアップロード")}</li>
                  </ol>
                </div>
              </div>
            )}
            {icsStatus === 'done' && (
              <p className="mt-2 rounded-lg bg-emerald-50 px-4 py-2 text-sm text-emerald-700">
                ✓ {icsMessage}
              </p>
            )}
            {icsStatus === 'error' && (
              <p className="mt-2 rounded-lg bg-amber-50 px-4 py-2 text-sm text-amber-700">
                {icsMessage}
              </p>
            )}
            {calendarFileCount > 0 && (
              <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-stone-600">
                {calendarFileCount > 1 && <span>{t("{0}つのファイルの予定を合わせて入れています。", calendarFileCount)}</span>}
                <button
                  type="button"
                  onClick={removeCalendars}
                  className="rounded-full border border-stone-300 px-3 py-1 text-xs text-stone-600 transition-colors hover:border-rose-200 hover:bg-rose-50 hover:text-rose-700"
                >{t("読み込んだカレンダーを外す")}</button>
              </div>
            )}
          </div>

          {/* 一括回答ボタン群 */}
          <div className="mb-2">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <button
                type="button"
                onClick={toggleBulkOpen}
                className={`rounded-full border px-3 py-1.5 text-sm transition-colors ${
                  bulkOpen
                    ? 'border-rose-400 bg-rose-50 text-rose-800'
                    : 'border-stone-300 text-stone-600 hover:border-rose-200 hover:text-rose-700'
                }`}
              >{t("📋 範囲で一括回答")}</button>
              <div className="flex items-center gap-1">
                <span className="text-xs text-stone-600">{t("全部これに揃える：")}</span>
                {inputOptions.map((opt) => {
                  const isActive = keepExistingAnswers
                    ? lastSetAllAnswers?.value === opt.value &&
                      lastSetAllAnswers.candidateIds.some((id) => answers[id] === opt.value)
                    : candidates.length > 0 && candidates.every((c) => answers[c.id] === opt.value)

                  return (
                    <button
                      key={opt.value}
                      type="button"
                      onClick={() => handleSetAllAnswers(opt.value)}
                      className={`h-8 w-8 rounded-full border-2 text-sm transition-all hover:scale-110 ${
                        isActive ? opt.active : opt.idle
                      }`}
                    >
                      {opt.value}
                    </button>
                    )
                  })}
              </div>
              <label className="hit-area flex items-center gap-1.5 text-xs text-stone-600">
                <input
                  type="checkbox"
                  checked={keepExistingAnswers}
                  onChange={(e) => {
                    setKeepExistingAnswers(e.target.checked)
                    setLastSetAllAnswers(null)
                  }}
                  className="h-3.5 w-3.5 rounded border-stone-300 text-rose-800 focus:ring-rose-200"
                />{t("入力済の行は変更しない")}</label>
            </div>
            <div className="mt-1 flex items-center gap-1">
              <button
                type="button"
                onClick={undoAnswerChange}
                disabled={answerPast.length === 0}
                className="rounded-full border border-stone-300 px-3 py-1.5 text-xs text-stone-700 transition-colors hover:border-rose-300 hover:bg-rose-50 hover:text-rose-800 disabled:cursor-not-allowed disabled:opacity-70"
              >{t("↶ 戻す")}</button>
              <button
                type="button"
                onClick={redoAnswerChange}
                disabled={answerFuture.length === 0}
                className="rounded-full border border-stone-300 px-3 py-1.5 text-xs text-stone-700 transition-colors hover:border-rose-300 hover:bg-rose-50 hover:text-rose-800 disabled:cursor-not-allowed disabled:opacity-70"
              >{t("↷ 進む")}</button>
            </div>

            {bulkOpen && (
              <div className="mt-1.5 rounded-xl border border-stone-300 bg-stone-50 px-4 py-2">
                <div className="mb-2 flex items-center justify-between">
                  <p className="text-xs font-medium text-stone-600">{t("日程範囲と回答を選択して「適用」")}</p>
                  <button
                    type="button"
                    onClick={() => setBulkOpen(false)}
                    className="hit-area text-xs text-stone-600 hover:text-stone-700"
                  >{t("閉じる")}</button>
                </div>
                {/* 日付範囲 */}
                <div className="mb-2 flex flex-wrap items-center gap-2">
                  <input
                    type="date"
                    value={bulkStart}
                    onChange={(e) => setBulkStart(e.target.value)}
                    className="rounded-lg border border-stone-300 bg-white px-3 py-2 text-sm text-stone-800 focus:border-rose-300 focus:outline-none focus:ring-2 focus:ring-rose-100"
                  />
                  <span className="text-stone-600">〜</span>
                  <input
                    type="date"
                    value={bulkEnd}
                    min={bulkStart}
                    onChange={(e) => setBulkEnd(e.target.value)}
                    className="rounded-lg border border-stone-300 bg-white px-3 py-2 text-sm text-stone-800 focus:border-rose-300 focus:outline-none focus:ring-2 focus:ring-rose-100"
                  />
                </div>
                {/* 曜日フィルター：選ぶと下の2つの「適用」がその曜日だけに絞られる */}
                <p className="mb-1 text-xs text-stone-600">{t("曜日で絞る(任意)")}</p>
                <div className="mb-2 flex flex-wrap items-center gap-1">
                  {DAYS.map((label, i) => {
                    const hasCandidateOnWeekday = candidates.some(
                      (c) => new Date(c.date + 'T00:00:00').getDay() === i
                    )
                    const isSelected = bulkWeekdays.has(i)
                    return (
                      <button
                        key={label}
                        type="button"
                        onClick={() => toggleBulkWeekday(i)}
                        disabled={!hasCandidateOnWeekday}
                        className={`flex h-6 w-6 items-center justify-center rounded-full border text-[11px] transition-colors disabled:cursor-not-allowed disabled:opacity-30 ${
                          isSelected
                            ? 'border-rose-400 bg-rose-700 font-bold text-white'
                            : i === 0
                            ? 'border-stone-300 text-rose-700 hover:border-rose-200 hover:bg-rose-50'
                            : i === 6
                            ? 'border-stone-300 text-blue-600 hover:border-blue-200 hover:bg-blue-50'
                            : 'border-stone-300 text-stone-600 hover:border-rose-200 hover:bg-rose-50 hover:text-rose-700'
                        }`}
                      >
                        {label}
                      </button>
                    )
                  })}
                  {bulkWeekdays.size > 0 && (
                    <button
                      type="button"
                      onClick={() => setBulkWeekdays(new Set())}
                      className="text-xs text-stone-600 underline hover:text-stone-700"
                    >{t("解除")}</button>
                  )}
                </div>
                {/* 回答選択 */}
                <div className="mb-2 flex gap-2">
                  {inputOptions.map((opt) => (
                    <button
                      key={opt.value}
                      type="button"
                      onClick={() => setBulkValue(opt.value)}
                      className={`h-8 w-8 rounded-full border-2 text-sm transition-all ${
                        bulkValue === opt.value ? opt.active : opt.idle
                      }`}
                    >
                      {opt.value}
                    </button>
                  ))}
                </div>
                <button
                  type="button"
                  onClick={applyBulkAnswer}
                  disabled={!bulkStart || !bulkEnd || bulkStart > bulkEnd}
                  className="rounded-full bg-rose-800 px-4 py-1.5 text-sm text-white transition-colors hover:bg-rose-900 disabled:cursor-not-allowed disabled:opacity-70"
                >{t("適用")}</button>
                {bulkMessage && <p role="status" className="mt-1 text-xs text-stone-700">{bulkMessage}</p>}
                {hasTimedCandidates && (
                  <div data-time-window className="mt-2 border-t border-stone-300 pt-1.5">
                    <p className="mb-1.5 text-xs font-medium text-stone-600">{t("時間で一括回答")}</p>
                    {/* 「19:00〜23:00 に かぶる日程 を ✕ にする」と1行で読めるように並べる。カレンダーは使わず、日程の時間と比べる */}
                    <div className="mb-2 flex flex-wrap items-center gap-x-1.5 gap-y-2 text-sm text-stone-700">
                      <input
                        type="time"
                        value={bulkTimeStart}
                        onChange={(e) => setBulkTimeStart(e.target.value)}
                        aria-label={t("時間の開始")}
                        className="rounded-lg border border-stone-300 bg-white px-2 py-1.5 text-sm text-stone-800 focus:border-rose-300 focus:outline-none focus:ring-2 focus:ring-rose-100"
                      />
                      <span className="text-stone-600">〜</span>
                      <input
                        type="time"
                        value={bulkTimeEnd}
                        onChange={(e) => setBulkTimeEnd(e.target.value)}
                        aria-label={t("時間の終了")}
                        className="rounded-lg border border-stone-300 bg-white px-2 py-1.5 text-sm text-stone-800 focus:border-rose-300 focus:outline-none focus:ring-2 focus:ring-rose-100"
                      />
                      <span>{t("に")}</span>
                      <div role="group" aria-label={t("時間にかぶる日程か、かぶらない日程か")} className="flex overflow-hidden rounded-full border border-stone-300 text-xs">
                        {(['overlap', 'apart'] as const).map((when) => (
                          <button
                            key={when}
                            type="button"
                            onClick={() => changeBulkTimeWhen(when)}
                            aria-pressed={bulkTimeWhen === when}
                            className={`px-2.5 py-1.5 transition-colors ${when === 'apart' ? 'border-l border-stone-300 ' : ''}${
                              bulkTimeWhen === when ? 'bg-rose-800 text-white' : 'text-stone-600 hover:bg-stone-50'
                            }`}
                          >{when === 'overlap' ? t("かぶる日程") : t("かぶらない日程")}</button>
                        ))}
                      </div>
                      <span>{t("を")}</span>
                      {/* 「にする」が記号から離れて次の行に落ちないよう、記号とまとめる */}
                      <div className="flex items-center gap-1">
                        {inputOptions.map((opt) => (
                          <button
                            key={opt.value}
                            type="button"
                            onClick={() => setBulkTimeValue(opt.value)}
                            aria-label={bulkTimeWhen === 'overlap' ? t("かぶる日程を{0}にする", opt.value) : t("かぶらない日程を{0}にする", opt.value)}
                            aria-pressed={bulkTimeValue === opt.value}
                            className={`h-8 w-8 rounded-full border-2 text-sm transition-all ${
                              bulkTimeValue === opt.value ? opt.active : opt.idle
                            }`}
                          >
                            {opt.value}
                          </button>
                        ))}
                        <span className="ml-0.5">{t("にする")}</span>
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={applyBulkTimeAnswer}
                      disabled={
                        !bulkStart ||
                        !bulkEnd ||
                        bulkStart > bulkEnd ||
                        !bulkTimeStart ||
                        !bulkTimeEnd ||
                        bulkTimeStart === bulkTimeEnd
                      }
                      className="rounded-full bg-rose-800 px-4 py-1.5 text-sm text-white transition-colors hover:bg-rose-900 disabled:cursor-not-allowed disabled:opacity-70"
                    >{t("適用")}</button>
                    {bulkTimeMessage && <p role="status" className="mt-1 text-xs text-stone-700">{bulkTimeMessage}</p>}
                    <p className="mt-1 text-xs text-stone-600">{t("対象は上の日付範囲・曜日です。時間のない日程は変えません。")}</p>
                  </div>
                )}
              </div>
            )}
          </div>

          {/* 候補日ごとの回答。見出しと切替は横スクロールさせず、回答列だけを動かす。 */}
          <div className="mb-1">
            <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
              <div className="text-sm font-medium text-stone-700">{t("各日程への出欠")}<span className="text-rose-700">*</span>
              </div>
              {peerResponses.length > 0 && (
                <button
                  type="button"
                  onClick={() => setShowPeerAnswers((value) => !value)}
                  className={`hit-area rounded-full border px-2 py-0.5 text-[11px] transition-colors ${
                    hasVisiblePeerAnswers
                      ? 'border-rose-400 bg-rose-50 text-rose-800'
                      : 'border-stone-300 text-stone-600 hover:border-rose-200 hover:text-rose-700'
                  }`}
                >
                  {hasVisiblePeerAnswers
                    ? t("✓ 他の人の回答を横に表示")
                    : t("他の人の回答を横に表示")}
                </button>
              )}
              <button
                type="button"
                onClick={() => setShowMemos((value) => !value)}
                aria-pressed={showMemos}
                className={`hit-area rounded-full border px-2 py-0.5 text-[11px] transition-colors ${
                  showMemos
                    ? 'border-rose-400 bg-rose-50 text-rose-800'
                    : 'border-stone-300 text-stone-600 hover:border-rose-200 hover:text-rose-700'
                }`}
              >
                {showMemos ? t("✓ メモ") : memoCount > 0 ? t("✎ メモ（{0}件）", memoCount) : t("✎ メモ")}
              </button>
            </div>
            <p className="mt-0.5 text-[10px] leading-tight text-stone-600">{t("長押し・ドラッグでまとめて入力できます")}</p>
          </div>
          <div className="mb-2 flex min-w-0 overflow-hidden">
            {/* 日付と自分の回答は、他の人の回答とは別の固定領域に置く。 */}
            <div
              className={`relative z-10 grid shrink-0 gap-y-0.5 ${
                hasVisiblePeerAnswers
                  ? 'grid-cols-[max-content_max-content]'
                  : 'w-full grid-cols-[max-content_minmax(0,1fr)]'
              }`}
            >
              {hasVisiblePeerAnswers && (
                <div className="col-span-2 grid h-12 grid-cols-subgrid items-end">
                  <div />
                  <div className="pr-2 pb-0.5 text-[10px] text-stone-600">{t("あなた")}</div>
                </div>
              )}
              {candidates.map((c, index) => (
                <div
                  key={c.id}
                  data-answer-row-id={c.id}
                  className={`col-span-2 grid h-9 grid-cols-subgrid items-center rounded-l-md ${
                    index % 2 === 1 ? 'bg-stone-500/20' : ''
                  }`}
                >
                  <div className="answer-date-label whitespace-nowrap pr-2">
                    <span className="whitespace-nowrap font-serif text-sm text-stone-700">{formatDate(c.date)}</span>
                    {c.time_label && (
                      <>
                        {' '}
                        <span className="whitespace-nowrap text-xs text-stone-600">{c.time_label}</span>
                      </>
                    )}
                  </div>
                  <div className="answer-inputs flex items-center gap-1.5 pr-2">
                    {inputOptions.map((opt) => (
                      <button
                        key={opt.value}
                        type="button"
                        data-answer-candidate-id={c.id}
                        data-answer-value={opt.value}
                        onPointerDown={(e) => handleAnswerPaintStart(e, c.id, opt.value)}
                        onPointerMove={handleAnswerPaintMove}
                        onPointerUp={handleAnswerPaintEnd}
                        onPointerCancel={handleAnswerPaintEnd}
                        onTouchStart={(e) => handleAnswerTouchStart(e, c.id, opt.value)}
                        onTouchEnd={handleAnswerTouchEnd}
                        onTouchCancel={handleAnswerTouchEnd}
                        onClick={() => {
                          if (suppressNextAnswerClickRef.current) {
                            suppressNextAnswerClickRef.current = false
                            return
                          }
                          handleAnswerChange(c.id, opt.value)
                        }}
                        className={`h-8 w-8 shrink-0 select-none rounded-full border-2 text-sm transition-all ${
                          answers[c.id] === opt.value ? opt.active : opt.idle
                        }`}
                      >
                        {opt.value}
                      </button>
                    ))}
                    {showMemos && (answers[c.id] ?? '-') === '-' && (
                      <input
                        type="text"
                        value={detailNotes[c.id] ?? ''}
                        onChange={(e) => changeDetailNote(c.id, e.target.value)}
                        placeholder={t("メモ(任意)")}
                        className={`min-w-0 rounded-lg border border-blue-100 bg-blue-50/50 px-1.5 py-1 text-xs text-stone-700 placeholder-stone-500 focus:border-blue-300 focus:outline-none focus:ring-2 focus:ring-blue-100 ${
                          hasVisiblePeerAnswers ? 'w-12 sm:w-32' : 'w-0 flex-1'
                        }`}
                      />
                    )}
                  </div>
                </div>
              ))}
            </div>

            {hasVisiblePeerAnswers && (
              <div
                ref={answerScrollRef}
                tabIndex={0}
                role="region"
                aria-label={t("他の人の回答")}
                className="min-w-0 flex-1 overflow-x-auto overscroll-x-contain"
              >
                <div
                  className="grid w-max gap-y-0.5"
                  style={{ gridTemplateColumns: `repeat(${peerResponses.length}, fit-content(6rem))` }}
                >
                  <div className="col-span-full grid h-12 grid-cols-subgrid items-end">
                    {peerResponses.map((response) => (
                      <div
                        key={response.id}
                        className="flex min-w-5 max-w-36 items-end justify-center self-stretch border-l border-stone-500/50 px-0.5 pb-0.5"
                      >
                        <div
                          className="line-clamp-3 overflow-hidden break-all text-center text-[11px] leading-tight text-stone-600"
                          title={response.name}
                        >
                          {response.name}
                        </div>
                      </div>
                    ))}
                  </div>
                  {candidates.map((c, index) => (
                    <div
                      key={c.id}
                      className={`col-span-full grid h-9 grid-cols-subgrid items-center rounded-r-md ${
                        index % 2 === 1 ? 'bg-stone-500/20' : ''
                      }`}
                    >
                      {peerResponses.map((response) => {
                        const answer = answerByResponseAndCandidate.get(`${response.id}:${c.id}`)
                        return (
                          <div
                            key={response.id}
                            className="flex min-w-5 items-center justify-center self-stretch border-l border-stone-500/50 px-0.5 text-sm leading-tight"
                          >
                            <span className={answerColor(answer?.value)}>
                              {answer?.value ?? '−'}
                            </span>
                          </div>
                        )
                      })}
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>

          {/* 共通メモ：常時表示 */}
          <div className="mb-2">
            <input
              type="text"
              value={sharedNote}
              onChange={(e) => setSharedNote(e.target.value)}
              placeholder={t("全体へのメモ(任意)")}
              className="w-full rounded-lg border border-stone-300 bg-white px-4 py-2 text-sm text-stone-700 placeholder-stone-500 focus:border-rose-300 focus:outline-none focus:ring-2 focus:ring-rose-100"
            />
          </div>

          <div id="answer-submit-area">
            {/* エラー・成功メッセージ */}
            {error && (
              <p className="mb-2 rounded-lg bg-red-50 px-4 py-2 text-sm text-red-600">
                {error}
              </p>
            )}
            {submitSuccess && (
              <p className="mb-2 rounded-lg bg-emerald-50 px-4 py-2 text-sm text-emerald-700">
                {submitSuccess === 'updated' ? t("回答を更新しました！") : t("回答を送信しました！ありがとうございます。")}
              </p>
            )}

            <button
              type="submit"
              disabled={isSubmitting || Boolean(deletingResponseId)}
              className="w-full rounded-full bg-rose-800 py-2.5 text-base font-medium text-white shadow transition-all hover:bg-rose-900 active:scale-95 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {isSubmitting ? t("送信中...") : editingResponseId ? t("回答を更新") : t("回答を送信")}
            </button>
          </div>
        </form>

        {/* 集計テーブル */}
        <div
          id="responses-section"
          className="scroll-mt-4 -mx-4 rounded-2xl bg-white/70 px-1 py-2 shadow-sm backdrop-blur lg:mx-0 lg:w-fit lg:max-w-full lg:px-6"
        >
          {/* 「回答へ」は見出しの隣。表示の切り替えはスマホでも1行に収まる大きさにし、入りきらない幅だけ横に流す。640px以上は見出しの横で折り返す */}
          <div className="mb-2 flex flex-col items-start gap-1.5 sm:flex-row sm:items-center sm:gap-x-3">
            <div className="flex shrink-0 items-center gap-2">
              <h2 className="shrink-0 font-serif text-xl text-stone-700">{t("みんなの回答")}</h2>
              <button
                type="button"
                onClick={scrollToAnswerForm}
                className="hit-area inline-flex shrink-0 items-center rounded-lg bg-white/50 px-2 py-0.5 text-xs text-stone-600 transition-colors hover:bg-rose-50 hover:text-rose-700"
              >{t("↑ 回答へ")}</button>
            </div>
            {hasResponses && (
              <div className="results-controls -mx-1 flex w-full shrink-0 items-center gap-0.5 overflow-x-auto px-1 pb-1 sm:mx-0 sm:w-auto sm:min-w-0 sm:shrink sm:flex-wrap sm:gap-2 sm:overflow-visible sm:pb-0">
                <label className="flex shrink-0 cursor-pointer items-center gap-0.5 whitespace-nowrap rounded-full border border-stone-300 px-[3px] py-1 text-[11px] text-stone-600 transition-colors hover:border-rose-200 hover:bg-rose-50 hover:text-rose-700 sm:gap-1.5 sm:px-3 sm:py-1.5 sm:text-xs">
                  <input
                    type="checkbox"
                    checked={showAnswerCounts}
                    onChange={(e) => updateTablePrefs({ counts: e.target.checked })}
                    className="h-[11px] w-[11px] accent-rose-700 sm:h-3.5 sm:w-3.5"
                  />{t("集計")}</label>
                <label className="flex shrink-0 cursor-pointer items-center gap-0.5 whitespace-nowrap rounded-full border border-stone-300 px-[3px] py-1 text-[11px] text-stone-600 transition-colors hover:border-rose-200 hover:bg-rose-50 hover:text-rose-700 sm:gap-1.5 sm:px-3 sm:py-1.5 sm:text-xs">
                  <input
                    type="checkbox"
                    checked={stickyHeadColumn}
                    onChange={(e) => updateTablePrefs({ sticky: e.target.checked })}
                    className="h-[11px] w-[11px] accent-rose-700 sm:h-3.5 sm:w-3.5"
                  />{t("見出し固定")}</label>
                <div className="flex shrink-0 overflow-hidden rounded-full border border-stone-300">
                  <button
                    type="button"
                    onClick={() => updateTablePrefs({ layout: 'h' })}
                    title={t("横向き表示")}
                    className={`px-[3px] py-1 text-[11px] transition-colors sm:px-3 sm:py-1.5 sm:text-xs ${
                      tableLayout === 'h'
                        ? 'bg-rose-800 text-white'
                        : 'text-stone-600 hover:bg-stone-50'
                    }`}
                  >{t("╠═╣ 横")}</button>
                  <button
                    type="button"
                    onClick={() => updateTablePrefs({ layout: 'v' })}
                    title={t("縦向き表示")}
                    className={`border-l border-stone-300 px-[3px] py-1 text-[11px] transition-colors sm:px-3 sm:py-1.5 sm:text-xs ${
                      tableLayout === 'v'
                        ? 'bg-rose-800 text-white'
                        : 'text-stone-600 hover:bg-stone-50'
                    }`}
                  >{t("縦 ╦")}</button>
                </div>
                <div role="group" aria-label={t("全体メモの表示位置")} className="flex shrink-0 items-center gap-0.5 text-[11px] text-stone-600 sm:gap-1 sm:text-xs">
                  <span>{t("全体メモ")}</span>
                  <div className="flex overflow-hidden rounded-full border border-stone-300">
                    <button
                      type="button"
                      aria-pressed={notePosition === 'name'}
                      onClick={() => updateTablePrefs({ notes: 'name' })}
                      className={`whitespace-nowrap px-[3px] py-1 transition-colors sm:px-2 sm:py-1.5 ${notePosition === 'name' ? 'bg-rose-800 text-white' : 'hover:bg-stone-50'}`}
                    >{t("名前の下")}</button>
                    <button
                      type="button"
                      aria-pressed={notePosition === 'bottom'}
                      onClick={() => updateTablePrefs({ notes: 'bottom' })}
                      className={`whitespace-nowrap border-l border-stone-300 px-[3px] py-1 transition-colors sm:px-2 sm:py-1.5 ${notePosition === 'bottom' ? 'bg-rose-800 text-white' : 'hover:bg-stone-50'}`}
                    >{t("表の下")}</button>
                  </div>
                </div>
              </div>
            )}
          </div>

          {/* On PC the card fits the table. The details may widen it up to a readable line length, so a narrow table (or no answers yet) does not squeeze them into a thin column. The table keeps its own width. */}
          <div className="response-event-details mb-1.5 min-w-0 max-w-2xl [overflow-wrap:anywhere]">
            <h3 className="event-title font-serif text-base leading-5">{event.name}</h3>
            {event.description?.trim() && (
              <p className="mt-1 whitespace-pre-wrap text-sm leading-relaxed text-stone-700"><LinkifiedText text={event.description} /></p>
            )}
          </div>

          {responsesError && (
            <p className="mb-3 rounded-lg bg-amber-50 px-4 py-2 text-sm text-amber-700">
              {responsesError}
            </p>
          )}

          {isLoadingResponses && !hasResponses ? (
            <p className="text-sm text-stone-600">{t("回答一覧を読み込み中...")}</p>
          ) : !hasResponses ? (
            <p className="text-sm text-stone-600">{t("まだ回答がありません。")}</p>
          ) : tableLayout === 'h' ? (

            /* ── 横向きテーブル：行=回答者、列=候補日 ── */
            <div className="relative isolate overflow-x-auto overflow-y-hidden">
              <table className="response-results-table w-max text-center text-sm leading-tight">
                <thead>
                  <tr>
                    <th className={`${stickyHeadClass('z-20')}w-40 min-w-40 max-w-40 pb-1 pr-3 text-left text-xs font-normal text-stone-600`}>{t("名前")}</th>
                    {candidates.map((c) => (
                      <th
                        key={c.id}
                        className={`border-l border-stone-500/50 px-1.5 pb-1 font-normal text-stone-600 whitespace-nowrap ${bestCandidateIds.has(c.id) ? 'response-best-candidate' : ''}`}
                      >
                        <div className="font-serif text-sm">{formatDate(c.date)}</div>
                        {c.time_label && (
                          <div className="text-xs text-stone-600 whitespace-nowrap">{c.time_label}</div>
                        )}
                      </th>
                    ))}
                    <th className="border-l border-stone-500/50 pb-1"></th>
                  </tr>
                </thead>
                <tbody>
                  {showAnswerCounts && countOptions.map((option, index) => (
                    <tr
                      key={`count-${option.value}`}
                      className={`border-t border-stone-300 ${
                        index % 2 === 1 ? 'bg-stone-500/20' : ''
                      }`}
                    >
                      <th className={`${stickyHeadClass('z-10')}w-40 min-w-40 max-w-40 py-0 pr-3 text-left font-normal`}>
                        <span className={answerColor(option.value)}>{option.value}</span>
                      </th>
                      {candidates.map((candidate) => {
                        const count = answerCountsByCandidate.get(candidate.id)?.[option.value] ?? 0
                        const isBest = bestCandidateIds.has(candidate.id) && count > 0 && (option.value === '◎' || option.value === '○')
                        return (
                          <td
                            key={candidate.id}
                            title={t("{0}：{1}人", option.value, count)}
                            className={`border-l border-stone-500/50 px-1.5 py-0 ${isBest ? 'response-best-candidate response-best-count' : 'font-medium text-stone-700'}`}
                          >
                            {count || ''}
                          </td>
                        )
                      })}
                      <td className="border-l border-stone-500/50 py-0"></td>
                    </tr>
                  ))}
                  {responseRows.map((r, index) => (
                    <tr
                      key={r.id}
                      className={`border-stone-300 even:bg-stone-500/20 ${
                        index === 0 && showAnswerCounts ? 'border-t-2' : 'border-t'
                      }`}
                    >
                      <td className={`${stickyHeadClass('z-10')}w-40 min-w-40 max-w-40 py-0 pr-3 text-left text-stone-700`}>
                        <div className="[overflow-wrap:anywhere]">{r.name}</div>
                        {notePosition === 'name' && r.note?.trim() && (
                          <div className="response-general-note whitespace-pre-wrap [overflow-wrap:anywhere] text-xs text-stone-600">{r.note.trim()}</div>
                        )}
                      </td>
                      {candidates.map((c) => {
                        const answer = answerByResponseAndCandidate.get(`${r.id}:${c.id}`)
                        return (
                          <td
                            key={c.id}
                            className="border-l border-stone-500/50 px-1.5 py-0"
                          >
                            <span className={answerColor(answer?.value)}>
                              {answer?.value ?? '−'}
                            </span>
                            {answer?.value === '-' && answer.note?.trim() && (
                              <p className="mx-auto max-w-48 [overflow-wrap:anywhere] text-xs text-stone-600">{answer.note.trim()}</p>
                            )}
                          </td>
                        )
                      })}
                      <td className="border-l border-stone-500/50 py-0">
                        <button
                          type="button"
                          hidden={!canEditResponse(r)}
                          onClick={() => handleEdit(r)}
                          className="hit-area text-xs text-stone-500 transition-colors hover:text-rose-700"
                        >{t("編集")}</button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

          ) : (

            /* ── 縦向きテーブル：行=候補日、列=回答者 ── */
            <div className="relative isolate overflow-x-auto overflow-y-hidden">
              <table ref={resultsTableRef} className="response-results-table w-max text-center text-sm leading-tight">
                <thead>
                  <tr>
                    <th className={`${stickyHeadClass('z-20')}pb-1 pr-0.5 text-left text-xs font-normal text-stone-600`}>{t("候補日")}</th>
                    {showAnswerCounts && countOptions.map((option) => (
                      <th
                        key={`count-heading-${option.value}`}
                        title={t("{0}の人数", option.value)}
                        className={`min-w-7 border-l border-stone-500/50 px-1 pb-1 font-normal ${answerColor(option.value)}`}
                      >
                        {option.value}
                      </th>
                    ))}
                    {responseRows.map((r) => (
                      <th key={r.id} className="border-l border-stone-500/50 px-0 pb-1 font-normal text-stone-600">
                        <div className="response-name mx-auto w-max max-w-44 text-center [overflow-wrap:anywhere]">{r.name}</div>
                        {notePosition === 'name' && r.note?.trim() && (
                          <div className="response-general-note mx-auto max-w-44 whitespace-pre-wrap [overflow-wrap:anywhere] text-xs font-normal text-stone-600">{r.note.trim()}</div>
                        )}
                        <button
                          type="button"
                          hidden={!canEditResponse(r)}
                          onClick={() => handleEdit(r)}
                          className="hit-area text-xs font-normal text-stone-500 transition-colors hover:text-rose-700"
                        >{t("編集")}</button>
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {candidates.map((c) => (
                    <tr key={c.id} className="border-t border-stone-300 even:bg-stone-500/20">
                      <td className={`${stickyHeadClass('z-10')}py-0 pr-0.5 text-left whitespace-nowrap ${bestCandidateIds.has(c.id) ? 'response-best-candidate' : ''}`}>
                        <span className="font-serif text-stone-700">
                          {formatDate(c.date)}
                        </span>
                        {c.time_label && (
                          <span className="ml-1 text-xs text-stone-600 whitespace-nowrap">{c.time_label}</span>
                        )}
                      </td>
                      {showAnswerCounts && countOptions.map((option) => {
                        const count = answerCountsByCandidate.get(c.id)?.[option.value] ?? 0
                        const isBest = bestCandidateIds.has(c.id) && count > 0 && (option.value === '◎' || option.value === '○')
                        return (
                          <td
                            key={`count-${option.value}`}
                            title={t("{0}：{1}人", option.value, count)}
                            className={`min-w-7 border-l border-stone-500/50 px-1 py-0 ${isBest ? 'response-best-candidate response-best-count' : 'font-medium text-stone-700'}`}
                          >
                            {count || ''}
                          </td>
                        )
                      })}
                      {responseRows.map((r) => {
                        const answer = answerByResponseAndCandidate.get(`${r.id}:${c.id}`)
                        return (
                          <td key={r.id} className="border-l border-stone-500/50 px-0 py-0">
                            <span className={answerColor(answer?.value)}>
                              {answer?.value ?? '−'}
                            </span>
                            {answer?.value === '-' && answer.note?.trim() && (
                              <p className="mx-auto max-w-48 [overflow-wrap:anywhere] text-xs text-stone-600">{answer.note.trim()}</p>
                            )}
                          </td>
                        )
                      })}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

          )}
          {notePosition === 'bottom' && responsesWithNotes.length > 0 && (
            <section aria-labelledby="response-notes-heading" className="response-general-notes mt-1.5 min-w-0 [contain:inline-size] [overflow-wrap:anywhere]">
              <h3 id="response-notes-heading" className="text-xs font-medium text-stone-700">{t("全体メモ")}</h3>
              <ul className="max-w-2xl list-disc pl-4 text-xs leading-relaxed text-stone-600">
                {responsesWithNotes.map(response => (
                  <li key={response.id} className="whitespace-pre-wrap">
                    <span className="font-medium text-stone-700">{response.name}</span>{': '}{response.note?.trim()}
                  </li>
                ))}
              </ul>
            </section>
          )}
        </div>

        {/* 日時はサーバー(UTC)とブラウザ(現地時間)で食い違うため、マウント後に描画する */}
        {infoMounted && (
          <div className="mt-2 rounded-2xl bg-white/50 px-4 py-2 text-[11px] leading-relaxed text-stone-600">
            <p className="mb-1 font-medium text-stone-700">{t("【このページについての情報】")}</p>
            <p>{t("ページ表示日時：")}{formatDateTime(viewedAt)}</p>
            <p>{t("作成日時：")}{formatDateTime(event.created_at)}</p>
            <p>{t("最終更新日時：")}{formatDateTime(lastUpdatedAt)}</p>
            {localUpdatedAt && (
              <p>{t("この端末からの最終更新日時：")}{formatDateTime(localUpdatedAt)}</p>
            )}
            <p>{t("回答人数：")}{responseRows.length}{t("人")}</p>
          </div>
        )}

        <p className="footer-links mt-2 text-center text-[11px] text-stone-600">
          <Link href={path("/terms")} className="underline-offset-2 transition-colors hover:text-rose-700 hover:underline">{t("利用規約")}</Link>
          <span className="mx-2">·</span>
          <Link href={path("/privacy")} className="underline-offset-2 transition-colors hover:text-rose-700 hover:underline">{t("プライバシーポリシー")}</Link>
          <span className="mx-2">·</span>
          <Link href={path("/history")} className="underline-offset-2 transition-colors hover:text-rose-700 hover:underline">{t("ページ表示履歴")}</Link>
          <span className="mx-2">·</span>
          <Link href={path("/contact")} className="underline-offset-2 transition-colors hover:text-rose-700 hover:underline">{t("お問い合わせ")}</Link>
          <span className="mx-2">·</span>
          <a
            href="https://www.amazon.jp/hz/wishlist/ls/5B63O13XSOQ4?ref_=wl_share"
            target="_blank"
            rel="noopener noreferrer"
            title={t("Amazon のほしい物リストが開きます")}
            className="underline-offset-2 transition-colors hover:text-rose-700 hover:underline"
          >{t("支援")}<span aria-hidden="true">↗</span>
          </a>
          <span className="mx-1">·</span>
          <LanguageSwitch />
        </p>
        <p className="site-secondary-links mt-1 text-center text-[11px] text-stone-600">
          <Link href={path("/updates")} className="underline underline-offset-2 transition-colors hover:text-rose-700">{t("更新履歴")}</Link>
          <span className="mx-1">·</span>
          <ServiceShareLink locale={locale} />
        </p>
      </div>
    </div>
  )
}
