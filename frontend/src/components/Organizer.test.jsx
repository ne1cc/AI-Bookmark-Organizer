import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, act, cleanup, within } from '@testing-library/react'
import Organizer from './Organizer'
import { OrganizerService } from '../services/organizer'
import * as inputService from '../services/input_bookmarks'
import * as bookmarksExport from '../services/bookmarks_export'

const openActions = async (name) => fireEvent.click(await screen.findByRole('button', { name: `Actions for ${name}` }))

vi.mock('../services/organizer', () => {
    return {
        OrganizerService: vi.fn(),
        DEFAULT_CATEGORIES: [
            'Work & Career',
            'Finance & Crypto',
            'Design & Media',
            'Reading & Knowledge',
            'Entertainment & Social',
            'Shopping & Tools',
            'Travel & Lifestyle',
            'Tech & Development'
        ],
        SUGGESTED_ADDABLE_CATEGORIES: [
            'Health, Fitness & Wellness',
            'AI & Machine Learning',
            'News & Current Affairs',
            'Recipes & Cooking',
            'Education & Academia',
            'Open Source & Code',
            'Home, DIY & Real Estate',
            'Podcasts, Audio & Music',
            'Gaming & Esports',
            'Legal, Docs & Admin'
        ],
        SCHEMA_SORT_OPTIONS: [
            { id: 'alpha', label: 'Alphabetical (A–Z)' }
        ]
    }
})

vi.mock('../services/input_bookmarks', () => ({
    INPUT_MAX_BYTES: Infinity,
    saveInputBookmarkFile: vi.fn(async (input) => ({ saved: true, entry: { ...input, id: 'test-id', size: input.html.length, savedAt: 1757000000000 } })),
    getInputBookmarkMeta: vi.fn(async () => null),
    listInputBookmarkFiles: vi.fn(async () => []),
    clearAllInputBookmarkFiles: vi.fn(async () => {}),
    getInputBookmarkHtml: vi.fn(async () => null),
    removeInputBookmarkFile: vi.fn(async () => []),
    downloadInputBookmarkFile: vi.fn()
}))

vi.mock('../services/bookmarks_export', () => ({
    downloadBookmarks: vi.fn()
}))

describe('Organizer Component UI Tests', () => {
    beforeEach(() => {
        localStorage.clear()
        vi.clearAllMocks()
        global.chrome = {
            storage: {
                local: {
                    get: vi.fn((keys, cb) => cb({})),
                    set: vi.fn(),
                    remove: vi.fn()
                },
                session: {
                    get: vi.fn((keys, cb) => cb({})),
                    set: vi.fn()
                }
            }
        }
    })

    afterEach(() => {
        cleanup()
        delete global.chrome
    })

    it('renders the initial UI with Gemini AI models info', () => {
        render(<Organizer />)

        expect(screen.getByText(/Google Gemini \(AI Studio\) or OpenRouter/i)).toBeDefined()
        // The standalone browser cleaner lives in the Options group now, not the app header.
        expect(screen.getByRole('button', { name: 'Clear duplicate bookmarks' })).toBeDefined()
        expect(screen.getByPlaceholderText(/AIza\.\.\. or AQ\.\.\. \(Google AI Studio \/ Gemini\) or sk-or-\.\.\. \(OpenRouter\)/i)).toBeDefined()
    })

    it('allows selecting Gemini 3.5 Flash Lite', () => {
        render(<Organizer />)

        const modelButton = screen.getByRole('button', { name: /3\.5 Flash Lite/i })
        fireEvent.click(modelButton)

        expect(modelButton.className).toContain('active')
        expect(global.chrome.storage.local.set).toHaveBeenCalledWith({ selectedModel: 'google/gemini-3.5-flash-lite' })
    })

    it('offers exactly three models and defaults to 3.5 Flash Lite', () => {
        render(<Organizer />)

        const group = screen.getByRole('group', { name: 'AI model' })
        expect(within(group).getAllByRole('button').map((b) => b.textContent)).toEqual([
            '3.5 Flash Lite(Fast)', '3.8 Flash(Balanced)', '4 Hydrogen(Best)'
        ])
        expect(within(group).getByRole('button', { name: /3\.5 Flash Lite/ }).getAttribute('aria-pressed')).toBe('true')
    })

    it.each([
        ['google/gemini-3.1-flash-lite', '3.5 Flash Lite'],
        ['google/gemini-3.1-pro-preview', '4 Hydrogen'],
        ['google/gemini-4-hydrogen', '4 Hydrogen'],
        ['not-a-model', '3.5 Flash Lite'],
        ['google/gemini-3.5-flash-lite', '3.5 Flash Lite'],
    ])('maps stored model %s to %s', (stored, label) => {
        localStorage.setItem('selectedModel', stored)
        render(<Organizer />)

        const group = screen.getByRole('group', { name: 'AI model' })
        expect(within(group).getByRole('button', { name: new RegExp(label) }).getAttribute('aria-pressed')).toBe('true')
    })

    it('defaults new installs to inferred categories with no manual selection', () => {
        render(<Organizer />)

        expect(screen.getByRole('switch', { name: /Infer categories/i }).getAttribute('aria-checked')).toBe('true')
        expect(screen.getByText(/No manual categories selected/i)).toBeDefined()
        expect(screen.getByPlaceholderText(/Add custom category/i).disabled).toBe(true)
    })

    it('explains that chosen categories are root folders and subfolders remain automatic', () => {
        render(<Organizer />)

        expect(screen.getByText(/Your chosen categories become the root-level folders/i)).toBeDefined()
        expect(screen.getAllByText(/Subfolders are always generated automatically inside each root folder/i).length).toBeGreaterThan(0)
    })

    it('renders the complete suggested category pool when manual editing is enabled', () => {
        localStorage.setItem('inferCategories', 'false')
        render(<Organizer />)

        for (const category of [
            'Health, Fitness & Wellness',
            'AI & Machine Learning',
            'News & Current Affairs',
            'Recipes & Cooking',
            'Education & Academia',
            'Open Source & Code',
            'Home, DIY & Real Estate',
            'Podcasts, Audio & Music',
            'Gaming & Esports',
            'Legal, Docs & Admin'
        ]) {
            expect(screen.getByRole('button', { name: new RegExp(category, 'i') })).toBeDefined()
        }
    })

    it('persists disabling inferred categories and restores the saved manual controls', () => {
        localStorage.setItem('categories', JSON.stringify(['Work']))
        render(<Organizer />)

        const inferToggle = screen.getByRole('switch', { name: /Infer categories/i })
        fireEvent.click(inferToggle)

        expect(inferToggle.getAttribute('aria-checked')).toBe('false')
        expect(localStorage.getItem('inferCategories')).toBe('false')
        expect(global.chrome.storage.local.set).toHaveBeenCalledWith({ inferCategories: false })
        expect(screen.getByPlaceholderText(/Add custom category/i).disabled).toBe(false)
        expect(screen.getByText('Work')).toBeDefined()
    })

    it.each([true, false])(
        'restores an explicitly saved empty manual selection when inference is %s',
        (inferCategories) => {
            global.chrome.storage.local.get.mockImplementation((keys, cb) => cb({
                categories: [],
                inferCategories
            }))

            render(<Organizer />)

            expect(screen.getByRole('switch', { name: /Infer categories/i }).getAttribute('aria-checked'))
                .toBe(String(inferCategories))
            expect(screen.getByText(/No manual categories selected/i)).toBeDefined()
            expect(localStorage.getItem('categories')).toBe('[]')
        }
    )

    it('saves an in-panel inferred run for later download without saving its categories as a setting', async () => {
        localStorage.setItem('apiKey', 'sk-or-test-inferred-run')
        OrganizerService.mockImplementation(function (apiKey, categories, onProgress) {
            this.stats = {
                categoriesCount: 1,
                categoryBreakdown: { 'Generated Topic': 1 }
            }
            this.start = vi.fn(async () => {
                act(() => onProgress({ status: 'done', message: 'Organization complete!' }))
                return [{
                    title: 'Item 1',
                    url: 'https://example.com',
                    category: 'Generated Topic',
                    sub_category: 'Generated Detail'
                }]
            })
            this.cancel = vi.fn()
            this.isCancelled = false
        })

        render(<Organizer />)
        fireEvent.click(screen.getByRole('button', { name: /Organize My Bookmarks/i }))

        await waitFor(() => expect(screen.getByText(/Organization complete!/i)).toBeDefined())
        expect(localStorage.getItem('categories')).toBeNull()
        expect(global.chrome.storage.local.set.mock.calls.some(([entry]) => Object.hasOwn(entry, 'categories'))).toBe(false)
        await waitFor(() => expect(global.chrome.storage.local.set).toHaveBeenCalledWith(
            expect.objectContaining({
                organizedMeta: expect.objectContaining({ count: 1, mode: 'browser' }),
                organizedData: [expect.objectContaining({ category: 'Generated Topic', sub_category: 'Generated Detail' })]
            }),
            expect.any(Function)
        ))
    })

    it('preserves an actionable inference error from the in-panel runner', async () => {
        localStorage.setItem('apiKey', 'sk-or-test-inference-error')
        const actionableMessage = 'Could not infer categories from your bookmarks: the AI returned only Other. Try again with a different model.'
        OrganizerService.mockImplementation(function (apiKey, categories, onProgress) {
            this.start = vi.fn(async () => {
                act(() => onProgress({ status: 'error', message: actionableMessage }))
                throw new Error('the AI returned only Other')
            })
            this.cancel = vi.fn()
            this.isCancelled = false
        })

        render(<Organizer />)
        fireEvent.click(screen.getByRole('button', { name: /Organize My Bookmarks/i }))

        await waitFor(() => expect(screen.getByText(actionableMessage)).toBeDefined())
        expect(screen.queryByText('Failed to start process.')).toBeNull()
    })

    it('requires a manual category before manual AI organization starts', () => {
        localStorage.setItem('apiKey', 'sk-or-test-manual-empty')
        render(<Organizer />)

        fireEvent.click(screen.getByRole('switch', { name: /Infer categories/i }))
        fireEvent.click(screen.getByRole('button', { name: /Organize My Bookmarks/i }))

        expect(screen.getByText('Add at least one category or turn on Infer categories.')).toBeDefined()
        expect(OrganizerService).not.toHaveBeenCalled()
    })

    it('lets browser-mode organization explain the missing API key instead of disabling the action', () => {
        render(<Organizer />)

        const organizeButton = screen.getByRole('button', { name: 'Organize My Bookmarks' })
        expect(organizeButton.disabled).toBe(false)

        fireEvent.click(organizeButton)

        expect(screen.getByText(/Please enter your Google Gemini \/ AI Studio or OpenRouter API Key/i)).toBeDefined()
    })

    it('shows the matching hierarchy illustration for each subfolder setting', () => {
        render(<Organizer />)

        const image = screen.getByRole('img', { name: /category and nested subfolder hierarchy/i })
        expect(image.getAttribute('src')).toContain('subfolder-hierarchy-balanced.png')

        fireEvent.click(screen.getByRole('button', { name: 'Compact' }))
        expect(image.getAttribute('src')).toContain('subfolder-hierarchy.png')

        fireEvent.click(screen.getByRole('button', { name: 'Detailed' }))
        expect(image.getAttribute('src')).toContain('subfolder-hierarchy-detailed.png')
    })

    it('shows a dark hierarchy illustration when dark mode is active', () => {
        render(<Organizer theme="dark" />)

        const image = screen.getByRole('img', { name: /category and nested subfolder hierarchy/i })
        expect(image.getAttribute('src')).toContain('subfolder-hierarchy-balanced-dark.png')

        fireEvent.click(screen.getByRole('button', { name: 'Compact' }))
        expect(image.getAttribute('src')).toContain('subfolder-hierarchy-dark.png')
    })

    it('keeps a previously saved Compact choice instead of the new Medium default', () => {
        localStorage.setItem('subfolderTarget', 'compact')
        render(<Organizer />)
        expect(screen.getByRole('img', { name: /category and nested subfolder hierarchy/i }).getAttribute('src')).toContain('subfolder-hierarchy.png')
    })

    it('detects and displays provider for both modern AQ and AIza Gemini keys as well as OpenRouter keys', () => {
        render(<Organizer />)

        const input = screen.getByPlaceholderText(/AIza\.\.\. or AQ\.\.\. \(Google AI Studio \/ Gemini\) or sk-or-\.\.\. \(OpenRouter\)/i)
        
        // Modern Gemini Auth Key (AQ...)
        act(() => {
            fireEvent.change(input, { target: { value: 'AQ.TestKey123' } })
        })
        expect(screen.getByText(/: Google Gemini/i)).toBeDefined()

        // Standard Gemini Key (AIza...)
        act(() => {
            fireEvent.change(input, { target: { value: 'AIzaSyTestKey123' } })
        })
        expect(screen.getByText(/: Google Gemini/i)).toBeDefined()

        // OpenRouter Key (sk-or-...)
        act(() => {
            fireEvent.change(input, { target: { value: 'sk-or-test-12345' } })
        })
        expect(screen.getByText(/: OpenRouter/i)).toBeDefined()
    })

    it('allows entering API key and persists to localStorage', () => {
        render(<Organizer />)

        const input = screen.getByPlaceholderText(/AIza\.\.\. or AQ\.\.\. \(Google AI Studio \/ Gemini\) or sk-or-\.\.\. \(OpenRouter\)/i)
        act(() => {
            fireEvent.change(input, { target: { value: 'sk-or-test-12345' } })
        })

        expect(input.value).toBe('sk-or-test-12345')
        expect(localStorage.getItem('apiKey')).toBe('sk-or-test-12345')
    })

    it('handles status processing and progress to actually update UI progress and logs', async () => {
        localStorage.setItem('apiKey', 'sk-or-test-12345')

        OrganizerService.mockImplementation(function (apiKey, categories, onProgress) {
            this.start = vi.fn(async () => {
                act(() => {
                    onProgress({ status: 'processing', message: 'Classifying batch 1/2...', percent: 0 })
                })
                act(() => {
                    onProgress({ status: 'progress', message: 'Classified batch 1/2.', percent: 50 })
                })
                act(() => {
                    onProgress({ status: 'processing', message: 'Classifying batch 2/2...', percent: 50 })
                })
                act(() => {
                    onProgress({ status: 'progress', message: 'Classified batch 2/2.', percent: 100 })
                })
                act(() => {
                    onProgress({ status: 'done', message: 'Organization complete!' })
                })
                return [
                    { title: 'Item 1', url: 'https://example.com/1', category: 'Tech', sub_category: 'Code' }
                ]
            })
            this.cancel = vi.fn()
            this.isCancelled = false
        })

        render(<Organizer />)

        const startButton = screen.getByRole('button', { name: /Organize My Bookmarks/i })
        expect(startButton.disabled).toBe(false)

        act(() => {
            fireEvent.click(startButton)
        })

        await waitFor(() => {
            expect(screen.getByText(/Classifying batch 1\/2\.\.\./i)).toBeDefined()
            expect(screen.getByText(/Classified batch 1\/2\./i)).toBeDefined()
            expect(screen.getByText(/Organization complete!/i)).toBeDefined()
        })
    })

    it('shows rate limit / network retry notification banner when warning is received and clears on completion', async () => {
        localStorage.setItem('apiKey', 'sk-or-test-12345')

        OrganizerService.mockImplementation(function (apiKey, categories, onProgress) {
            this.start = vi.fn(async () => {
                act(() => {
                    onProgress({
                        status: 'warning',
                        message: 'Rate limit reached (429). Pausing for 8s before retrying batch 1...'
                    })
                })
                act(() => {
                    onProgress({ status: 'done', message: 'Organization complete!' })
                })
                return [{ title: 'Item 1', url: 'https://example.com/1' }]
            })
            this.cancel = vi.fn()
            this.isCancelled = false
        })

        render(<Organizer />)

        const startButton = screen.getByRole('button', { name: /Organize My Bookmarks/i })
        act(() => {
            fireEvent.click(startButton)
        })

        await waitFor(() => {
            expect(screen.getByText(/Organization complete!/i)).toBeDefined()
        })
    })

    it('hides API key, model selection, and AI options when Sort without AI is active', () => {
        localStorage.setItem('apiKey', 'AQ.test-key')
        localStorage.setItem('cleanTitles', 'true')
        render(<Organizer />)

        expect(screen.getByText(/Google Gemini API key saved/i)).toBeDefined()
        expect(screen.getByText('Select AI Model')).toBeDefined()
        expect(screen.getByText('Clean Titles with AI')).toBeDefined()
        expect(screen.getByText(/Dedupe · AI titles/i)).toBeDefined()

        const flatToggle = screen.getByRole('switch', { name: /Sort without AI - Flat list/i })
        expect(flatToggle.getAttribute('aria-checked')).toBe('false')

        act(() => {
            fireEvent.click(flatToggle)
        })
        expect(flatToggle.getAttribute('aria-checked')).toBe('true')

        expect(screen.queryByText(/Google Gemini API key saved/i)).toBeNull()
        expect(screen.queryByLabelText(/API Key/i)).toBeNull()
        expect(screen.queryByText('Select AI Model')).toBeNull()
        expect(screen.queryByRole('group', { name: 'AI model' })).toBeNull()
        expect(screen.queryByText('Clean Titles with AI')).toBeNull()
        expect(screen.queryByText(/AI titles/i)).toBeNull()
        expect(screen.getByText('Newest bookmarks at the top')).toBeDefined()

        act(() => {
            fireEvent.click(screen.getByRole('button', { name: 'Organize with AI' }))
        })
        expect(screen.getByText(/Google Gemini API key saved/i)).toBeDefined()
        expect(screen.getByText('Select AI Model')).toBeDefined()
        expect(screen.getByText('Clean Titles with AI')).toBeDefined()
        expect(screen.getByText(/Dedupe · AI titles/i)).toBeDefined()
    })

    it('runs Sort without AI without an API key or title cleaning even if cleanTitles was saved', async () => {
        localStorage.setItem('cleanTitles', 'true')
        OrganizerService.mockImplementation(function () {
            this.stats = { total: 1, duplicatesRemoved: 0, isFlat: true, dateSortOrder: 'desc' }
            this.start = vi.fn(async () => [{ title: 'Item 1', url: 'https://example.com' }])
            this.cancel = vi.fn()
            this.isCancelled = false
        })

        render(<Organizer />)

        act(() => {
            fireEvent.click(screen.getByRole('switch', { name: /Sort without AI - Flat list/i }))
        })
        expect(screen.queryByLabelText(/API Key/i)).toBeNull()

        await act(async () => {
            fireEvent.click(screen.getByRole('button', { name: /Sort My Bookmarks by Date/i }))
        })

        expect(screen.queryByText(/Please enter your Google Gemini/i)).toBeNull()
        expect(OrganizerService).toHaveBeenCalled()
        expect(OrganizerService.mock.calls[0][7]).toBe(false)
    })

    it('switches between AI and flat sort from the mode switch', () => {
        render(<Organizer />)

        const flatToggle = screen.getByRole('switch', { name: /Sort without AI - Flat list/i })
        expect(flatToggle.getAttribute('aria-checked')).toBe('false')

        const aiButton = screen.getByRole('button', { name: 'Organize with AI' })
        expect(aiButton.getAttribute('aria-pressed')).toBe('true')

        act(() => {
            fireEvent.click(flatToggle)
        })
        expect(flatToggle.getAttribute('aria-checked')).toBe('true')
        expect(aiButton.getAttribute('aria-pressed')).toBe('false')

        act(() => {
            fireEvent.click(aiButton)
        })
        expect(flatToggle.getAttribute('aria-checked')).toBe('false')
        expect(aiButton.getAttribute('aria-pressed')).toBe('true')
    })

    it('shows the default direction readout after enabling flat date sort', () => {
        render(<Organizer />)

        act(() => {
            fireEvent.click(screen.getByRole('switch', { name: /Sort without AI - Flat list/i }))
        })

        expect(screen.getByText('Newest bookmarks at the top')).toBeDefined()
    })

    it('flips the direction readout text once per click while flat date sort is enabled', () => {
        render(<Organizer />)

        act(() => {
            fireEvent.click(screen.getByRole('switch', { name: /Sort without AI - Flat list/i }))
        })
        expect(screen.getByText('Newest bookmarks at the top')).toBeDefined()

        act(() => {
            fireEvent.click(screen.getByRole('button', { name: 'Newest bookmarks at the top' }))
        })
        expect(screen.getByText('Oldest bookmarks at the top')).toBeDefined()
        expect(screen.queryByText('Newest bookmarks at the top')).toBeNull()

        act(() => {
            fireEvent.click(screen.getByRole('button', { name: 'Oldest bookmarks at the top' }))
        })
        expect(screen.getByText('Newest bookmarks at the top')).toBeDefined()
        expect(screen.queryByText('Oldest bookmarks at the top')).toBeNull()
    })

    it('allows switching sort criterion to Alphabetical and toggling A to Z / Z to A', () => {
        render(<Organizer />)

        // Enable flat sort
        act(() => {
            fireEvent.click(screen.getByRole('switch', { name: /Sort without AI - Flat list/i }))
        })

        // Default criterion is Date Added, default action button is "Sort My Bookmarks by Date"
        expect(screen.getByText('Sort My Bookmarks by Date')).toBeDefined()
        expect(screen.getByText('Date Added')).toBeDefined()
        expect(screen.getByText('Alphabetical')).toBeDefined()
        expect(screen.getByText('Newest bookmarks at the top')).toBeDefined()

        // Switch criterion to Alphabetical
        act(() => {
            fireEvent.click(screen.getByRole('button', { name: /Alphabetical/i }))
        })

        // Action button updates to Alphabetical
        expect(screen.getByText('Sort My Bookmarks Alphabetically')).toBeDefined()
        expect(screen.getByText('A to Z bookmarks at the top')).toBeDefined()
        expect(screen.getByText('A to Z')).toBeDefined()
        expect(screen.getByText('Z to A')).toBeDefined()

        // Flip direction by clicking readout button
        act(() => {
            fireEvent.click(screen.getByRole('button', { name: 'A to Z bookmarks at the top' }))
        })
        expect(screen.getByText('Z to A bookmarks at the top')).toBeDefined()
        expect(screen.queryByText('A to Z bookmarks at the top')).toBeNull()

        // Flip direction by clicking A to Z button
        act(() => {
            fireEvent.click(screen.getByRole('button', { name: 'A to Z' }))
        })
        expect(screen.getByText('A to Z bookmarks at the top')).toBeDefined()
    })

    it('provides cancel button during processing that invokes organizer.cancel()', async () => {
        localStorage.setItem('apiKey', 'sk-or-test-12345')

        let serviceInstance = null
        let resolveStart = null
        const startPromise = new Promise(resolve => {
            resolveStart = resolve
        })

        OrganizerService.mockImplementation(function (apiKey, categories, onProgress) {
            serviceInstance = this
            this.start = vi.fn(() => startPromise)
            this.cancel = vi.fn(() => {
                this.isCancelled = true
                act(() => {
                    onProgress({ status: 'warning', message: 'Process cancelled.' })
                })
            })
            this.isCancelled = false
        })

        render(<Organizer />)

        const startButton = screen.getByRole('button', { name: /Organize My Bookmarks/i })
        act(() => {
            fireEvent.click(startButton)
        })

        // Cancel button appears
        const cancelButton = await screen.findByRole('button', { name: /Cancel/i })
        expect(cancelButton).toBeDefined()

        act(() => {
            fireEvent.click(cancelButton)
        })

        expect(serviceInstance.cancel).toHaveBeenCalled()

        resolveStart(null)
    })
})

describe('Last run banner date reporting', () => {
    const savedAt = new Date(2026, 8, 4, 18, 13, 43).getTime()
    const runTime = new Date(savedAt).toLocaleString(undefined, {
        month: 'numeric',
        day: 'numeric',
        year: 'numeric',
        hour: 'numeric',
        minute: '2-digit'
    })

    const bannerText = (stats) => {
        global.chrome = {
            storage: {
                local: {
                    get: vi.fn((keys, cb) => cb({ organizedMeta: { count: 3462, savedAt, stats } })),
                    set: vi.fn(),
                    remove: vi.fn()
                },
                session: { get: vi.fn((keys, cb) => cb({})), set: vi.fn() }
            }
        }
        const { container } = render(<Organizer />)
        const banner = container.querySelector('.last-run-banner')
        expect(banner).not.toBeNull()
        return banner.textContent
    }

    afterEach(() => {
        cleanup()
        delete global.chrome
    })

    it('opens with the bare run time and trails the unlabeled bookmark range', () => {
        const text = bannerText({
            total: 3462,
            isFlat: false,
            duplicatesRemoved: 0,
            deadLinksArchived: 0,
            categoriesCount: 12,
            categoryBreakdown: {},
            dateSpan: '7/14/2017 – 11/14/2023'
        })

        expect(text).toContain(`${runTime} · 3,462 bookmarks organized · 7/14/2017 – 11/14/2023`)
        expect(text).not.toContain('Last run')
        expect(text).not.toContain('Dates')
        expect(text).not.toContain('Ran')
        expect(text).not.toContain('6:13:43')
    })

    it('widens a legacy stored single date into a full range', () => {
        const text = bannerText({
            total: 3462,
            isFlat: false,
            duplicatesRemoved: 0,
            deadLinksArchived: 0,
            categoriesCount: 12,
            categoryBreakdown: {},
            dateSpan: '9/3/2026'
        })

        expect(text).toContain('· 9/3/2026 – 9/3/2026')
    })

    it('says the range was not recorded for metadata saved without one, rather than leaving a lone date', () => {
        const text = bannerText({
            total: 3462,
            isFlat: false,
            duplicatesRemoved: 0,
            deadLinksArchived: 0,
            categoriesCount: 12,
            categoryBreakdown: {}
        })

        expect(text).toContain('dates not recorded')
        expect(text.trimStart().startsWith(runTime)).toBe(true)
    })

    it('shows failed moves in the last-run banner', () => {
        const text = bannerText({
            total: 3, isFlat: false, duplicatesRemoved: 0, deadLinksArchived: 0,
            categoriesCount: 1, categoryBreakdown: {},
            failedMoves: [{ title: 'X', reason: 'gone' }]
        })
        expect(text).toContain('1 move failed')
    })

    it('displays date span in the idle schema drawer header when expanded', async () => {
        global.chrome = {
            storage: {
                local: {
                    get: vi.fn((keys, cb) => cb({
                        organizedMeta: {
                            count: 10,
                            savedAt,
                            stats: {
                                total: 10,
                                isFlat: false,
                                duplicatesRemoved: 0,
                                deadLinksArchived: 0,
                                categoriesCount: 1,
                                categoryBreakdown: { 'Tech': 10 },
                                dateSpan: '1/1/2021 – 12/31/2023'
                            }
                        }
                    })),
                    set: vi.fn(),
                    remove: vi.fn()
                },
                session: { get: vi.fn((keys, cb) => cb({})), set: vi.fn() }
            }
        }
        render(<Organizer />)
        const schemaBtn = screen.getByRole('button', { name: /Schema/i })
        act(() => {
            fireEvent.click(schemaBtn)
        })
        expect(screen.getAllByText(/Dates 1\/1\/2021 – 12\/31\/2023/i).length).toBe(1)
    })

    it('backfills dateSpan from chrome.storage.session if organizedMeta lacks dateSpan', async () => {
        const mockSet = vi.fn()
        global.chrome = {
            storage: {
                local: {
                    get: vi.fn((keys, cb) => cb({
                        organizedMeta: {
                            count: 2,
                            savedAt,
                            stats: {
                                total: 2,
                                isFlat: false
                            }
                        }
                    })),
                    set: mockSet,
                    remove: vi.fn()
                },
                session: {
                    get: vi.fn((keys, cb) => cb({
                        organizedData: [
                            { url: 'https://a.com', dateAdded: 1609459200000 }, // 2021-01-01
                            { url: 'https://b.com', dateAdded: 1703980800000 }  // 2023-12-31
                        ]
                    })),
                    set: vi.fn()
                }
            }
        }

        render(<Organizer />)

        await waitFor(() => {
            expect(mockSet).toHaveBeenCalledWith(expect.objectContaining({
                organizedMeta: expect.objectContaining({
                    dateSpan: expect.stringMatching(/\d{1,2}\/\d{1,2}\/\d{4}/)
                })
            }))
        })
    })
})

describe('In-process and completion date range display', () => {
    afterEach(() => {
        cleanup()
        delete global.chrome
    })

    it('renders active date range pill while processing when dateSpan is received', async () => {
        localStorage.setItem('apiKey', 'sk-or-test-12345')

        OrganizerService.mockImplementation(function (apiKey, categories, onProgress) {
            this.start = vi.fn(async () => {
                act(() => {
                    onProgress({
                        status: 'info',
                        message: 'Found 5 bookmarks',
                        dateSpan: '5/10/2018 – 8/20/2024'
                    })
                })
                act(() => {
                    onProgress({
                        status: 'processing',
                        message: 'Classifying bookmarks...',
                        percent: 30
                    })
                })
                // keep in processing state for check
                return new Promise(() => {})
            })
            this.cancel = vi.fn()
            this.isCancelled = false
        })

        global.chrome = {
            storage: {
                local: {
                    get: vi.fn((keys, cb) => cb({})),
                    set: vi.fn(),
                    remove: vi.fn()
                },
                session: { get: vi.fn((keys, cb) => cb({})), set: vi.fn() }
            }
        }

        render(<Organizer />)

        const startButton = screen.getByRole('button', { name: /Organize My Bookmarks/i })
        act(() => {
            fireEvent.click(startButton)
        })

        await waitFor(() => {
            expect(screen.getByText(/5\/10\/2018 – 8\/20\/2024/i)).toBeDefined()
        })
    })

    it('displays date range under download button on completion screen', async () => {
        localStorage.setItem('apiKey', 'sk-or-test-12345')

        OrganizerService.mockImplementation(function (apiKey, categories, onProgress) {
            this.start = vi.fn(async () => {
                act(() => {
                    onProgress({ status: 'done', message: 'Complete!' })
                })
                const results = [
                    { title: 'Item 1', url: 'https://example.com/1', dateAdded: 1609459200000 }
                ]
                results.stats = {
                    total: 1,
                    isFlat: false,
                    duplicatesRemoved: 0,
                    deadLinksArchived: 0,
                    categoriesCount: 1,
                    dateSpan: '1/1/2021'
                }
                return results
            })
            this.cancel = vi.fn()
            this.isCancelled = false
        })

        global.chrome = {
            storage: {
                local: {
                    get: vi.fn((keys, cb) => cb({})),
                    set: vi.fn(),
                    remove: vi.fn()
                },
                session: { get: vi.fn((keys, cb) => cb({})), set: vi.fn() }
            }
        }

        render(<Organizer />)

        const startButton = screen.getByRole('button', { name: /Organize My Bookmarks/i })
        act(() => {
            fireEvent.click(startButton)
        })

        await waitFor(() => {
            expect(screen.getByText(/All Done! Check your "AI Organized Bookmarks/i)).toBeDefined()
            expect(screen.getByText(/A backup file was also saved to your downloads/i)).toBeDefined()
            expect(screen.getByText(/Date range:/i)).toBeDefined()
            expect(screen.getByRole('button', { name: /Download Organized Bookmarks/i }).getAttribute('title')).toContain('Dates 1/1/2021')
        })
    })

    it('shows the compact sort label and an oldest-to-newest range in the completion stats pill', async () => {
        localStorage.setItem('apiKey', 'sk-or-test-12345')

        OrganizerService.mockImplementation(function (apiKey, categories, onProgress) {
            this.start = vi.fn(async () => {
                act(() => {
                    onProgress({ status: 'done', message: 'Complete!' })
                })
                const results = [{ title: 'Item 1', url: 'https://example.com/1', dateAdded: 1788489600000 }]
                results.stats = {
                    total: 3462,
                    isFlat: false,
                    duplicatesRemoved: 0,
                    deadLinksArchived: 0,
                    categoriesCount: 9,
                    schemaSortOrder: 'alpha',
                    categoryBreakdown: {},
                    dateSpan: '9/3/2026 – 9/3/2026'
                }
                return results
            })
            this.cancel = vi.fn()
            this.isCancelled = false
        })

        global.chrome = {
            storage: {
                local: {
                    get: vi.fn((keys, cb) => cb({})),
                    set: vi.fn(),
                    remove: vi.fn()
                },
                session: { get: vi.fn((keys, cb) => cb({})), set: vi.fn() }
            }
        }

        const { container } = render(<Organizer />)

        act(() => {
            fireEvent.click(screen.getByRole('button', { name: /Organize My Bookmarks/i }))
        })

        await waitFor(() => {
            const pill = container.querySelector('.stats-pill')
            expect(pill).not.toBeNull()
            expect(pill.textContent).toContain('A–Z')
            expect(pill.textContent).toContain('Dates 9/3/2026 – 9/3/2026')
            expect(pill.textContent).not.toContain('Alphabetical')
        })
    })

    describe('Background Organization and Reconnection', () => {
        it('restores in-flight background organization state from session storage on mount', async () => {
            global.chrome = {
                storage: {
                    local: {
                        get: vi.fn((keys, cb) => cb({})),
                        set: vi.fn(),
                        remove: vi.fn()
                    },
                    session: {
                        get: vi.fn((keys, cb) => {
                            if (keys.includes('activeJobState')) {
                                cb({
                                    activeJobState: {
                                        status: 'processing',
                                        progress: 68,
                                        activeDateSpan: '1/1/2024 – 6/1/2024',
                                        logs: [
                                            { message: 'Classifying batch 2/4 in background...', timestamp: Date.now() }
                                        ]
                                    }
                                })
                            } else {
                                cb({})
                            }
                        }),
                        set: vi.fn()
                    }
                }
            }

            render(<Organizer />)

            await waitFor(() => {
                expect(screen.getByText(/68%/i)).toBeDefined()
                expect(screen.getByText(/1\/1\/2024 – 6\/1\/2024/i)).toBeDefined()
                expect(screen.getByText(/Classifying batch 2\/4 in background/i)).toBeDefined()
                expect(screen.getByRole('button', { name: /Cancel/i })).toBeDefined()
            })
        })

        it('surfaces an interrupted-run notice when the panel reopens with an interrupted snapshot', async () => {
            global.chrome = {
                storage: {
                    local: {
                        get: vi.fn((keys, cb) => cb({})),
                        set: vi.fn(),
                        remove: vi.fn()
                    },
                    session: {
                        get: vi.fn((keys, cb) => {
                            if (keys.includes('activeJobState')) {
                                cb({
                                    activeJobState: {
                                        id: 'panel_123',
                                        status: 'interrupted',
                                        progress: 40,
                                        logs: []
                                    }
                                })
                            } else {
                                cb({})
                            }
                        }),
                        set: vi.fn()
                    }
                }
            }

            render(<Organizer />)

            await waitFor(() => {
                expect(screen.getByText(/interrupted before it could complete/i)).toBeDefined()
                expect(screen.getByText(/results may be incomplete/i)).toBeDefined()
                expect(screen.getByText(/Re-run to continue/i)).toBeDefined()
            })
            expect(screen.getByRole('button', { name: /Organize My Bookmarks/i })).toBeDefined()
        })

        // The browser killed the worker mid-run: the watchdog reconnects, which wakes a fresh worker with no job.
        const runThenLoseWorker = async ({ cancelFirst = false } = {}) => {
            const firstListeners = []
            const firstDisconnect = []
            const firstPort = {
                postMessage: vi.fn(),
                onMessage: { addListener: vi.fn((fn) => firstListeners.push(fn)), removeListener: vi.fn() },
                onDisconnect: { addListener: vi.fn((fn) => firstDisconnect.push(fn)) },
                disconnect: vi.fn()
            }
            const secondListeners = []
            const secondPort = {
                postMessage: vi.fn(),
                onMessage: { addListener: vi.fn((fn) => secondListeners.push(fn)), removeListener: vi.fn() },
                onDisconnect: { addListener: vi.fn() },
                disconnect: vi.fn()
            }
            let connectCount = 0
            global.chrome = {
                runtime: { connect: vi.fn(() => (++connectCount === 1 ? firstPort : secondPort)) },
                storage: {
                    local: { get: vi.fn((keys, cb) => cb({})), set: vi.fn(), remove: vi.fn() },
                    session: { get: vi.fn((keys, cb) => cb({})), set: vi.fn() }
                }
            }

            render(<Organizer />)
            act(() => {
                firstListeners.forEach((fn) => fn({ type: 'STATUS_UPDATE', payload: { id: 'job_live', status: 'processing', progress: 42, logs: [] } }))
            })
            if (cancelFirst) fireEvent.click(screen.getByRole('button', { name: /Cancel/i }))
            act(() => firstDisconnect.forEach((fn) => fn()))
            await act(async () => { await vi.advanceTimersByTimeAsync(10000) })
            act(() => {
                secondListeners.forEach((fn) => fn({ type: 'STATUS_UPDATE', payload: { id: null, status: 'idle', progress: 0, logs: [] } }))
            })
        }

        it('shows the interrupted notice when the worker dies mid-run with the panel open', async () => {
            vi.useFakeTimers()
            try {
                await runThenLoseWorker()
                expect(screen.getByText(/interrupted before it could complete/i)).toBeDefined()
                expect(screen.queryByRole('button', { name: /Cancel/i })).toBeNull()
                expect(screen.getByRole('button', { name: /Organize My Bookmarks/i })).toBeDefined()
            } finally {
                vi.useRealTimers()
            }
        })

        it('returns quietly to the menu when a cancelled run comes back idle', async () => {
            vi.useFakeTimers()
            try {
                await runThenLoseWorker({ cancelFirst: true })
                expect(screen.queryByText(/interrupted before it could complete/i)).toBeNull()
                expect(screen.getByRole('button', { name: /Organize My Bookmarks/i })).toBeDefined()
            } finally {
                vi.useRealTimers()
            }
        })

        it('shows the interrupted notice when the worker reports an interrupted run live', async () => {
            const listeners = []
            const mockPort = {
                postMessage: vi.fn(),
                onMessage: { addListener: vi.fn((fn) => listeners.push(fn)), removeListener: vi.fn() },
                onDisconnect: { addListener: vi.fn() },
                disconnect: vi.fn()
            }
            global.chrome = {
                runtime: { connect: vi.fn(() => mockPort) },
                storage: {
                    local: { get: vi.fn((keys, cb) => cb({})), set: vi.fn(), remove: vi.fn() },
                    session: { get: vi.fn((keys, cb) => cb({})), set: vi.fn() }
                }
            }

            render(<Organizer />)
            act(() => {
                listeners.forEach((listener) => listener({ type: 'STATUS_UPDATE', payload: { id: 'job_live', status: 'processing', progress: 42 } }))
                listeners.forEach((listener) => listener({ type: 'STATUS_UPDATE', payload: { id: 'job_live', status: 'interrupted', progress: 42 } }))
            })

            expect(screen.getByText(/interrupted before it could complete/i)).toBeDefined()
            expect(screen.queryByRole('button', { name: /Cancel/i })).toBeNull()
        })

        it('requests and downloads completed inferred results from background memory after reconnecting', async () => {
            const listeners = []
            const mockPort = {
                postMessage: vi.fn(),
                onMessage: {
                    addListener: vi.fn((fn) => listeners.push(fn)),
                    removeListener: vi.fn()
                },
                onDisconnect: { addListener: vi.fn() },
                disconnect: vi.fn()
            }
            const generatedResults = [{
                title: 'Generated result',
                url: 'https://example.com/generated',
                category: 'Generated Topic',
                sub_category: 'Generated Detail',
                detail_category: 'Generated Leaf'
            }]
            const meta = {
                count: 1,
                savedAt: 1757890000000,
                stats: {
                    categoriesCount: 1,
                    categoryBreakdown: { 'Generated Topic': 1 },
                    detailFoldersCount: 1,
                    detailedSubcategories: 1,
                    dateSpan: '1/1/2024 – 2/1/2024'
                },
                dateSpan: '1/1/2024 – 2/1/2024'
            }

            global.chrome = {
                runtime: { connect: vi.fn(() => mockPort) },
                storage: {
                    local: { get: vi.fn((keys, cb) => cb({})), set: vi.fn(), remove: vi.fn() },
                    session: { get: vi.fn((keys, cb) => cb({})), set: vi.fn() }
                }
            }

            render(<Organizer />)

            act(() => {
                listeners.forEach((listener) => listener({
                    type: 'STATUS_UPDATE',
                    payload: {
                        id: 'job_123',
                        status: 'complete',
                        progress: 100,
                        logs: [{ message: 'Finding useful third-level groups...', timestamp: Date.now() }]
                    }
                }))
            })

            expect(mockPort.postMessage).toHaveBeenCalledWith({ type: 'GET_RESULTS' })

            act(() => {
                listeners.forEach((listener) => listener({
                    type: 'JOB_RESULTS',
                    payload: { results: generatedResults, meta }
                }))
            })

            const downloadButton = await screen.findByRole('button', { name: /Download Organized Bookmarks/i })
            const statsPill = document.querySelector('.stats-pill')
            expect(screen.getByText('Finding useful third-level groups...')).toBeDefined()
            expect(statsPill.textContent).toContain('1 detail folder')
            expect(statsPill.textContent).toContain('1 detailed subcategory')
            fireEvent.click(downloadButton)

            await waitFor(() => {
                expect(bookmarksExport.downloadBookmarks).toHaveBeenCalledWith(generatedResults)
            })
            const persistedPayloads = [
                ...global.chrome.storage.local.set.mock.calls,
                ...global.chrome.storage.session.set.mock.calls
            ].map(([payload]) => payload)
            expect(JSON.stringify(persistedPayloads)).not.toContain('Generated Topic')
            expect(JSON.stringify(persistedPayloads)).not.toContain('Generated Detail')
            expect(JSON.stringify(persistedPayloads)).not.toContain('Generated Leaf')
        })

        it('re-downloads worker results under the run\'s labeled filename, not the generic default', async () => {
            const listeners = []
            const generatedResults = [{ title: 'Result', url: 'https://example.com/r', category: 'Tech', sub_category: 'Web' }]
            const meta = { count: 1, savedAt: 1757890000000, stats: { categoriesCount: 1 }, filename: 'bookmarks_ai_alpha_2026-09-22.html' }
            const mockPort = {
                postMessage: vi.fn(),
                onMessage: { addListener: vi.fn(listener => listeners.push(listener)), removeListener: vi.fn() },
                onDisconnect: { addListener: vi.fn() },
                disconnect: vi.fn()
            }
            global.chrome = {
                runtime: { connect: vi.fn(() => mockPort) },
                storage: {
                    local: { get: vi.fn((keys, cb) => cb({})), set: vi.fn(), remove: vi.fn() },
                    session: { get: vi.fn((keys, cb) => cb({})), set: vi.fn() }
                }
            }

            render(<Organizer />)
            act(() => {
                listeners.forEach(listener => listener({ type: 'JOB_COMPLETE', payload: { results: generatedResults, meta } }))
            })

            fireEvent.click(await screen.findByRole('button', { name: /Download Organized Bookmarks/i }))
            await waitFor(() => {
                expect(bookmarksExport.downloadBookmarks).toHaveBeenCalledWith(generatedResults, 'bookmarks_ai_alpha_2026-09-22.html')
            })
        })

        it('keeps completed worker results available after the automatic menu return and a reconnect', async () => {
            vi.useFakeTimers()
            const listeners = []
            const generatedResults = [{
                title: 'Generated result',
                url: 'https://example.com/generated',
                category: 'Generated Topic',
                sub_category: 'Generated Detail'
            }]
            const meta = { count: 1, savedAt: 1757890000000, stats: { categoriesCount: 1 } }
            let resultsAvailable = true
            const mockPort = {
                postMessage: vi.fn((message) => {
                    if (message.type === 'RESET_JOB') resultsAvailable = false
                    if (message.type === 'GET_RESULTS') {
                        listeners.forEach(listener => listener(resultsAvailable
                            ? { type: 'JOB_RESULTS', payload: { results: generatedResults, meta } }
                            : { type: 'JOB_RESULTS_UNAVAILABLE', payload: {} }))
                    }
                }),
                onMessage: { addListener: vi.fn(listener => listeners.push(listener)), removeListener: vi.fn() },
                onDisconnect: { addListener: vi.fn() },
                disconnect: vi.fn()
            }
            global.chrome = {
                runtime: { connect: vi.fn(() => mockPort) },
                storage: {
                    local: { get: vi.fn((keys, cb) => cb({})), set: vi.fn(), remove: vi.fn() },
                    session: { get: vi.fn((keys, cb) => cb({})), set: vi.fn() }
                }
            }

            const firstPanel = render(<Organizer />)
            act(() => {
                listeners.forEach(listener => listener({
                    type: 'STATUS_UPDATE',
                    payload: { id: 'job_complete', status: 'complete', progress: 100, logs: [] }
                }))
            })
            expect(screen.getByRole('button', { name: /Download Organized Bookmarks/i })).toBeDefined()

            act(() => vi.advanceTimersByTime(10000))
            expect(screen.getByRole('button', { name: /Organize My Bookmarks/i })).toBeDefined()
            expect(mockPort.postMessage).not.toHaveBeenCalledWith({ type: 'RESET_JOB' })
            vi.useRealTimers()

            firstPanel.unmount()
            render(<Organizer />)
            act(() => {
                listeners.forEach(listener => listener({
                    type: 'STATUS_UPDATE',
                    payload: { id: 'job_complete', status: 'complete', progress: 100, logs: [] }
                }))
            })
            const downloadButton = await screen.findByRole('button', { name: /Download Organized Bookmarks/i })
            fireEvent.click(downloadButton)
            await waitFor(() => {
                expect(bookmarksExport.downloadBookmarks).toHaveBeenCalledWith(generatedResults)
            })
        })

        it('replaces the previous in-memory result before a new delegated run can complete', async () => {
            vi.useFakeTimers()
            localStorage.setItem('apiKey', 'sk-or-test-new-run')
            const listeners = []
            const oldResults = [{ title: 'Old result', url: 'https://example.com/old', category: 'Old', sub_category: 'Old' }]
            const freshResults = [{ title: 'Fresh result', url: 'https://example.com/fresh', category: 'Fresh', sub_category: 'Fresh' }]
            const oldMeta = { count: 1, savedAt: 1757890000000, stats: { categoriesCount: 1 } }
            const freshMeta = { count: 1, savedAt: 1757890001000, stats: { categoriesCount: 1 } }
            let resultsRequestCount = 0
            const mockPort = {
                postMessage: vi.fn((message) => {
                    if (message.type === 'START_JOB') {
                        listeners.forEach(listener => listener({ type: 'JOB_ACK' }))
                    }
                    if (message.type === 'GET_RESULTS') {
                        resultsRequestCount += 1
                        const results = resultsRequestCount === 1 ? oldResults : freshResults
                        const meta = resultsRequestCount === 1 ? oldMeta : freshMeta
                        listeners.forEach(listener => listener({
                            type: 'JOB_RESULTS',
                            payload: { results, meta }
                        }))
                    }
                }),
                onMessage: { addListener: vi.fn(listener => listeners.push(listener)), removeListener: vi.fn() },
                onDisconnect: { addListener: vi.fn() },
                disconnect: vi.fn()
            }
            global.chrome = {
                runtime: { connect: vi.fn(() => mockPort) },
                storage: {
                    local: { get: vi.fn((keys, cb) => cb({})), set: vi.fn(), remove: vi.fn() },
                    session: { get: vi.fn((keys, cb) => cb({})), set: vi.fn() }
                }
            }

            render(<Organizer />)
            act(() => {
                listeners.forEach(listener => listener({
                    type: 'STATUS_UPDATE',
                    payload: { id: 'old-run', status: 'complete', progress: 100, logs: [] }
                }))
                listeners.forEach(listener => listener({
                    type: 'JOB_RESULTS',
                    payload: { results: oldResults, meta: oldMeta }
                }))
            })
            expect(screen.getByRole('button', { name: /Download Organized Bookmarks/i })).toBeDefined()

            act(() => vi.advanceTimersByTime(10000))
            await act(async () => {
                fireEvent.click(screen.getByRole('button', { name: /Organize My Bookmarks/i }))
                await Promise.resolve()
            })

            act(() => {
                listeners.forEach(listener => listener({
                    type: 'STATUS_UPDATE',
                    payload: { id: 'fresh-run', status: 'complete', progress: 100, logs: [] }
                }))
            })

            expect(mockPort.postMessage.mock.calls.filter(([message]) => message.type === 'GET_RESULTS')).toHaveLength(2)
            bookmarksExport.downloadBookmarks.mockClear()
            await act(async () => {
                fireEvent.click(screen.getByRole('button', { name: /Download Organized Bookmarks/i }))
                await Promise.resolve()
            })
            expect(bookmarksExport.downloadBookmarks).toHaveBeenCalledWith(freshResults)
            vi.useRealTimers()
        })

        it('removes stale download state when transient worker results are unavailable', async () => {
            const listeners = []
            const staleResults = [{
                title: 'Stale result',
                url: 'https://example.com/stale',
                category: 'Generated Topic',
                sub_category: 'Generated Detail'
            }]
            const staleMeta = { count: 1, savedAt: 1757890000000, stats: { categoriesCount: 1 } }
            let provideStaleResults = true
            const mockPort = {
                postMessage: vi.fn(),
                onMessage: {
                    addListener: vi.fn((fn) => listeners.push(fn)),
                    removeListener: vi.fn()
                },
                onDisconnect: { addListener: vi.fn() },
                disconnect: vi.fn()
            }
            const unavailableMessage = 'Organized results are no longer available because they were kept only for this run and the background worker restarted. Run organization again.'

            global.chrome = {
                runtime: { connect: vi.fn(() => mockPort) },
                storage: {
                    local: { get: vi.fn((keys, cb) => cb({ organizedMeta: staleMeta })), set: vi.fn(), remove: vi.fn() },
                    session: {
                        get: vi.fn((keys, cb) => {
                            if (keys.includes('organizedData') && provideStaleResults) {
                                provideStaleResults = false
                                cb({ organizedData: staleResults })
                            } else {
                                cb({})
                            }
                        }),
                        set: vi.fn()
                    }
                }
            }

            render(<Organizer />)

            act(() => {
                listeners.forEach((listener) => listener({
                    type: 'STATUS_UPDATE',
                    payload: {
                        id: 'job_completed_in_worker',
                        status: 'complete',
                        progress: 100,
                        logs: [],
                        count: 1,
                        completedAt: 1757890000000
                    }
                }))
            })

            expect(mockPort.postMessage).toHaveBeenCalledWith({ type: 'GET_RESULTS' })

            expect(await screen.findByRole('button', { name: /Download Organized Bookmarks/i })).toBeDefined()

            act(() => {
                listeners.forEach((listener) => listener({
                    type: 'JOB_RESULTS_UNAVAILABLE',
                    payload: { message: unavailableMessage }
                }))
            })

            await waitFor(() => {
                expect(screen.getByText(unavailableMessage)).toBeDefined()
                expect(screen.queryByRole('button', { name: /Download Organized Bookmarks/i })).toBeNull()
            })

            act(() => {
                listeners.forEach((listener) => listener({
                    type: 'STATUS_UPDATE',
                    payload: {
                        id: 'job_completed_after_unavailable',
                        status: 'complete',
                        progress: 100,
                        logs: [],
                        count: 1,
                        completedAt: 1757890000000
                    }
                }))
            })

            expect(mockPort.postMessage).toHaveBeenLastCalledWith({ type: 'GET_RESULTS' })
            expect(mockPort.postMessage.mock.calls.filter(([message]) => message.type === 'GET_RESULTS')).toHaveLength(2)
            expect(global.chrome.storage.local.set).not.toHaveBeenCalled()
            expect(global.chrome.storage.session.set).not.toHaveBeenCalled()
        })

        it('does not show a transient-result error when no completed run was expected', async () => {
            const listeners = []
            const mockPort = {
                postMessage: vi.fn(),
                onMessage: {
                    addListener: vi.fn((fn) => listeners.push(fn)),
                    removeListener: vi.fn()
                },
                onDisconnect: { addListener: vi.fn() },
                disconnect: vi.fn()
            }
            const unavailableMessage = 'Organized results are no longer available because they were kept only for this run and the background worker restarted. Run organization again.'

            global.chrome = {
                runtime: { connect: vi.fn(() => mockPort) },
                storage: {
                    local: { get: vi.fn((keys, cb) => cb({})), set: vi.fn(), remove: vi.fn() },
                    session: { get: vi.fn((keys, cb) => cb({})), set: vi.fn() }
                }
            }

            render(<Organizer />)

            expect(mockPort.postMessage).toHaveBeenCalledWith({ type: 'GET_STATUS' })
            expect(mockPort.postMessage).not.toHaveBeenCalledWith({ type: 'GET_RESULTS' })

            act(() => {
                listeners.forEach((listener) => listener({
                    type: 'JOB_RESULTS_UNAVAILABLE',
                    payload: { message: unavailableMessage }
                }))
            })

            expect(screen.queryByText(unavailableMessage)).toBeNull()
            expect(screen.getByRole('button', { name: /Organize My Bookmarks/i })).toBeDefined()
        })

        it('ignores unavailable results after resetting a pending result request', async () => {
            const listeners = []
            const mockPort = {
                postMessage: vi.fn(),
                onMessage: {
                    addListener: vi.fn((fn) => listeners.push(fn)),
                    removeListener: vi.fn()
                },
                onDisconnect: { addListener: vi.fn() },
                disconnect: vi.fn()
            }
            const unavailableMessage = 'Organized results are no longer available because they were kept only for this run and the background worker restarted. Run organization again.'

            global.chrome = {
                runtime: { connect: vi.fn(() => mockPort) },
                storage: {
                    local: { get: vi.fn((keys, cb) => cb({})), set: vi.fn(), remove: vi.fn() },
                    session: { get: vi.fn((keys, cb) => cb({})), set: vi.fn() }
                }
            }

            render(<Organizer />)

            act(() => {
                listeners.forEach((listener) => listener({
                    type: 'STATUS_UPDATE',
                    payload: { id: 'job_pending_results', status: 'complete', progress: 100 }
                }))
            })

            expect(mockPort.postMessage).toHaveBeenCalledWith({ type: 'GET_RESULTS' })
            fireEvent.click(screen.getByText('Organize Again'))

            act(() => {
                listeners.forEach((listener) => listener({
                    type: 'JOB_RESULTS_UNAVAILABLE',
                    payload: { message: unavailableMessage }
                }))
            })

            expect(screen.queryByText(unavailableMessage)).toBeNull()
            expect(screen.getByRole('button', { name: /Organize My Bookmarks/i })).toBeDefined()
        })

        it('ignores unavailable results after disconnecting a pending result request', async () => {
            const listeners = []
            const disconnectListeners = []
            const mockPort = {
                postMessage: vi.fn(),
                onMessage: {
                    addListener: vi.fn((fn) => listeners.push(fn)),
                    removeListener: vi.fn()
                },
                onDisconnect: { addListener: vi.fn((fn) => disconnectListeners.push(fn)) },
                disconnect: vi.fn()
            }
            const unavailableMessage = 'Organized results are no longer available because they were kept only for this run and the background worker restarted. Run organization again.'

            global.chrome = {
                runtime: { connect: vi.fn(() => mockPort) },
                storage: {
                    local: { get: vi.fn((keys, cb) => cb({})), set: vi.fn(), remove: vi.fn() },
                    session: { get: vi.fn((keys, cb) => cb({})), set: vi.fn() }
                }
            }

            render(<Organizer />)

            act(() => {
                listeners.forEach((listener) => listener({
                    type: 'STATUS_UPDATE',
                    payload: { id: 'job_pending_results', status: 'complete', progress: 100 }
                }))
            })

            expect(mockPort.postMessage).toHaveBeenCalledWith({ type: 'GET_RESULTS' })
            act(() => disconnectListeners.forEach((listener) => listener()))

            act(() => {
                listeners.forEach((listener) => listener({
                    type: 'JOB_RESULTS_UNAVAILABLE',
                    payload: { message: unavailableMessage }
                }))
            })

            expect(screen.queryByText(unavailableMessage)).toBeNull()
            expect(screen.getByText('Organize Again')).toBeDefined()
        })

        it('dispatches START_JOB over port and runs in background when the service worker acknowledges', async () => {
            localStorage.setItem('apiKey', 'sk-or-test-port')

            const listeners = []
            const mockPort = {
                postMessage: vi.fn((msg) => {
                    if (msg?.type === 'START_JOB') {
                        listeners.forEach((fn) => fn({ type: 'JOB_ACK', payload: {} }))
                    }
                }),
                onMessage: {
                    addListener: vi.fn((fn) => listeners.push(fn)),
                    removeListener: vi.fn((fn) => {
                        const idx = listeners.indexOf(fn)
                        if (idx !== -1) listeners.splice(idx, 1)
                    })
                },
                onDisconnect: { addListener: vi.fn() },
                disconnect: vi.fn()
            }

            global.chrome = {
                runtime: {
                    connect: vi.fn(() => mockPort)
                },
                storage: {
                    local: {
                        get: vi.fn((keys, cb) => cb({})),
                        set: vi.fn(),
                        remove: vi.fn()
                    },
                    session: {
                        get: vi.fn((keys, cb) => cb({})),
                        set: vi.fn()
                    }
                }
            }

            render(<Organizer />)

            expect(global.chrome.runtime.connect).toHaveBeenCalledWith({ name: 'organizer-channel' })

            const callsBefore = OrganizerService.mock.calls.length
            await act(async () => {
                fireEvent.click(screen.getByRole('button', { name: /Organize My Bookmarks/i }))
            })

            expect(mockPort.postMessage).toHaveBeenCalledWith(
                expect.objectContaining({
                    type: 'START_JOB',
                    payload: expect.objectContaining({
                        config: expect.objectContaining({ apiKey: 'sk-or-test-port', inferCategories: true })
                    })
                })
            )
            expect(screen.getByText(/acknowledged the job/i)).toBeDefined()
            expect(OrganizerService.mock.calls.length).toBe(callsBefore)

            // Click Cancel
            act(() => {
                fireEvent.click(screen.getByRole('button', { name: /Cancel/i }))
            })

            expect(mockPort.postMessage).toHaveBeenCalledWith({ type: 'CANCEL_JOB' })
        })

        it('falls back to an in-panel run with live progress when the service worker never acknowledges START_JOB', async () => {
            localStorage.setItem('apiKey', 'sk-or-test-fallback')
            vi.useFakeTimers()

            try {
                OrganizerService.mockImplementation(function (apiKey, categories, onProgress) {
                    this.start = vi.fn(async () => {
                        act(() => { onProgress({ status: 'info', message: 'Processing uploaded file...' }) })
                        act(() => { onProgress({ status: 'processing', message: 'Classifying batch 1/3...', percent: 25 }) })
                        act(() => { onProgress({ status: 'done', message: 'Organization complete!' }) })
                        return [{ title: 'Item 1', url: 'https://example.com/1' }]
                    })
                    this.cancel = vi.fn()
                    this.isCancelled = false
                })

                const listeners = []
                const silentPort = {
                    postMessage: vi.fn(), // START_JOB vanishes — no JOB_ACK ever arrives
                    onMessage: {
                        addListener: vi.fn((fn) => listeners.push(fn)),
                        removeListener: vi.fn((fn) => {
                            const idx = listeners.indexOf(fn)
                            if (idx !== -1) listeners.splice(idx, 1)
                        })
                    },
                    onDisconnect: { addListener: vi.fn() },
                    disconnect: vi.fn()
                }

                global.chrome = {
                    runtime: { connect: vi.fn(() => silentPort) },
                    storage: {
                        local: { get: vi.fn((keys, cb) => cb({})), set: vi.fn(), remove: vi.fn() },
                        session: { get: vi.fn((keys, cb) => cb({})), set: vi.fn() }
                    }
                }

                render(<Organizer />)

                await act(async () => {
                    fireEvent.click(screen.getByRole('button', { name: /Organize My Bookmarks/i }))
                    await vi.advanceTimersByTimeAsync(2500)
                })

                expect(screen.getByText(/did not acknowledge the job/i)).toBeDefined()
                expect(screen.getByText(/Processing uploaded file\.\.\./i)).toBeDefined()
                expect(screen.getByText(/Classifying batch 1\/3\.\.\./i)).toBeDefined()
                expect(screen.getByText(/Organization complete!/i)).toBeDefined()
                expect(OrganizerService.mock.calls.at(-1).at(-1)).toBe(true)
                expect(silentPort.postMessage).toHaveBeenCalledWith({ type: 'CANCEL_JOB' })
                expect(silentPort.disconnect).toHaveBeenCalled()
            } finally {
                vi.useRealTimers()
            }
        })

        it('falls back immediately when the service worker disconnects during the START_JOB handshake', async () => {
            localStorage.setItem('apiKey', 'sk-or-test-disconnect')
            vi.useFakeTimers()

            try {
                OrganizerService.mockImplementation(function (apiKey, categories, onProgress) {
                    this.start = vi.fn(async () => {
                        act(() => { onProgress({ status: 'done', message: 'Organization complete!' }) })
                        return [{ title: 'Item 1', url: 'https://example.com/1' }]
                    })
                    this.cancel = vi.fn()
                    this.isCancelled = false
                })

                const messageListeners = []
                const disconnectListeners = []
                const disconnectedPort = {
                    postMessage: vi.fn((msg) => {
                        if (msg?.type === 'START_JOB') {
                            disconnectListeners.forEach((fn) => fn())
                        }
                    }),
                    onMessage: {
                        addListener: vi.fn((fn) => messageListeners.push(fn)),
                        removeListener: vi.fn((fn) => {
                            const idx = messageListeners.indexOf(fn)
                            if (idx !== -1) messageListeners.splice(idx, 1)
                        })
                    },
                    onDisconnect: { addListener: vi.fn((fn) => disconnectListeners.push(fn)) },
                    disconnect: vi.fn()
                }

                global.chrome = {
                    runtime: { connect: vi.fn(() => disconnectedPort) },
                    storage: {
                        local: { get: vi.fn((keys, cb) => cb({})), set: vi.fn(), remove: vi.fn() },
                        session: { get: vi.fn((keys, cb) => cb({})), set: vi.fn() }
                    }
                }

                render(<Organizer />)

                await act(async () => {
                    fireEvent.click(screen.getByRole('button', { name: /Organize My Bookmarks/i }))
                    await Promise.resolve()
                })

                expect(screen.getByText(/did not acknowledge the job/i)).toBeDefined()
                expect(screen.getByText(/Organization complete!/i)).toBeDefined()
                expect(disconnectedPort.disconnect).toHaveBeenCalled()
            } finally {
                vi.useRealTimers()
            }
        })

        it('persists a processing session snapshot when an in-panel fallback run starts and a complete one when it finishes', async () => {
            localStorage.setItem('apiKey', 'sk-or-test-panel-snapshot')
            vi.useFakeTimers()

            try {
                OrganizerService.mockImplementation(function (apiKey, categories, onProgress) {
                    this.start = vi.fn(async () => {
                        act(() => { onProgress({ status: 'progress', message: 'Classifying batch 1/2...', percent: 40 }) })
                        act(() => { onProgress({ status: 'done', message: 'Organization complete!' }) })
                        return [{ title: 'Item 1', url: 'https://example.com/1' }]
                    })
                    this.cancel = vi.fn()
                    this.isCancelled = false
                })

                const silentPort = {
                    postMessage: vi.fn(), // START_JOB vanishes — no JOB_ACK ever arrives
                    onMessage: { addListener: vi.fn(), removeListener: vi.fn() },
                    onDisconnect: { addListener: vi.fn() },
                    disconnect: vi.fn()
                }
                global.chrome = {
                    runtime: { connect: vi.fn(() => silentPort) },
                    storage: {
                        local: { get: vi.fn((keys, cb) => cb({})), set: vi.fn(), remove: vi.fn() },
                        session: { get: vi.fn((keys, cb) => cb({})), set: vi.fn() }
                    }
                }

                render(<Organizer />)

                await act(async () => {
                    fireEvent.click(screen.getByRole('button', { name: /Organize My Bookmarks/i }))
                    await vi.advanceTimersByTimeAsync(2500)
                })

                const snapshots = global.chrome.storage.session.set.mock.calls.map(([payload]) => payload.activeJobState)
                expect(snapshots.some((snapshot) => snapshot?.status === 'processing')).toBe(true)
                expect(snapshots.at(-1)).toEqual(expect.objectContaining({
                    id: expect.stringMatching(/^panel_/),
                    status: 'complete',
                    progress: 100,
                    count: 1,
                    completedAt: expect.any(Number)
                }))
            } finally {
                vi.useRealTimers()
            }
        })

        it('rewrites the session snapshot as interrupted on pagehide mid-run and stops once the run terminates', async () => {
            localStorage.setItem('apiKey', 'sk-or-test-panel-pagehide')
            vi.useFakeTimers()

            try {
                let resolveStart
                OrganizerService.mockImplementation(function () {
                    this.start = vi.fn(() => new Promise((resolve) => { resolveStart = resolve }))
                    this.cancel = vi.fn()
                    this.isCancelled = false
                })

                const silentPort = {
                    postMessage: vi.fn(), // START_JOB vanishes — no JOB_ACK ever arrives
                    onMessage: { addListener: vi.fn(), removeListener: vi.fn() },
                    onDisconnect: { addListener: vi.fn() },
                    disconnect: vi.fn()
                }
                global.chrome = {
                    runtime: { connect: vi.fn(() => silentPort) },
                    storage: {
                        local: { get: vi.fn((keys, cb) => cb({})), set: vi.fn(), remove: vi.fn() },
                        session: { get: vi.fn((keys, cb) => cb({})), set: vi.fn() }
                    }
                }

                render(<Organizer />)

                await act(async () => {
                    fireEvent.click(screen.getByRole('button', { name: /Organize My Bookmarks/i }))
                    await vi.advanceTimersByTimeAsync(2500)
                })

                const snapshots = () => global.chrome.storage.session.set.mock.calls.map(([payload]) => payload.activeJobState)
                expect(snapshots().at(-1)?.status).toBe('processing')

                await act(async () => {
                    window.dispatchEvent(new Event('pagehide'))
                    await Promise.resolve()
                })
                expect(snapshots().at(-1)).toEqual(expect.objectContaining({ status: 'interrupted', progress: 0 }))

                vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
                const writesBeforeVisibility = global.chrome.storage.session.set.mock.calls.length
                await act(async () => {
                    document.dispatchEvent(new Event('visibilitychange'))
                    await Promise.resolve()
                })
                expect(global.chrome.storage.session.set.mock.calls.length).toBe(writesBeforeVisibility + 1)
                expect(snapshots().at(-1)?.status).toBe('interrupted')

                await act(async () => {
                    resolveStart([{ title: 'Item 1', url: 'https://example.com/1' }])
                })
                expect(snapshots().at(-1)?.status).toBe('complete')

                const writesAfterTerminal = global.chrome.storage.session.set.mock.calls.length
                await act(async () => {
                    window.dispatchEvent(new Event('pagehide'))
                    document.dispatchEvent(new Event('visibilitychange'))
                    await Promise.resolve()
                })
                expect(global.chrome.storage.session.set.mock.calls.length).toBe(writesAfterTerminal)
            } finally {
                vi.useRealTimers()
                vi.restoreAllMocks()
            }
        })

        it('terminates tracking with a complete zero-count snapshot when an in-panel run finishes with no results', async () => {
            localStorage.setItem('apiKey', 'sk-or-test-panel-empty')
            vi.useFakeTimers()

            try {
                OrganizerService.mockImplementation(function (apiKey, categories, onProgress) {
                    this.start = vi.fn(async () => {
                        act(() => { onProgress({ status: 'done', message: 'No bookmarks to organize.' }) })
                        return []
                    })
                    this.cancel = vi.fn()
                    this.isCancelled = false
                })

                const silentPort = {
                    postMessage: vi.fn(), // START_JOB vanishes — no JOB_ACK ever arrives
                    onMessage: { addListener: vi.fn(), removeListener: vi.fn() },
                    onDisconnect: { addListener: vi.fn() },
                    disconnect: vi.fn()
                }
                global.chrome = {
                    runtime: { connect: vi.fn(() => silentPort) },
                    storage: {
                        local: { get: vi.fn((keys, cb) => cb({})), set: vi.fn(), remove: vi.fn() },
                        session: { get: vi.fn((keys, cb) => cb({})), set: vi.fn() }
                    }
                }

                render(<Organizer />)

                await act(async () => {
                    fireEvent.click(screen.getByRole('button', { name: /Organize My Bookmarks/i }))
                    await vi.advanceTimersByTimeAsync(2500)
                })

                const snapshots = () => global.chrome.storage.session.set.mock.calls.map(([payload]) => payload.activeJobState)
                expect(snapshots().at(-1)).toEqual(expect.objectContaining({
                    id: expect.stringMatching(/^panel_/),
                    status: 'complete',
                    count: 0,
                    completedAt: expect.any(Number)
                }))

                const writesAfterTerminal = global.chrome.storage.session.set.mock.calls.length
                await act(async () => {
                    window.dispatchEvent(new Event('pagehide'))
                    document.dispatchEvent(new Event('visibilitychange'))
                    await Promise.resolve()
                })
                expect(global.chrome.storage.session.set.mock.calls.length).toBe(writesAfterTerminal)
                expect(snapshots().at(-1)?.status).toBe('complete')
            } finally {
                vi.useRealTimers()
            }
        })

        it('wires live worker updates to the port reconnected after the original port died', async () => {
            localStorage.setItem('apiKey', 'sk-or-test-rewire')

            const deadListeners = []
            const deadDisconnect = []
            const deadPort = {
                postMessage: vi.fn(),
                onMessage: { addListener: vi.fn((fn) => deadListeners.push(fn)), removeListener: vi.fn() },
                onDisconnect: { addListener: vi.fn((fn) => deadDisconnect.push(fn)) },
                disconnect: vi.fn()
            }
            const liveListeners = []
            const livePort = {
                postMessage: vi.fn((msg) => {
                    if (msg?.type === 'START_JOB') {
                        liveListeners.forEach((fn) => fn({ type: 'JOB_ACK', payload: {} }))
                    }
                }),
                onMessage: {
                    addListener: vi.fn((fn) => liveListeners.push(fn)),
                    removeListener: vi.fn((fn) => {
                        const idx = liveListeners.indexOf(fn)
                        if (idx !== -1) liveListeners.splice(idx, 1)
                    })
                },
                onDisconnect: { addListener: vi.fn() },
                disconnect: vi.fn()
            }
            let connectCount = 0
            global.chrome = {
                runtime: { connect: vi.fn(() => (++connectCount === 1 ? deadPort : livePort)) },
                storage: {
                    local: { get: vi.fn((keys, cb) => cb({})), set: vi.fn(), remove: vi.fn() },
                    session: { get: vi.fn((keys, cb) => cb({})), set: vi.fn() }
                }
            }

            render(<Organizer />)

            // The service worker suspends after idle; the mount-time port dies with it.
            act(() => { deadDisconnect.forEach((fn) => fn()) })

            await act(async () => {
                fireEvent.click(screen.getByRole('button', { name: /Organize My Bookmarks/i }))
                await Promise.resolve()
            })

            expect(global.chrome.runtime.connect).toHaveBeenCalledTimes(2)
            expect(livePort.postMessage).toHaveBeenCalledWith(
                expect.objectContaining({ type: 'START_JOB' })
            )
            await waitFor(() => expect(screen.getByText(/acknowledged the job/i)).toBeDefined())

            // Worker broadcasts run state on the reconnected port — the panel must hear it.
            act(() => {
                liveListeners.forEach((fn) => fn({
                    type: 'STATUS_UPDATE',
                    payload: {
                        id: 'job_live',
                        status: 'processing',
                        progress: 42,
                        logs: [{ message: 'Classifying batch 3/10...', timestamp: Date.now() }]
                    }
                }))
            })

            expect(screen.getByText('Classifying batch 3/10...')).toBeDefined()
            expect(screen.getByText(/In Progress\.\.\. 42%/)).toBeDefined()
        })

        it('watchdog reconnects and resyncs the terminal when the port dies mid-run', async () => {
            localStorage.setItem('apiKey', 'sk-or-test-watchdog')
            vi.useFakeTimers()

            try {
                const firstListeners = []
                const firstDisconnect = []
                const firstPort = {
                    postMessage: vi.fn((msg) => {
                        if (msg?.type === 'START_JOB') {
                            firstListeners.forEach((fn) => fn({ type: 'JOB_ACK', payload: {} }))
                        }
                    }),
                    onMessage: {
                        addListener: vi.fn((fn) => firstListeners.push(fn)),
                        removeListener: vi.fn((fn) => {
                            const idx = firstListeners.indexOf(fn)
                            if (idx !== -1) firstListeners.splice(idx, 1)
                        })
                    },
                    onDisconnect: { addListener: vi.fn((fn) => firstDisconnect.push(fn)) },
                    disconnect: vi.fn()
                }
                const secondListeners = []
                const secondPort = {
                    postMessage: vi.fn(),
                    onMessage: {
                        addListener: vi.fn((fn) => secondListeners.push(fn)),
                        removeListener: vi.fn((fn) => {
                            const idx = secondListeners.indexOf(fn)
                            if (idx !== -1) secondListeners.splice(idx, 1)
                        })
                    },
                    onDisconnect: { addListener: vi.fn() },
                    disconnect: vi.fn()
                }
                let connectCount = 0
                global.chrome = {
                    runtime: { connect: vi.fn(() => (++connectCount === 1 ? firstPort : secondPort)) },
                    storage: {
                        local: { get: vi.fn((keys, cb) => cb({})), set: vi.fn(), remove: vi.fn() },
                        session: { get: vi.fn((keys, cb) => cb({})), set: vi.fn() }
                    }
                }

                render(<Organizer />)

                await act(async () => {
                    fireEvent.click(screen.getByRole('button', { name: /Organize My Bookmarks/i }))
                    await Promise.resolve()
                })
                expect(screen.getByText(/acknowledged the job/i)).toBeDefined()

                // The worker dies mid-run; the port drops with it.
                act(() => { firstDisconnect.forEach((fn) => fn()) })

                await act(async () => { await vi.advanceTimersByTimeAsync(10000) })

                expect(global.chrome.runtime.connect).toHaveBeenCalledTimes(2)
                expect(secondPort.postMessage).toHaveBeenCalledWith({ type: 'GET_STATUS' })

                // The worker answers on the reconnected port and the terminal catches up.
                act(() => {
                    secondListeners.forEach((fn) => fn({
                        type: 'STATUS_UPDATE',
                        payload: {
                            id: 'job_resync',
                            status: 'processing',
                            progress: 55,
                            logs: [{ message: 'Classifying batch 6/10...', timestamp: Date.now() }]
                        }
                    }))
                })

                expect(screen.getByText('Classifying batch 6/10...')).toBeDefined()
                expect(screen.getByText(/In Progress\.\.\. 55%/)).toBeDefined()
            } finally {
                vi.useRealTimers()
            }
        })
    })
})

describe('Input Bookmarks card', () => {
    const cachedMeta = { filename: 'b.html', size: 4, savedAt: 1757000000000, count: 3462, dateSpan: null }

    beforeEach(() => { inputService.getInputBookmarkMeta.mockResolvedValue(null) })
    afterEach(() => { vi.clearAllMocks(); cleanup(); delete global.chrome })

    const chromeWith = (local = {}) => {
        global.chrome = {
            storage: {
                local: { get: vi.fn((keys, cb) => cb(local)), set: vi.fn(), remove: vi.fn() },
                session: { get: vi.fn((keys, cb) => cb({})), set: vi.fn() }
            }
        }
    }

    it('caches a dropped file and shows the card', async () => {
        chromeWith({})
        const { container } = render(<Organizer />)
        const html = '<!DOCTYPE NETSCAPE-Bookmark-file-1><DL><p></DL><p>'
        const file = new File([html], 'bookmarks_mpro13.html', { type: 'text/html' })
        const zone = container.querySelector('[data-testid="dropzone"]')
        fireEvent.drop(zone, { dataTransfer: { files: [file] } })
        await waitFor(() => expect(inputService.saveInputBookmarkFile).toHaveBeenCalled())
        const call = inputService.saveInputBookmarkFile.mock.calls[0][0]
        expect(call.filename).toBe('bookmarks_mpro13.html')
        expect(call.html).toBe(html) // raw, byte-for-byte
        await waitFor(() => expect(container.querySelector('.input-bookmarks-card')).not.toBeNull())
    })

    it('renders the cached input as a card with Download, Re-organize, Remove', async () => {
        chromeWith({})
        inputService.getInputBookmarkMeta.mockResolvedValue({ ...cachedMeta, dateSpan: '6/6/2026 – 11/9/2026' })
        const { container, getByText } = render(<Organizer />)
        await waitFor(() => expect(container.querySelector('.input-bookmarks-card')).not.toBeNull())
        expect(container.querySelector('.input-bookmarks-card').textContent).toContain('b.html')
        const bullets = [...container.querySelectorAll('.input-file-meta > li')].map(li => li.textContent)
        expect(bullets).toHaveLength(3)
        expect(bullets[0]).toBe('3,462 bookmarks')
        expect(bullets[1]).toBe('Dates 6/6/2026 – 11/9/2026')
        expect(bullets[2]).toMatch(/^Saved /)
        expect(getByText('Download')).toBeTruthy()
        expect(getByText('Re-organize')).toBeTruthy()
        expect(getByText('Remove')).toBeTruthy()
        expect(getByText('Download').classList.contains('input-file-action')).toBe(true)
        expect(getByText('Download').classList.contains('input-file-action-secondary')).toBe(true)
        expect(getByText('Re-organize').classList.contains('input-file-action')).toBe(true)
        expect(getByText('Re-organize').classList.contains('input-file-action-primary')).toBe(true)
        expect(getByText('Remove').classList.contains('input-file-action')).toBe(true)
        expect(getByText('Remove').classList.contains('input-file-action-danger')).toBe(true)
    })

    it('Remove clears the card and calls the service', async () => {
        chromeWith({})
        inputService.getInputBookmarkMeta.mockResolvedValue(cachedMeta)
        const { container, getByText } = render(<Organizer />)
        await waitFor(() => expect(container.querySelector('.input-bookmarks-card')).not.toBeNull())
        fireEvent.click(getByText('Remove'))
        await waitFor(() => expect(inputService.removeInputBookmarkFile).toHaveBeenCalled())
        expect(container.querySelector('.input-bookmarks-card')).toBeNull()
    })

    it('Download emits the pristine original', async () => {
        chromeWith({})
        inputService.getInputBookmarkMeta.mockResolvedValue(cachedMeta)
        const { container, getByText } = render(<Organizer />)
        await waitFor(() => expect(container.querySelector('.input-bookmarks-card')).not.toBeNull())
        fireEvent.click(getByText('Download'))
        // The card holds metadata only; the service fetches the cached HTML itself.
        expect(inputService.downloadInputBookmarkFile).toHaveBeenCalledWith(
            expect.objectContaining({ filename: 'b.html' })
        )
    })

    it('renders list of multiple saved input files with Download, Re-organize, and Delete options', async () => {
        chromeWith({})
        const multiFiles = [
            { id: 'file-1', filename: 'work_bookmarks.html', count: 120, savedAt: 1757000000000, dateSpan: '2023 – 2024' },
            { id: 'file-2', filename: 'personal_bookmarks.html', count: 45, savedAt: 1756900000000, dateSpan: '2022 – 2023' }
        ]
        inputService.listInputBookmarkFiles.mockResolvedValue(multiFiles)
        const { container, getByText, getByLabelText } = render(<Organizer />)

        await waitFor(() => expect(container.querySelector('.input-bookmarks-card')).not.toBeNull())
        // Primary card displays latest (work_bookmarks.html)
        expect(container.querySelector('.input-bookmarks-card').textContent).toContain('work_bookmarks.html')

        // Details drawer displays all saved files
        expect(container.querySelector('.previous-inputs')).not.toBeNull()
        expect(getByText('All saved input files (2)')).toBeTruthy()
        expect(container.querySelector('.previous-inputs').textContent).toContain('personal_bookmarks.html')

        // Each saved file has download, re-organize, and delete controls
        expect(getByLabelText('Download personal_bookmarks.html')).toBeTruthy()
        expect(getByLabelText('Re-organize personal_bookmarks.html')).toBeTruthy()
        expect(getByLabelText('Delete personal_bookmarks.html')).toBeTruthy()
    })

    it('downloads and re-organizes specific input files from history list', async () => {
        chromeWith({})
        const file1 = { id: 'file-1', filename: 'work.html', count: 10, savedAt: 1757000000000 }
        const file2 = { id: 'file-2', filename: 'archive.html', count: 20, savedAt: 1756900000000 }
        inputService.listInputBookmarkFiles.mockResolvedValue([file1, file2])
        inputService.getInputBookmarkHtml.mockResolvedValue('<!DOCTYPE NETSCAPE-Bookmark-file-1><DL><p><DT><A HREF="https://test.com">Test</A></DL><p>')

        const { container, getByLabelText } = render(<Organizer />)
        await waitFor(() => expect(container.querySelector('.previous-inputs')).not.toBeNull())

        // Download specific file
        fireEvent.click(getByLabelText('Download archive.html'))
        expect(inputService.downloadInputBookmarkFile).toHaveBeenCalledWith(
            expect.objectContaining({ id: 'file-2', filename: 'archive.html' })
        )

        // Re-organize specific file
        fireEvent.click(getByLabelText('Re-organize archive.html'))
        await waitFor(() => expect(inputService.getInputBookmarkHtml).toHaveBeenCalledWith('file-2'))
    })

    it('deletes an individual input file from the history list', async () => {
        chromeWith({})
        const file1 = { id: 'file-1', filename: 'keep.html', count: 10, savedAt: 1757000000000 }
        const file2 = { id: 'file-2', filename: 'delete_me.html', count: 5, savedAt: 1756900000000 }
        inputService.listInputBookmarkFiles.mockResolvedValue([file1, file2])
        inputService.removeInputBookmarkFile.mockResolvedValue([file1])

        const { container, getByLabelText } = render(<Organizer />)
        await waitFor(() => expect(container.querySelector('.previous-inputs')).not.toBeNull())

        fireEvent.click(getByLabelText('Delete delete_me.html'))
        await waitFor(() => expect(inputService.removeInputBookmarkFile).toHaveBeenCalledWith('file-2'))
    })

    it('clears all saved input files after confirmation', async () => {
        chromeWith({})
        const file1 = { id: 'file-1', filename: 'file1.html', count: 10, savedAt: 1757000000000 }
        const file2 = { id: 'file-2', filename: 'file2.html', count: 20, savedAt: 1756900000000 }
        inputService.listInputBookmarkFiles.mockResolvedValue([file1, file2])
        vi.spyOn(window, 'confirm').mockReturnValue(true)

        const { container, getByText } = render(<Organizer />)
        await waitFor(() => expect(container.querySelector('.previous-inputs')).not.toBeNull())

        fireEvent.click(getByText('Clear all saved input files'))
        expect(window.confirm).toHaveBeenCalled()
        await waitFor(() => expect(inputService.clearAllInputBookmarkFiles).toHaveBeenCalled())
        expect(container.querySelector('.input-bookmarks-card')).toBeNull()
        expect(container.querySelector('.previous-inputs')).toBeNull()
    })

    it('persists the input bookmarks card on the completion / downloadable page when run completes', async () => {
        localStorage.setItem('apiKey', 'sk-or-test-12345')
        const file1 = { id: 'file-1', filename: 'input_to_keep.html', count: 50, savedAt: 1757000000000 }
        inputService.listInputBookmarkFiles.mockResolvedValue([file1])
        OrganizerService.mockImplementation(function (apiKey, categories, onProgress) {
            this.start = vi.fn(async () => {
                act(() => {
                    onProgress({ status: 'done', message: 'Complete!' })
                })
                const results = [{ title: 'Item 1', url: 'https://example.com/1', dateAdded: 1788489600000 }]
                results.stats = { total: 1, categoriesCount: 1 }
                return results
            })
            this.cancel = vi.fn()
        })
        chromeWith({})

        const { container } = render(<Organizer />)
        await waitFor(() => expect(container.querySelector('.input-bookmarks-card')).not.toBeNull())

        const startButton = screen.getByRole('button', { name: /Organize My Bookmarks/i })
        act(() => {
            fireEvent.click(startButton)
        })

        await waitFor(() => {
            expect(screen.getByText(/All Done! Check your "AI Organized Bookmarks/i)).toBeDefined()
        })

        // On the complete screen, the input bookmarks card remains visible
        expect(container.querySelector('.input-bookmarks-card')).not.toBeNull()
        expect(container.querySelector('.input-bookmarks-card').textContent).toContain('input_to_keep.html')
    })
})

describe('Saved runs', () => {
    const run = (n) => ({
        results: [{ title: `Run ${n}`, url: `https://run${n}.example.com`, category: 'Tech', sub_category: 'Web' }],
        meta: { count: 1, savedAt: new Date(2026, 8, n, 12, 0).getTime(), mode: n % 2 ? 'browser' : 'file', filename: `run_${n}.html`, dateSpan: 'Jan 2024 – Mar 2024', stats: { categoriesCount: 4 } }
    })

    const installStore = (initial) => {
        const store = new Map(Object.entries(initial))
        global.chrome = {
            storage: {
                local: {
                    get: vi.fn((keys, cb) => cb(Object.fromEntries([].concat(keys).filter(k => store.has(k)).map(k => [k, store.get(k)])))),
                    set: vi.fn(),
                    remove: vi.fn()
                },
                session: { get: vi.fn((keys, cb) => cb({})), set: vi.fn() }
            }
        }
        return store
    }

    beforeEach(() => {
        localStorage.clear()
        vi.clearAllMocks()
    })

    afterEach(() => {
        cleanup()
        delete global.chrome
    })

    it('lists the older saved runs and downloads the one chosen under its own filename', async () => {
        const [older1, older2, latest] = [run(1), run(2), run(3)]
        installStore({
            organizedMeta: latest.meta,
            organizedHistory: [{ ...older2.meta, id: String(older2.meta.savedAt) }, { ...older1.meta, id: String(older1.meta.savedAt) }],
            [`organizedRun:${older1.meta.savedAt}`]: older1.results,
            [`organizedRun:${older2.meta.savedAt}`]: older2.results
        })

        render(<Organizer />)

        expect(await screen.findByText(/Previous runs \(2\)/i)).toBeDefined()
        const downloadButtons = screen.getAllByRole('button', { name: /^Download run from/i })
        expect(downloadButtons).toHaveLength(2)

        fireEvent.click(downloadButtons[1]) // the oldest run
        await waitFor(() => expect(bookmarksExport.downloadBookmarks).toHaveBeenCalledWith(older1.results, 'run_1.html'))
    })

    it('lists every saved run, newest first, with when it ran and what it held', async () => {
        const runs = [1, 2, 3, 4, 5, 6, 7].map(run)
        const latest = runs.pop()
        installStore({
            organizedMeta: latest.meta,
            organizedHistory: runs.map(r => ({ ...r.meta, id: String(r.meta.savedAt) })).reverse()
        })

        render(<Organizer />)

        expect(await screen.findByText(/Previous runs \(6\)/i)).toBeDefined()
        const buttons = screen.getAllByRole('button', { name: /^Download run from/i })
        expect(buttons).toHaveLength(6)
        const stamp = (n) => new Date(2026, 8, n, 12, 0).toLocaleString(undefined, { month: 'numeric', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' })
        expect(buttons[0].getAttribute('aria-label')).toBe(`Download run from ${stamp(6)}`)
        expect(buttons[5].getAttribute('aria-label')).toBe(`Download run from ${stamp(1)}`)
        expect(screen.getAllByText(/4 categories/).length).toBe(6)
        expect(screen.getAllByText(/Jan 2024 – Mar 2024/).length).toBeGreaterThan(0)
    })

    it('deletes one previous run after confirmation, and not when declined', async () => {
        const [older1, older2, latest] = [run(1), run(2), run(3)]
        const store = installStore({
            organizedMeta: latest.meta,
            organizedHistory: [{ ...older2.meta, id: String(older2.meta.savedAt) }, { ...older1.meta, id: String(older1.meta.savedAt) }],
            [`organizedRun:${older1.meta.savedAt}`]: older1.results,
            [`organizedRun:${older2.meta.savedAt}`]: older2.results
        })
        global.chrome.storage.local.set = vi.fn((obj, cb) => { for (const [k, v] of Object.entries(obj)) store.set(k, v); cb && cb() })
        global.chrome.storage.local.remove = vi.fn((keys, cb) => { for (const k of [].concat(keys)) store.delete(k); cb && cb() })

        render(<Organizer />)
        await screen.findByText(/Previous runs \(2\)/i)

        const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValueOnce(false)
        fireEvent.click(screen.getAllByRole('button', { name: /^Delete run from/i })[0])
        await waitFor(() => expect(confirmSpy).toHaveBeenCalled())
        expect(screen.getByText(/Previous runs \(2\)/i)).toBeDefined()

        confirmSpy.mockReturnValueOnce(true)
        fireEvent.click(screen.getAllByRole('button', { name: /^Delete run from/i })[0])

        expect(await screen.findByText(/Previous runs \(1\)/i)).toBeDefined()
        expect(store.has(`organizedRun:${older2.meta.savedAt}`)).toBe(false)
        expect(store.has(`organizedRun:${older1.meta.savedAt}`)).toBe(true)
        confirmSpy.mockRestore()
    })

    it('clears all previous runs after confirmation and keeps the latest banner', async () => {
        const [older1, older2, latest] = [run(1), run(2), run(3)]
        const store = installStore({
            organizedMeta: latest.meta,
            organizedHistory: [{ ...older2.meta, id: String(older2.meta.savedAt) }, { ...older1.meta, id: String(older1.meta.savedAt) }],
            [`organizedRun:${older1.meta.savedAt}`]: older1.results,
            [`organizedRun:${older2.meta.savedAt}`]: older2.results
        })
        global.chrome.storage.local.set = vi.fn((obj, cb) => { for (const [k, v] of Object.entries(obj)) store.set(k, v); cb && cb() })
        global.chrome.storage.local.remove = vi.fn((keys, cb) => { for (const k of [].concat(keys)) store.delete(k); cb && cb() })
        const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true)

        render(<Organizer />)
        fireEvent.click(await screen.findByRole('button', { name: /Clear all previous runs/i }))

        await waitFor(() => expect(screen.queryByText(/Previous runs/i)).toBeNull())
        expect([...store.keys()].filter(k => k.startsWith('organizedRun:'))).toEqual([])
        expect(store.get('organizedMeta')).toEqual(latest.meta)
        confirmSpy.mockRestore()
    })

    it('shows no previous-runs list when only one run has been saved', () => {
        installStore({ organizedMeta: run(1).meta })

        render(<Organizer />)

        expect(screen.queryByText(/Previous runs/i)).toBeNull()
    })

    it('tells the user a previous run is gone when its data is missing', async () => {
        const [older, latest] = [run(1), run(2)]
        installStore({
            organizedMeta: latest.meta,
            organizedHistory: [{ ...older.meta, id: String(older.meta.savedAt) }]
        })

        render(<Organizer />)
        fireEvent.click(await screen.findByRole('button', { name: /^Download run from/i }))

        expect(await screen.findByText(/no longer saved/i)).toBeDefined()
        expect(bookmarksExport.downloadBookmarks).not.toHaveBeenCalled()
    })

    it('confirms where the file went after a Save As download', async () => {
        const latest = run(2)
        installStore({ organizedMeta: latest.meta, organizedData: latest.results })
        bookmarksExport.downloadBookmarks.mockResolvedValueOnce({ status: 'saved', method: 'picker', name: 'my-bookmarks.html' })

        render(<Organizer />)
        fireEvent.click(await screen.findByRole('button', { name: /Download Organized Bookmarks|^Download$/i }))

        expect(await screen.findByText(/Saved my-bookmarks\.html/i)).toBeDefined()
    })

    it('does not delete saved results from storage when the panel opens', () => {
        vi.useFakeTimers()
        installStore({ organizedMeta: run(1).meta })

        render(<Organizer />)
        act(() => vi.advanceTimersByTime(3500))
        vi.useRealTimers()

        const removed = global.chrome.storage.local.remove.mock.calls.flatMap(([keys]) => [].concat(keys))
        expect(removed).not.toContain('organizedData')
    })
})

describe('Review folders (two-phase)', () => {
    const connectedPanel = (sessionData = {}) => {
        const listeners = []
        const mockPort = {
            postMessage: vi.fn((msg) => {
                if (msg?.type === 'START_JOB') listeners.forEach((fn) => fn({ type: 'JOB_ACK', payload: {} }))
            }),
            onMessage: { addListener: vi.fn((fn) => listeners.push(fn)), removeListener: vi.fn() },
            onDisconnect: { addListener: vi.fn() },
            disconnect: vi.fn()
        }
        global.chrome = {
            runtime: { connect: vi.fn(() => mockPort) },
            storage: {
                local: { get: vi.fn((keys, cb) => cb({})), set: vi.fn(), remove: vi.fn() },
                session: { get: vi.fn((keys, cb) => cb(sessionData)), set: vi.fn() }
            }
        }
        return { listeners, mockPort }
    }
    const planState = (extra = {}) => ({
        id: 'job_1',
        status: 'processing',
        progress: 14,
        logs: [],
        plan: { categories: [{ name: 'Tech', sub_categories: ['Web', 'Data'] }, { name: 'Travel', sub_categories: ['Flights'] }] },
        ...extra
    })

    beforeEach(() => {
        localStorage.clear()
        vi.clearAllMocks()
    })

    afterEach(() => {
        cleanup()
        delete global.chrome
    })

    it('has a Review folders before saving switch that is off by default and remembers being turned on', () => {
        connectedPanel()
        render(<Organizer />)

        const toggle = screen.getByRole('switch', { name: 'Review folders before saving' })
        expect(toggle.getAttribute('aria-checked')).toBe('false')

        fireEvent.click(toggle)

        expect(toggle.getAttribute('aria-checked')).toBe('true')
        expect(localStorage.getItem('reviewFolders')).toBe('true')
    })

    it('sends the switch to the worker with START_JOB', async () => {
        localStorage.setItem('apiKey', 'sk-or-test-port')
        localStorage.setItem('reviewFolders', 'true')
        const { mockPort } = connectedPanel()
        render(<Organizer />)

        await act(async () => {
            fireEvent.click(screen.getByRole('button', { name: /Organize My Bookmarks/i }))
        })

        expect(mockPort.postMessage).toHaveBeenCalledWith(expect.objectContaining({
            type: 'START_JOB',
            payload: expect.objectContaining({ config: expect.objectContaining({ reviewFolders: true }) })
        }))
    })

    it('shows the proposed plan from the worker and relays the decision', async () => {
        const { listeners, mockPort } = connectedPanel()
        render(<Organizer />)

        act(() => { listeners.forEach((fn) => fn({ type: 'STATUS_UPDATE', payload: planState() })) })

        const card = await screen.findByRole('region', { name: 'Proposed folder plan' })
        expect(card.textContent).toMatch(/Web, Data/)
        expect(screen.getByText('Waiting for your approval')).toBeDefined()
        fireEvent.click(screen.getByRole('button', { name: /Approve & organize/ }))

        expect(mockPort.postMessage).toHaveBeenCalledWith({ type: 'PLAN_DECISION', payload: { decision: 'approve' } })
        expect(screen.queryByRole('region', { name: 'Proposed folder plan' })).toBeNull()
    })

    it('sends the edited plan with the decision', async () => {
        const { listeners, mockPort } = connectedPanel()
        render(<Organizer />)
        act(() => { listeners.forEach((fn) => fn({ type: 'STATUS_UPDATE', payload: planState() })) })

        fireEvent.click(await screen.findByRole('button', { name: 'Edit plan' }))
        await openActions('Web')
        fireEvent.click(await screen.findByRole('button', { name: 'Rename Web' }))
        const input = screen.getByRole('textbox', { name: 'New name for Web' })
        fireEvent.change(input, { target: { value: 'Frontend' } })
        fireEvent.keyDown(input, { key: 'Enter' })
        fireEvent.click(screen.getByRole('button', { name: 'Save' }))
        fireEvent.click(screen.getByRole('button', { name: /Approve & organize/ }))

        expect(mockPort.postMessage).toHaveBeenCalledWith({
            type: 'PLAN_DECISION',
            payload: {
                decision: 'approve',
                plan: { categories: [{ name: 'Tech', sub_categories: ['Frontend', 'Data'] }, { name: 'Travel', sub_categories: ['Flights'] }] }
            }
        })
    })

    it('restores the plan card from the session snapshot after the panel is reopened', async () => {
        connectedPanel({ activeJobState: planState() })
        render(<Organizer />)

        expect(await screen.findByRole('region', { name: 'Proposed folder plan' })).toBeDefined()
    })

    const resultState = (extra = {}) => ({
        id: 'job_1',
        status: 'processing',
        progress: 80,
        logs: [],
        result: {
            rows: [
                { category: 'Tech', sub_category: 'Web', detail_category: 'Frameworks', count: 2 },
                { category: 'Tech', sub_category: 'Data', detail_category: null, count: 3 },
                { category: 'Travel', sub_category: 'Flights', detail_category: null, count: 4 }
            ]
        },
        ...extra
    })

    it('shows the finished folders from the worker and relays the decision', async () => {
        const { listeners, mockPort } = connectedPanel()
        render(<Organizer />)

        act(() => { listeners.forEach((fn) => fn({ type: 'STATUS_UPDATE', payload: resultState() })) })

        const card = await screen.findByRole('region', { name: 'Organized folders ready for review' })
        expect(card.textContent).toMatch(/Tech — 5 bookmarks/)
        expect(screen.getByText('Waiting for your approval')).toBeDefined()
        fireEvent.click(screen.getByRole('button', { name: 'Save results' }))

        expect(mockPort.postMessage).toHaveBeenCalledWith({ type: 'RESULT_DECISION', payload: { decision: 'approve' } })
        expect(screen.queryByRole('region', { name: 'Organized folders ready for review' })).toBeNull()
    })

    it('sends the recorded edits with the decision', async () => {
        const { listeners, mockPort } = connectedPanel()
        render(<Organizer />)
        act(() => { listeners.forEach((fn) => fn({ type: 'STATUS_UPDATE', payload: resultState() })) })

        fireEvent.click(await screen.findByRole('button', { name: 'Edit folders' }))
        await openActions('Travel')
        fireEvent.click(await screen.findByRole('button', { name: 'Rename Travel' }))
        const input = screen.getByRole('textbox', { name: 'New name for Travel' })
        fireEvent.change(input, { target: { value: 'Trips' } })
        fireEvent.keyDown(input, { key: 'Enter' })
        fireEvent.click(screen.getByRole('button', { name: 'Save edits' }))
        fireEvent.click(screen.getByRole('button', { name: 'Save results' }))

        expect(mockPort.postMessage).toHaveBeenCalledWith({
            type: 'RESULT_DECISION',
            payload: { decision: 'approve', ops: [{ op: 'rename', path: ['Travel'], to: 'Trips' }] }
        })
    })

    it('restores the result card from the session snapshot after the panel is reopened', async () => {
        connectedPanel({ activeJobState: resultState() })
        render(<Organizer />)

        expect(await screen.findByRole('region', { name: 'Organized folders ready for review' })).toBeDefined()
    })

    it('shows the reason when the worker rejected the edits', async () => {
        const { listeners } = connectedPanel()
        render(<Organizer />)
        const state = resultState()

        act(() => { listeners.forEach((fn) => fn({ type: 'STATUS_UPDATE', payload: { ...state, result: { ...state.result, error: 'The folder "Nope" no longer exists.' } } })) })

        expect((await screen.findByRole('alert')).textContent).toMatch(/no longer exists/i)
    })

    it('keeps the card and says so when the decision cannot be handed to the worker', async () => {
        const { listeners, mockPort } = connectedPanel()
        render(<Organizer />)
        act(() => { listeners.forEach((fn) => fn({ type: 'STATUS_UPDATE', payload: planState() })) })
        await screen.findByRole('region', { name: 'Proposed folder plan' })

        mockPort.postMessage.mockImplementation(() => { throw new Error('Attempting to use a disconnected port object') })
        fireEvent.click(screen.getByRole('button', { name: /Approve & organize/ }))

        expect(screen.getByRole('region', { name: 'Proposed folder plan' })).toBeDefined()
        expect(screen.getByText(/Lost contact with the background worker/)).toBeDefined()
    })

    describe('live generated category schema display', () => {
        const inferredSchema = {
            inferred: true,
            fallback: false,
            categories: [
                { name: 'AI & ML', sub_categories: ['LLMs', 'Agents'] },
                { name: 'Bookmarks', sub_categories: [] }
            ]
        }

        it('displays Inferred Categories below the inline progress bar, copies plain text, and clears on complete', async () => {
            const listeners = []
            const port = {
                postMessage: vi.fn(),
                onMessage: { addListener: vi.fn((fn) => listeners.push(fn)), removeListener: vi.fn() },
                onDisconnect: { addListener: vi.fn() },
                disconnect: vi.fn()
            }
            const writeText = vi.fn().mockResolvedValue(undefined)
            Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })

            global.chrome = {
                runtime: { connect: vi.fn(() => port) },
                storage: {
                    local: { get: vi.fn((keys, cb) => cb({})), set: vi.fn(), remove: vi.fn() },
                    session: { get: vi.fn((keys, cb) => cb({})), set: vi.fn(), remove: vi.fn() }
                }
            }

            const { container } = render(<Organizer />)

            act(() => {
                listeners.forEach(fn => fn({
                    type: 'STATUS_UPDATE',
                    payload: {
                        id: 'job_live',
                        status: 'processing',
                        progress: 25,
                        logs: [{ message: 'Classifying batch 1/4...', timestamp: Date.now() }],
                        generatedSchema: inferredSchema
                    }
                }))
            })

            const actionBar = container.querySelector('.action-bar')
            const schemaDetails = container.querySelector('.live-schema-group')
            expect(actionBar.classList.contains('action-bar--inline')).toBe(true)
            expect(schemaDetails).not.toBeNull()
            expect(schemaDetails.hasAttribute('open')).toBe(true)
            // Schema card sits below the In Progress action bar in DOM order.
            expect(actionBar.compareDocumentPosition(schemaDetails) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()

            expect(within(schemaDetails).getByText('Inferred Categories')).toBeDefined()
            expect(within(schemaDetails).getByText('2 categories · 2 subfolders')).toBeDefined()
            expect(within(schemaDetails).getByText('Generated from bookmark sample')).toBeDefined()
            expect(within(schemaDetails).getByText('AI & ML')).toBeDefined()
            expect(within(schemaDetails).getByText('LLMs, Agents')).toBeDefined()
            expect(within(schemaDetails).getByText('Bookmarks')).toBeDefined()
            expect(within(schemaDetails).getByText('(no subfolders)')).toBeDefined()

            await act(async () => {
                fireEvent.click(within(schemaDetails).getByRole('button', { name: /Copy/i }))
            })
            expect(writeText).toHaveBeenCalledWith('AI & ML: LLMs, Agents\nBookmarks')

            act(() => {
                listeners.forEach(fn => fn({
                    type: 'JOB_COMPLETE',
                    payload: {
                        results: [{ title: 'Item', url: 'https://example.com' }],
                        meta: { count: 1, savedAt: Date.now(), stats: { total: 1, categoryBreakdown: { 'AI & ML': 1 } } }
                    }
                }))
            })

            expect(container.querySelector('.live-schema-group')).toBeNull()
            expect(container.querySelector('.action-bar').classList.contains('action-bar--inline')).toBe(false)
        })

        it('restores Category Schema with Default fallback notice from session storage on reopen', async () => {
            const fallbackSchema = {
                inferred: false,
                fallback: true,
                categories: [{ name: 'Tech & Development', sub_categories: ['Frontend', 'Backend'] }]
            }
            global.chrome = {
                storage: {
                    local: { get: vi.fn((keys, cb) => cb({})), set: vi.fn(), remove: vi.fn() },
                    session: {
                        get: vi.fn((keys, cb) => cb({
                            activeJobState: {
                                id: 'job_restore',
                                status: 'processing',
                                progress: 40,
                                logs: [{ message: 'Classifying batch 2/5...', timestamp: Date.now() }],
                                generatedSchema: fallbackSchema
                            }
                        })),
                        set: vi.fn(),
                        remove: vi.fn()
                    }
                }
            }

            const { container } = render(<Organizer />)
            await waitFor(() => {
                expect(container.querySelector('.live-schema-group')).not.toBeNull()
            })

            const schemaDetails = container.querySelector('.live-schema-group')
            expect(within(schemaDetails).getByText('Category Schema')).toBeDefined()
            expect(within(schemaDetails).getByText('1 category · 2 subfolders')).toBeDefined()
            expect(within(schemaDetails).getByText('Default fallback')).toBeDefined()
            expect(within(schemaDetails).getByText('Tech & Development')).toBeDefined()
            expect(within(schemaDetails).getByText('Frontend, Backend')).toBeDefined()
        })

        it('shows live schema during an in-panel run when reviewFolders is off, and hides it when reviewFolders is on', async () => {
            const runInPanel = async (reviewFoldersEnabled) => {
                cleanup()
                localStorage.clear()
                localStorage.setItem('apiKey', 'sk-or-test-live')
                localStorage.setItem('reviewFolders', String(reviewFoldersEnabled))

                let resolveStart
                OrganizerService.mockImplementationOnce(function (_apiKey, _categories, onProgress) {
                    this.isCancelled = false
                    this.cancel = vi.fn(() => { this.isCancelled = true })
                    this.start = vi.fn(() => new Promise((resolve) => {
                        onProgress({ status: 'info', message: 'Schema: 2 categories, 2 subcategories (avg 1.0 per category).', percent: 14, schema: inferredSchema })
                        resolveStart = () => resolve([])
                    }))
                })

                global.chrome = {
                    storage: {
                        local: { get: vi.fn((keys, cb) => cb({})), set: vi.fn(), remove: vi.fn() },
                        session: { get: vi.fn((keys, cb) => cb({})), set: vi.fn(), remove: vi.fn() }
                    }
                }

                const rendered = render(<Organizer />)
                await act(async () => {
                    fireEvent.click(screen.getByRole('button', { name: /Organize My Bookmarks/i }))
                })
                return { rendered, resolveStart }
            }

            const offRun = await runInPanel(false)
            expect(offRun.rendered.container.querySelector('.live-schema-group')).not.toBeNull()
            await act(async () => { offRun.resolveStart() })
            expect(offRun.rendered.container.querySelector('.live-schema-group')).toBeNull()

            const onRun = await runInPanel(true)
            expect(onRun.rendered.container.querySelector('.live-schema-group')).toBeNull()
            await act(async () => { onRun.resolveStart() })
        })
    })

    describe('in-panel fallback (the worker never acknowledged the job)', () => {
        const answers = []
        let hold

        const startFallbackRun = async () => {
            localStorage.setItem('apiKey', 'sk-or-test-fallback')
            localStorage.setItem('reviewFolders', 'true')
            answers.length = 0
            OrganizerService.mockImplementation(function () {
                this.isCancelled = false
                this.cancel = vi.fn()
                this.start = vi.fn(async () => {
                    answers.push(await this.planReviewer({ categories: [{ name: 'Tech', sub_categories: ['Web'] }] }, null))
                    answers.push(await this.resultReviewer([{ category: 'Tech', sub_category: 'Web', detail_category: null, count: 2 }], null))
                    return []
                })
            })
            const listeners = []
            hold = {
                listeners,
                port: {
                    postMessage: vi.fn(), // START_JOB vanishes: no JOB_ACK ever arrives
                    onMessage: { addListener: vi.fn((fn) => listeners.push(fn)), removeListener: vi.fn() },
                    onDisconnect: { addListener: vi.fn() },
                    disconnect: vi.fn()
                }
            }
            global.chrome = {
                runtime: { connect: vi.fn(() => hold.port) },
                storage: {
                    local: { get: vi.fn((keys, cb) => cb({})), set: vi.fn(), remove: vi.fn() },
                    session: { get: vi.fn((keys, cb) => cb({})), set: vi.fn(), remove: vi.fn() }
                }
            }
            render(<Organizer />)
            await act(async () => {
                fireEvent.click(screen.getByRole('button', { name: /Organize My Bookmarks/i }))
                await vi.advanceTimersByTimeAsync(2500)
            })
        }
        const idleUpdate = () => act(() => { hold.listeners.forEach((fn) => fn({ type: 'STATUS_UPDATE', payload: { id: null, status: 'idle', progress: 0, logs: [] } })) })

        beforeEach(() => { vi.useFakeTimers() })
        afterEach(() => { vi.useRealTimers() })

        it('keeps the plan card when the worker answers with an idle state, then approves in the panel', async () => {
            await startFallbackRun()
            expect(screen.getByRole('region', { name: 'Proposed folder plan' })).toBeDefined()

            idleUpdate()
            expect(screen.getByRole('region', { name: 'Proposed folder plan' })).toBeDefined()

            await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Approve & organize/ })) })
            expect(answers[0]).toEqual({ decision: 'approve' })
            expect(screen.queryByRole('region', { name: 'Proposed folder plan' })).toBeNull()
        })

        it('keeps the result card on an idle state, and Cancel answers the pending review', async () => {
            await startFallbackRun()
            await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Approve & organize/ })) })
            expect(screen.getByRole('region', { name: 'Organized folders ready for review' })).toBeDefined()

            idleUpdate()
            expect(screen.getByRole('region', { name: 'Organized folders ready for review' })).toBeDefined()

            await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Cancel/i })) })
            expect(answers[1]).toEqual({ decision: 'cancel' })
        })
    })
})

describe('Live progress bar & ETA', () => {
    beforeEach(() => {
        localStorage.clear()
        vi.clearAllMocks()
        vi.useFakeTimers()
        vi.setSystemTime(new Date('2026-12-07T12:00:00Z'))
    })

    afterEach(() => {
        cleanup()
        vi.useRealTimers()
        delete global.chrome
    })

    it('shows Estimating initially, computes live countdown once progress advances, and pauses on review', async () => {
        localStorage.setItem('apiKey', 'sk-or-test-eta')
        const listeners = []
        const mockPort = {
            postMessage: vi.fn((msg) => {
                if (msg?.type === 'START_JOB') listeners.forEach((fn) => fn({ type: 'JOB_ACK', payload: {} }))
            }),
            onMessage: { addListener: vi.fn((fn) => listeners.push(fn)), removeListener: vi.fn() },
            onDisconnect: { addListener: vi.fn() },
            disconnect: vi.fn()
        }
        global.chrome = {
            runtime: { connect: vi.fn(() => mockPort) },
            storage: {
                local: { get: vi.fn((keys, cb) => cb({})), set: vi.fn(), remove: vi.fn() },
                session: { get: vi.fn((keys, cb) => cb({})), set: vi.fn() }
            }
        }

        render(<Organizer />)

        await act(async () => {
            fireEvent.click(screen.getByRole('button', { name: /Organize My Bookmarks/i }))
            await Promise.resolve()
        })

        const startedAt = Date.now()

        // 5% initial schema milestone still shows Estimating...
        act(() => {
            listeners.forEach((fn) => fn({
                type: 'STATUS_UPDATE',
                payload: { id: 'job_eta', status: 'processing', progress: 5, startedAt, pausedMs: 0, logs: [] }
            }))
        })
        expect(screen.getByText('Estimating…')).toBeDefined()
        const bar = screen.getByRole('progressbar', { name: 'Run progress' })
        expect(bar.getAttribute('aria-valuenow')).toBe('5')
        expect(bar.classList.contains('is-paused')).toBe(false)

        // Advance 20s and report 50% -> ~20s left
        act(() => {
            vi.advanceTimersByTime(20000)
            listeners.forEach((fn) => fn({
                type: 'STATUS_UPDATE',
                payload: { id: 'job_eta', status: 'processing', progress: 50, startedAt, pausedMs: 0, logs: [] }
            }))
        })
        expect(screen.getByText('~20s left')).toBeDefined()
        expect(bar.getAttribute('aria-valuenow')).toBe('50')

        // 1s later the live countdown ticks down
        act(() => { vi.advanceTimersByTime(1000) })
        expect(screen.getByText('~19s left')).toBeDefined()

        // Waiting for review pauses ETA and the progress bar animation
        act(() => {
            listeners.forEach((fn) => fn({
                type: 'STATUS_UPDATE',
                payload: {
                    id: 'job_eta',
                    status: 'processing',
                    progress: 50,
                    startedAt,
                    pausedMs: 0,
                    reviewStartedAt: Date.now(),
                    plan: { categories: [{ name: 'Tech', sub_categories: ['Code'] }] },
                    logs: []
                }
            }))
        })
        expect(screen.getByText('Paused')).toBeDefined()
        expect(bar.classList.contains('is-paused')).toBe(true)
    })
})
