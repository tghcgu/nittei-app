import { expect, test, type APIRequestContext, type Page } from '@playwright/test'
import { getI18n } from '../lib/i18n'

const api = 'http://127.0.0.1:54329/rest/v1'

async function seed(request: APIRequestContext, shareId: string) {
  const [event] = await (await request.post(`${api}/events`, {
    data: { share_id: shareId, name: 'Notes', answer_choices: '◎○△✕' },
  })).json()
  const candidates: { id: string }[] = await (await request.post(`${api}/candidates`, {
    data: [0, 1, 2].map(index => ({ event_id: event.id, date: `2026-12-0${index + 1}`, time_label: '21:00', sort_order: index })),
  })).json()
  return { event, ids: candidates.map(candidate => candidate.id) }
}

const selected = (page: Page, ids: string[]) => page.evaluate(candidateIds => candidateIds.map(id =>
  [...document.querySelectorAll(`[data-answer-candidate-id="${id}"]`)]
    .find(button => button.classList.contains('font-bold'))?.getAttribute('data-answer-value') ?? null), ids)

for (const locale of ['ja', 'en'] as const) {
  test(`${locale}: answering offers no −; a date left blank takes an optional note`, async ({ page, request }) => {
    const { t, path } = getI18n(locale)
    const { event, ids } = await seed(request, `no-dash-input-${locale}`)
    await page.goto(path('/e/no-dash-input-' + locale))
    const form = page.locator('#answer-form')
    const row = (index: number) => page.locator(`[data-answer-row-id="${ids[index]}"]`)
    const pen = (index: number) => row(index).getByRole('button', { name: t('メモを書く'), exact: true })
    const note = (index: number) => row(index).getByPlaceholder(t('メモ(任意)'), { exact: true })

    // no − anywhere a symbol is picked: the rows, "set all", the date range and the calendar settings
    await form.getByRole('button', { name: t('📋 範囲で一括回答'), exact: true }).click()
    await form.getByRole('button', { name: `${t('設定')}▼`, exact: true }).click()
    await expect(form.locator('[data-answer-value="-"]')).toHaveCount(0)
    await expect(form.locator('button', { hasText: /^[-−]$/ })).toHaveCount(0)
    for (const index of [0, 1, 2]) await expect(pen(index)).toBeVisible()

    // a symbol hides the pen; tapping it again leaves the date blank and brings the pen back
    const circle = page.locator(`[data-answer-candidate-id="${ids[0]}"][data-answer-value="○"]`)
    await circle.click()
    await expect(pen(0)).toHaveCount(0)
    await circle.click()
    await expect(pen(0)).toBeVisible()

    // the pen opens a focused note field, and leaving it empty puts the pen back
    await pen(0).click()
    await expect(note(0)).toBeFocused()
    await note(0).blur()
    await expect(note(0)).toHaveCount(0)
    await expect(pen(0)).toBeVisible()

    // a written note counts as an answer, so "set all" with "keep existing" leaves that date alone
    await pen(1).click()
    await note(1).fill('Evening')
    await expect(page.getByRole('checkbox', { name: t('入力済の行は変更しない'), exact: true })).toBeChecked()
    await page.getByText(t('全部これに揃える：'), { exact: true }).locator('..').getByRole('button', { name: '○', exact: true }).click()
    expect(await selected(page, ids)).toEqual(['○', null, '○'])
    await expect(note(1)).toHaveValue('Evening')

    // blank dates are saved as −; the note travels with its date
    await page.getByPlaceholder(t('例：山田'), { exact: true }).fill('New')
    await page.getByRole('button', { name: t('回答を送信'), exact: true }).click()
    await expect(page.locator('table')).toContainText('Evening')
    const [response] = await (await request.get(`${api}/responses?event_id=eq.${event.id}&select=*,answers(*)`)).json()
    const saved = Object.fromEntries(response.answers.map((answer: { candidate_id: string, value: string, note: string | null }) => [answer.candidate_id, [answer.value, answer.note]]))
    expect(ids.map(id => saved[id])).toEqual([['○', null], ['-', 'Evening'], ['○', null]])
  })

  test(`${locale}: editing reads a bare − as blank and keeps a − with a note`, async ({ page, request }) => {
    const { t, path } = getI18n(locale)
    const { event, ids } = await seed(request, `no-dash-edit-${locale}`)
    const [old] = await (await request.post(`${api}/responses`, { data: { event_id: event.id, name: 'Old' } })).json()
    expect((await request.post(`${api}/answers`, { data: [
      { response_id: old.id, candidate_id: ids[0], value: '○' },
      { response_id: old.id, candidate_id: ids[1], value: '-' },
      { response_id: old.id, candidate_id: ids[2], value: '-', note: 'Late' },
    ] })).ok()).toBe(true)
    await page.goto(path('/e/no-dash-edit-' + locale))
    await page.getByRole('button', { name: t('編集'), exact: true }).first().click()
    const row = (index: number) => page.locator(`[data-answer-row-id="${ids[index]}"]`)
    await expect(row(1).getByRole('button', { name: t('メモを書く'), exact: true })).toBeVisible()
    await expect(row(2).getByPlaceholder(t('メモ(任意)'), { exact: true })).toHaveValue('Late')
    expect(await selected(page, ids)).toEqual(['○', null, null])

    // "set all" fills the bare − but keeps the symbol and the noted date
    await page.getByText(t('全部これに揃える：'), { exact: true }).locator('..').getByRole('button', { name: '△', exact: true }).click()
    expect(await selected(page, ids)).toEqual(['○', '△', null])
    await expect(row(2).getByPlaceholder(t('メモ(任意)'), { exact: true })).toHaveValue('Late')
  })
}
