import type {AppConfig} from '../types'
import type {HttpClient} from '../lib/http'
import {getHttpClient} from '../lib/http'
import {ApiError} from '../lib/errors'
import {TtlCache} from '../lib/cache'
import {buildDoubanHeaders, getDoubanCookieJar} from '../douban/request'
import {fetchDoubanSubject} from '../douban/subject'
import {fetchTitle} from '../imdb/service'
import {searchBangumi} from '../providers/bangumi'
import {VERSION} from '../version'

/**
 * 媒体 ID 桥接：IMDb ID / 豆瓣 ID / 片名（+年份）互查，并可按需补全 Bangumi 条目。
 *
 * - doubanid：先读豆瓣条目页（拿 imdb_id 与中文/外文片名）→ TMDB find 补 tmdbid/tmdbtype；
 *   豆瓣没有 IMDb ID 时按片名 + 年份用 TMDB 搜索反查；豆瓣页面失败才回退 WMDB
 * - imdbid：TMDB find 优先（精确匹配 movie/tv）→ 豆瓣搜索补 doubanid（片名必须命中）；
 *   拿不到豆瓣时用 WMDB 快速兜底，仍拿不到则返回 IMDb + TMDB 的部分结果
 * - name(+year)：WMDB 搜索
 * - 额外支持 `bangumi=1`：按片名 / 别名在 Bangumi 搜索动画条目，补 `bangumiid` / `bangumi`
 */

const WMDB_SEARCH_URL = 'https://api.wmdb.tv/api/v1/movie/search'
const WMDB_DETAIL_URL = 'https://api.wmdb.tv/movie/api'
const TMDB_API_URL = 'https://api.themoviedb.org/3'
const DOUBAN_SEARCH_URL = 'https://search.douban.com/movie/subject_search'
const AVAILABLE_PARAMS = ['imdbid', 'doubanid', 'name', 'year', 'bangumi'] as const
const DEFAULT_SEARCH_LIMIT = 10

// WMDB 只做兜底：限流严格且数据陈旧，失败就快速放弃，不阻塞主流程
const WMDB_TIMEOUT_MS = 3_000
const TMDB_TIMEOUT_MS = 8_000
const SEARCH_TIMEOUT_MS = 12_000
// 映射关系是稳定数据，缓存时间长一点，减少重复外部请求
const BRIDGE_CACHE_TTL_MS = 24 * 60 * 60 * 1000
const BANGUMI_CACHE_TTL_MS = 24 * 60 * 60 * 1000

const BRIDGE_HEADERS = Object.freeze({
    Accept: 'application/json',
    'User-Agent': `PT-Gen-Refactor/${VERSION}`,
})

export type TmdbType = 'movie' | 'tv'

export interface BridgeItem {
    doubanid?: number | string
    imdbid?: string
    name: string
    year: string
    tmdbid?: number | string
    tmdbtype?: TmdbType
    bangumiid?: string
    bangumi?: string
}

interface WmdbVariant {
    lang?: string
    name?: string
}

interface WmdbCandidate {
    doubanId?: unknown
    doubanid?: unknown
    imdbId?: unknown
    imdbid?: unknown
    tmdbId?: unknown
    tmdbid?: unknown
    tmdbType?: unknown
    tmdbtype?: unknown
    year?: unknown
    name?: unknown
    originalName?: unknown
    data?: WmdbVariant[]
}

interface DoubanSearchItem {
    doubanid: number | string
    name: string
    year: string
    subtype: string
    title: string
    abstract: string
}

interface TmdbCandidate extends BridgeItem {
    _searchNames: string[]
}

/** 把 TMDB 搜索用的别名挂在不可枚举属性上，避免出现在对外 JSON 里 */
function attachSearchNames(item: BridgeItem, names: string[]): BridgeItem {
    Object.defineProperty(item, '_searchNames', {
        value: names,
        enumerable: false,
        configurable: true,
    })
    return item
}

// 桥接结果缓存：外部接口（豆瓣 / TMDB / 搜索）查询一次成本不低
const bridgeCache = new TtlCache<BridgeItem[]>(BRIDGE_CACHE_TTL_MS, 1000)
const bangumiCache = new TtlCache<{bangumiid: string; bangumi: string} | null>(BANGUMI_CACHE_TTL_MS, 1000)

const isChineseText = (text: unknown): text is string =>
    typeof text === 'string' && /[㐀-鿿豈-﫿]/.test(text)

function firstNonEmpty(...values: unknown[]): string {
    for (const value of values) {
        if (value !== null && value !== undefined && String(value).trim() !== '') {
            return String(value).trim()
        }
    }
    return ''
}

function safeParseJson<T>(text: string | null | undefined): T | null {
    if (!text) return null
    try {
        return JSON.parse(String(text).replace(/[\r\n]/g, '').trim()) as T
    } catch {
        return null
    }
}

function normalizeDoubanId(value: unknown): string | null {
    const raw = String(value ?? '').trim()
    if (!raw) return ''
    if (!/^\d+$/.test(raw)) return null
    return raw
}

function normalizeImdbId(value: unknown): string | null {
    const raw = String(value ?? '').trim()
    if (!raw) return ''

    const normalized = raw.replace(/^tt/i, '')
    if (!/^\d+$/.test(normalized)) {
        return null
    }

    return `tt${normalized.padStart(7, '0')}`
}

function normalizeYear(value: unknown): string | null {
    const raw = String(value ?? '').trim()
    if (!raw) return ''
    if (!/^\d{4}$/.test(raw)) return null
    return raw
}

function normalizeTmdbType(value: unknown): TmdbType | '' {
    const raw = String(value ?? '').trim().toLowerCase()
    return raw === 'movie' || raw === 'tv' ? raw : ''
}

function normalizeTmdbId(value: unknown): string {
    const raw = String(value ?? '').trim()
    if (!raw) return ''
    return /^\d+$/.test(raw) ? raw : ''
}

/** 数字 ID 保持数字类型（兼容旧版接口输出） */
function toNumericIdValue(value: unknown): number | string {
    if (typeof value === 'number') {
        return Number.isFinite(value) ? value : ''
    }
    const raw = String(value ?? '').trim()
    if (!raw) return ''
    return /^\d+$/.test(raw) ? Number(raw) : raw
}

function getLocalizedName(item: WmdbCandidate): string {
    const variants = Array.isArray(item?.data) ? item.data : []

    for (const lang of ['Cn', 'En']) {
        const matched = variants.find(
            (entry) => entry?.lang === lang && String(entry?.name || '').trim(),
        )
        if (matched) {
            return String(matched.name).trim()
        }
    }

    const first = variants.find((entry) => String(entry?.name || '').trim())
    if (first) {
        return String(first.name).trim()
    }

    return firstNonEmpty(item?.name, item?.originalName)
}

const cleanTitle = (value: unknown): string =>
    String(value ?? '')
        .replace(/‎/g, '')
        .replace(/\s*\(\d{4}\)\s*$/, '')
        .trim()

function getBridgeItemKey(item: BridgeItem): string {
    return [
        item?.doubanid ? `douban:${item.doubanid}` : '',
        item?.imdbid ? `imdb:${item.imdbid}` : '',
        item?.tmdbid && item?.tmdbtype ? `tmdb:${item.tmdbtype}:${item.tmdbid}` : '',
    ]
        .filter(Boolean)
        .join('|')
}

function toBridgeItem(item: WmdbCandidate | null | undefined): BridgeItem | null {
    if (!item || typeof item !== 'object') {
        return null
    }

    const doubanid = normalizeDoubanId(firstNonEmpty(item.doubanId, item.doubanid))
    const imdbid = normalizeImdbId(firstNonEmpty(item.imdbId, item.imdbid))
    const tmdbid = normalizeTmdbId(firstNonEmpty(item.tmdbId, item.tmdbid))
    const tmdbtype = normalizeTmdbType(firstNonEmpty(item.tmdbType, item.tmdbtype))
    const year = firstNonEmpty(item.year)
    const name = getLocalizedName(item)

    if (!doubanid || !imdbid) {
        return null
    }

    const result: BridgeItem = {
        doubanid: toNumericIdValue(doubanid),
        imdbid,
        name,
        year,
    }
    if (tmdbid && tmdbtype) {
        result.tmdbid = toNumericIdValue(tmdbid)
        result.tmdbtype = tmdbtype
    }
    return result
}

function dedupeItems(items: BridgeItem[]): BridgeItem[] {
    const seen = new Set<string>()
    return items.filter((item) => {
        const key = getBridgeItemKey(item)
        if (!item || seen.has(key)) {
            return false
        }
        seen.add(key)
        return true
    })
}

function pickPreferredBridgeItem(items: BridgeItem[] | undefined, imdbid: string): BridgeItem | null {
    if (!Array.isArray(items) || items.length === 0) {
        return null
    }

    if (imdbid) {
        const exact = items.find((item) => item?.imdbid === imdbid)
        if (exact) {
            return exact
        }
    }

    return items[0] || null
}

interface DoubanCandidateInput {
    name?: string
    original_name?: string
    year?: string
    tmdbtype?: TmdbType
    searchNames?: string[]
}

/**
 * 豆瓣搜索结果打分。
 *
 * 之前年份对上就能达到阈值，片名毫不相干也会被当成命中，容易错链。
 * 现在要求标题或简介里至少命中一个候选片名（名称匹配是硬条件），
 * 年份和类型只做加减分。
 */
function scoreDoubanSearchItem(
    item: DoubanSearchItem,
    candidate: DoubanCandidateInput,
): {score: number; nameMatched: boolean} {
    const candidateNames = [
        candidate?.name,
        candidate?.original_name,
        ...(Array.isArray(candidate?.searchNames) ? candidate.searchNames : []),
    ]
        .map((value) => normalizeMatchText(String(value ?? '')))
        .filter(Boolean)
    const titleNorm = normalizeMatchText(item?.name || '')
    const abstractNorm = normalizeMatchText(item?.abstract || '')
    const candidateYear = normalizeYear(candidate?.year) || ''

    let titleScore = 0
    let nameMatched = false
    for (const name of candidateNames) {
        if (titleNorm && titleNorm === name) {
            titleScore = Math.max(titleScore, 6)
            nameMatched = true
            continue
        }
        if (
            titleNorm.length >= 2 &&
            name.length >= 2 &&
            (titleNorm.includes(name) || name.includes(titleNorm))
        ) {
            titleScore = Math.max(titleScore, 4)
            nameMatched = true
            continue
        }
        if (name.length >= 3 && abstractNorm.includes(name)) {
            titleScore = Math.max(titleScore, 2)
            nameMatched = true
        }
    }

    let score = titleScore
    if (candidateYear && item?.year) {
        score += String(item.year) === candidateYear ? 3 : -3
    }
    if (candidate?.tmdbtype && item?.subtype) {
        score += candidate.tmdbtype === item.subtype ? 2 : -1
    }

    return {score, nameMatched}
}

function buildBridgeItem(input: {
    doubanid?: string
    imdbid?: string
    name?: string
    year?: string
    tmdbid?: string
    tmdbtype?: string
}): BridgeItem | null {
    const normalizedDoubanId = normalizeDoubanId(input.doubanid ?? '')
    const normalizedImdbId = normalizeImdbId(input.imdbid ?? '')
    const normalizedYear = normalizeYear(input.year ?? '') || firstNonEmpty(input.year)
    const normalizedTmdbId = normalizeTmdbId(input.tmdbid ?? '')
    const normalizedTmdbType = normalizeTmdbType(input.tmdbtype ?? '')

    if (!normalizedImdbId) {
        return null
    }

    const result: BridgeItem = {
        imdbid: normalizedImdbId,
        name: firstNonEmpty(input.name),
        year: normalizedYear,
    }
    if (normalizedDoubanId) {
        result.doubanid = toNumericIdValue(normalizedDoubanId)
    }
    if (normalizedTmdbId && normalizedTmdbType) {
        result.tmdbid = toNumericIdValue(normalizedTmdbId)
        result.tmdbtype = normalizedTmdbType
    }
    return result
}

async function fetchWmdbJson(client: HttpClient, config: AppConfig, url: string, timeoutMs: number): Promise<unknown> {
    const response = await client.request(url, {
        timeoutMs,
        headers: BRIDGE_HEADERS,
    })
    const text = await response.text()

    if (response.status === 429 || /Too Many Search|only allow one request/i.test(text)) {
        throw new ApiError('RATE_LIMITED', 'WMDB search rate limited. Please try again later.', {
            retryable: true,
            retryAfterSeconds: 11,
        })
    }

    if (/关闭此接口/.test(text)) {
        throw new ApiError('UPSTREAM_BLOCKED', 'WMDB endpoint is unavailable.', {retryable: true})
    }

    if (!response.ok) {
        throw ApiError.upstreamError(`WMDB request failed with status ${response.status}.`, {
            status: response.status,
        })
    }

    const parsed = safeParseJson<unknown>(text)
    if (!parsed) {
        throw ApiError.upstreamError('WMDB returned invalid JSON.', {
            detail: 'Unable to parse response body.',
        })
    }
    return parsed
}

function buildSearchUrl(name: string, year: string, lang: string): string {
    const url = new URL(WMDB_SEARCH_URL)
    url.searchParams.set('q', name)
    url.searchParams.set('limit', String(DEFAULT_SEARCH_LIMIT))
    url.searchParams.set('skip', '0')
    url.searchParams.set('lang', lang)
    if (year) {
        url.searchParams.set('year', year)
    }
    return url.toString()
}

async function searchWmdbByName(client: HttpClient, config: AppConfig, name: string, year: string): Promise<BridgeItem[]> {
    const lang = isChineseText(name) ? 'Cn' : 'En'
    const payload = await fetchWmdbJson(client, config, buildSearchUrl(name, year, lang), WMDB_TIMEOUT_MS)
    const items = (payload as { data?: WmdbCandidate[] } | null)?.data
    if (!Array.isArray(items)) return []
    return dedupeItems(items.map(toBridgeItem).filter((item): item is BridgeItem => item !== null))
}

async function fetchWmdbByDoubanId(client: HttpClient, config: AppConfig, doubanid: string): Promise<BridgeItem | null> {
    const url = new URL(WMDB_DETAIL_URL)
    url.searchParams.set('id', doubanid)
    return toBridgeItem((await fetchWmdbJson(client, config, url.toString(), WMDB_TIMEOUT_MS)) as WmdbCandidate)
}

function tmdbAuth(config: AppConfig, rawUrl: string): {url: string; headers: Record<string, string>} {
    const key = config.tmdbApiKey?.trim() ?? ''
    if (key.startsWith('eyJ')) {
        return {url: rawUrl, headers: {authorization: `Bearer ${key}`}}
    }
    const parsed = new URL(rawUrl)
    parsed.searchParams.set('api_key', key)
    return {url: parsed.toString(), headers: {}}
}

async function fetchTmdbByImdbId(client: HttpClient, config: AppConfig, imdbid: string): Promise<TmdbCandidate | null> {
    if (!config.tmdbApiKey?.trim()) {
        return null
    }

    const target = tmdbAuth(
        config,
        `${TMDB_API_URL}/find/${encodeURIComponent(imdbid)}?external_source=imdb_id&language=zh-CN`,
    )
    const response = await client.request(target.url, {
        timeoutMs: TMDB_TIMEOUT_MS,
        headers: {Accept: 'application/json', 'User-Agent': `PT-Gen-Refactor/${VERSION}`, ...target.headers},
    })
    const text = await response.text()

    if (!response.ok) {
        if (response.status === 401) {
            throw new ApiError('UNAUTHORIZED', 'TMDB API key invalid.')
        }
        if (response.status === 429) {
            throw new ApiError('RATE_LIMITED', 'TMDB API rate limit exceeded.', {retryable: true})
        }
        throw ApiError.upstreamError(`TMDB request failed with status ${response.status}.`, {
            status: response.status,
        })
    }

    const payload = safeParseJson<{
        movie_results?: Array<Record<string, unknown>>
        tv_results?: Array<Record<string, unknown>>
    }>(text)
    if (!payload) {
        throw ApiError.upstreamError('TMDB returned invalid JSON.', {
            detail: 'Unable to parse response body.',
        })
    }

    const resultSets: Array<{type: TmdbType; results?: Array<Record<string, unknown>>}> = [
        {type: 'movie', results: payload.movie_results},
        {type: 'tv', results: payload.tv_results},
    ]

    for (const {type, results} of resultSets) {
        if (!Array.isArray(results) || results.length === 0) continue
        const data = results[0]
        if (!data?.id) continue

        const releaseDate = firstNonEmpty(data.release_date, data.first_air_date)
        const searchNames = [
            data.name,
            data.title,
            data.original_name,
            data.original_title,
        ]
            .map((value) => String(value ?? '').trim())
            .filter(Boolean)

        const item = buildBridgeItem({
            imdbid,
            name: firstNonEmpty(data.name, data.title, data.original_name, data.original_title),
            year: releaseDate ? releaseDate.slice(0, 4) : '',
            tmdbid: String(data.id),
            tmdbtype: type,
        })
        if (!item) continue
        attachSearchNames(item, searchNames)
        return item as TmdbCandidate
    }

    return null
}

interface TmdbSearchResult {
    id?: unknown
    title?: unknown
    name?: unknown
    original_title?: unknown
    original_name?: unknown
    release_date?: unknown
    first_air_date?: unknown
}

interface TmdbSearchHit {
    tmdbid: number
    tmdbtype: TmdbType
}

async function fetchTmdbSearchResults(
    client: HttpClient,
    config: AppConfig,
    mediaType: TmdbType,
    query: string,
    year: string,
): Promise<TmdbSearchResult[]> {
    if (!config.tmdbApiKey?.trim()) return []

    const params = new URLSearchParams({
        query,
        language: 'zh-CN',
        include_adult: 'false',
    })
    if (year) {
        if (mediaType === 'movie') params.set('year', year)
        else params.set('first_air_date_year', year)
    }

    const target = tmdbAuth(config, `${TMDB_API_URL}/search/${mediaType}?${params.toString()}`)
    const response = await client.request(target.url, {
        timeoutMs: TMDB_TIMEOUT_MS,
        headers: {Accept: 'application/json', 'User-Agent': `PT-Gen-Refactor/${VERSION}`, ...target.headers},
    })
    if (!response.ok) return []

    const payload = safeParseJson<{results?: TmdbSearchResult[]}>(await response.text())
    return Array.isArray(payload?.results) ? payload.results : []
}

/**
 * 豆瓣条目没有 IMDb ID 时（常见于国产片），用 TMDB 搜索按片名 + 年份反查 TMDB ID。
 * 只接受片名归一化后完全一致且年份一致的结果，拿不准时返回 null。
 */
async function searchTmdbByTitle(
    client: HttpClient,
    config: AppConfig,
    input: {names: string[]; year: string; preferTv?: boolean},
): Promise<TmdbSearchHit | null> {
    if (!config.tmdbApiKey?.trim()) return null

    const queryNames = [...new Set(input.names.map((value) => String(value ?? '').trim()).filter(Boolean))]
    const normalizedNames = [...new Set(queryNames.map(normalizeMatchText).filter(Boolean))]
    if (normalizedNames.length === 0) return null

    const best: {value: (TmdbSearchHit & {score: number}) | null} = {value: null}
    for (const queryName of queryNames.slice(0, 2)) {
        const mediaTypes: TmdbType[] = input.preferTv ? ['tv', 'movie'] : ['movie', 'tv']
        const batches = await Promise.all(
            mediaTypes.map(async (mediaType) => {
                try {
                    return {mediaType, results: await fetchTmdbSearchResults(client, config, mediaType, queryName, input.year)}
                } catch (error) {
                    console.warn(
                        `[bridge] TMDB search failed for "${queryName}":`,
                        error instanceof Error ? error.message : error,
                    )
                    return {mediaType, results: [] as TmdbSearchResult[]}
                }
            }),
        )

        for (const {mediaType, results} of batches) {
            for (const result of results) {
                const id = Number(result?.id)
                if (!Number.isFinite(id) || id <= 0) continue

                const titles = [result?.title, result?.name, result?.original_title, result?.original_name]
                    .map((value) => normalizeMatchText(String(value ?? '')))
                    .filter(Boolean)
                if (!normalizedNames.some((name) => titles.includes(name))) continue

                const resultYear = String(result?.release_date ?? result?.first_air_date ?? '').slice(0, 4)
                if (input.year && resultYear && resultYear !== input.year) continue

                let score = 10
                if (input.year && resultYear === input.year) score += 3
                if (input.preferTv && mediaType === 'tv') score += 2
                if (!input.preferTv && mediaType === 'movie') score += 1
                if (!best.value || score > best.value.score) {
                    best.value = {tmdbid: id, tmdbtype: mediaType, score}
                }
            }
        }

        if (best.value && best.value.score >= 13) break
    }

    return best.value ? {tmdbid: best.value.tmdbid, tmdbtype: best.value.tmdbtype} : null
}

function parseDoubanSearchTitle(title: unknown): {name: string; year: string} {
    const normalized = String(title ?? '').replace(/‎/g, '').trim()
    const yearMatch = normalized.match(/\((\d{4})\)\s*$/)
    return {
        name: cleanTitle(normalized),
        year: yearMatch ? yearMatch[1] : '',
    }
}

function parseDoubanSearchItem(item: Record<string, unknown> | null | undefined): DoubanSearchItem | null {
    if (!item || typeof item !== 'object') {
        return null
    }

    const doubanid = normalizeDoubanId(firstNonEmpty(item.id))
    if (!doubanid) {
        return null
    }

    const {name, year: titleYear} = parseDoubanSearchTitle(item.title)
    const abstractYear = String(item.abstract || '').match(/(?:^|\D)(\d{4})(?:\D|$)/)?.[1] || ''
    const labels = Array.isArray(item.labels) ? (item.labels as Array<{ text?: string }>) : []
    const labelText = labels.map((label) => label?.text || '').join('/')

    return {
        doubanid: toNumericIdValue(doubanid),
        name,
        year: firstNonEmpty(titleYear, abstractYear),
        subtype: /剧集|电视|TV|tv/.test(labelText) ? 'tv' : 'movie',
        title: firstNonEmpty(item.title),
        abstract: firstNonEmpty(item.abstract),
    }
}

function parseDoubanSearchPayload(html: string): DoubanSearchItem[] {
    const match = String(html || '').match(
        /window\.__DATA__\s*=\s*({[\s\S]*?});?\s*(?:window\.__USER__|<\/script>|$)/,
    )
    if (!match) {
        return []
    }

    const parsed = safeParseJson<{ error_info?: string; items?: Array<Record<string, unknown>> }>(match[1])
    if (!parsed || parsed.error_info === '搜索访问太频繁。') {
        return []
    }

    const items = Array.isArray(parsed.items) ? parsed.items : []
    return items.map(parseDoubanSearchItem).filter((item): item is DoubanSearchItem => item !== null)
}

async function searchDoubanByName(client: HttpClient, config: AppConfig, name: string): Promise<DoubanSearchItem[]> {
    const url = new URL(DOUBAN_SEARCH_URL)
    url.searchParams.set('search_text', name)
    url.searchParams.set('cat', '1002')

    const response = await client.request(url.toString(), {
        timeoutMs: SEARCH_TIMEOUT_MS,
        headers: buildDoubanHeaders(getDoubanCookieJar(config)),
    })
    const html = await response.text()

    if (!response.ok) {
        console.warn(`[bridge] Douban search request failed (status=${response.status}) for "${name}"`)
        return []
    }

    return parseDoubanSearchPayload(html)
}

async function resolveDoubanIdForCandidate(
    client: HttpClient,
    config: AppConfig,
    candidate: DoubanCandidateInput,
): Promise<DoubanSearchItem | null> {
    const names = [
        ...(Array.isArray(candidate?.searchNames) ? candidate.searchNames : []),
        candidate?.name,
        candidate?.original_name,
    ]
        .map((value) => String(value ?? '').trim())
        .filter(Boolean)
    const seen = new Set<string>()
    const uniqueNames = names.filter((name) => {
        const key = name.toLowerCase()
        if (seen.has(key)) return false
        seen.add(key)
        return true
    })

    // 最多尝试前三个名字，避免为不确定的条目消耗过多搜索请求
    for (const name of uniqueNames.slice(0, 3)) {
        try {
            const results = await searchDoubanByName(client, config, name)
            if (results.length === 0) {
                continue
            }

            const scored = results
                .map((item) => ({item, ...scoreDoubanSearchItem(item, candidate)}))
                .filter((entry) => entry.nameMatched && entry.score >= 4)
                .sort((a, b) => b.score - a.score)
            const best = scored[0]
            if (best) {
                return best.item
            }
        } catch (error) {
            console.warn(
                `[bridge] Douban search fallback failed for "${name}":`,
                error instanceof Error ? error.message : error,
            )
        }
    }

    return null
}

function buildNameCandidates(imdbData: { title?: string; original_title?: string } | null): string[] {
    const candidates = [imdbData?.original_title, imdbData?.title]
        .map((value) => String(value ?? '').trim())
        .filter(Boolean)

    const seen = new Set<string>()
    return candidates.filter((value) => {
        const key = value.toLowerCase()
        if (seen.has(key)) return false
        seen.add(key)
        return true
    })
}

async function cached<T extends BridgeItem[]>(key: string, loader: () => Promise<T>): Promise<T> {
    const hit = bridgeCache.get(key)
    if (hit) return hit as T
    const value = await loader()
    bridgeCache.set(key, value)
    return value
}

async function resolveByDoubanId(client: HttpClient, config: AppConfig, doubanid: string): Promise<InternalCandidate[]> {
    return cached(`v4_douban_${doubanid}`, async () => {
        let doubanData: Awaited<ReturnType<typeof fetchDoubanSubject>> | null = null
        try {
            // 只取条目基础字段和 IMDb ID，不拉 IMDb 评分
            doubanData = await fetchDoubanSubject(client, config, doubanid, {full: false, skipImdbRating: true})
        } catch (error) {
            console.warn(`[bridge] Douban subject lookup failed:`, error instanceof Error ? error.message : error)
        }

        if (doubanData?.success) {
            const imdbid = normalizeImdbId(doubanData.imdb_id)
            const item: InternalCandidate = {
                doubanid: toNumericIdValue(doubanid),
                name: firstNonEmpty(doubanData.chinese_title, doubanData.foreign_title),
                year: firstNonEmpty(doubanData.year),
            }
            const searchNames = [
                doubanData.chinese_title,
                doubanData.foreign_title,
                ...(Array.isArray(doubanData.aka) ? doubanData.aka : []),
            ]
                .map((value) => String(value ?? '').trim())
                .filter(Boolean)

            if (imdbid) {
                item.imdbid = imdbid
                try {
                    const tmdb = await fetchTmdbByImdbId(client, config, imdbid)
                    if (tmdb) {
                        item.tmdbid = tmdb.tmdbid
                        item.tmdbtype = tmdb.tmdbtype
                        searchNames.push(...(tmdb._searchNames ?? []))
                    }
                } catch (error) {
                    console.warn(
                        `[bridge] TMDB lookup by Douban IMDb ID failed:`,
                        error instanceof Error ? error.message : error,
                    )
                }
            } else {
                // 豆瓣没填 IMDb ID（常见于国产片）：按片名 + 年份在 TMDB 反查
                const tmdb = await searchTmdbByTitle(client, config, {
                    names: searchNames,
                    year: item.year,
                    preferTv: Boolean(doubanData.episodes),
                })
                if (tmdb) {
                    item.tmdbid = toNumericIdValue(tmdb.tmdbid)
                    item.tmdbtype = tmdb.tmdbtype
                }
            }

            return [attachSearchNames(item, searchNames)]
        }

        // 豆瓣页面失败（被风控等）时才回退 WMDB，快速失败不阻塞
        try {
            const item = await fetchWmdbByDoubanId(client, config, doubanid)
            if (item) {
                return [item]
            }
        } catch (error) {
            console.warn(`[bridge] WMDB Douban detail lookup failed:`, error instanceof Error ? error.message : error)
        }

        throw ApiError.notFound('未找到对应的媒体 ID')
    })
}

async function localizeBridgeItem(client: HttpClient, config: AppConfig, item: BridgeItem): Promise<BridgeItem> {
    if (!item?.doubanid || isChineseText(item?.name)) {
        return item
    }

    try {
        const localized = await resolveByDoubanId(client, config, String(item.doubanid))
        const localizedItem = pickPreferredBridgeItem(localized, item.imdbid ?? '')

        if (!localizedItem) {
            return item
        }

        return {
            ...item,
            ...localizedItem,
            doubanid: item.doubanid,
            imdbid: item.imdbid,
            name: firstNonEmpty(localizedItem.name, item.name),
            year: firstNonEmpty(localizedItem.year, item.year),
        }
    } catch (error) {
        console.warn(
            `[bridge] failed to localize item by Douban ID:`,
            error instanceof Error ? error.message : error,
        )
        return item
    }
}

async function resolveByName(client: HttpClient, config: AppConfig, name: string, year: string): Promise<BridgeItem[]> {
    return cached(`v3_name_${name}_${year || 'any'}`, async () => {
        const data = await searchWmdbByName(client, config, name, year)
        if (data.length === 0) {
            throw ApiError.notFound('未找到对应的媒体 ID')
        }
        return data
    })
}

interface InternalCandidate extends BridgeItem {
    _searchNames?: string[]
}

interface ImdbFallbackData {
    title?: string
    original_title?: string
    year?: number | string
}

async function resolveByImdbId(client: HttpClient, config: AppConfig, imdbid: string): Promise<InternalCandidate[]> {
    return cached(`v4_imdb_${imdbid}`, async () => {
        let tmdbItem: InternalCandidate | null = null
        try {
            tmdbItem = await fetchTmdbByImdbId(client, config, imdbid)
        } catch (error) {
            console.warn(`[bridge] TMDB IMDb external ID lookup failed:`, error instanceof Error ? error.message : error)
        }

        if (tmdbItem) {
            const doubanItem = await resolveDoubanIdForCandidate(client, config, {
                name: tmdbItem.name,
                year: tmdbItem.year,
                tmdbtype: tmdbItem.tmdbtype,
                searchNames: tmdbItem._searchNames,
            })
            if (doubanItem) {
                return [
                    attachSearchNames(
                        {
                            imdbid: tmdbItem.imdbid,
                            name: firstNonEmpty(doubanItem.name, tmdbItem.name),
                            year: firstNonEmpty(doubanItem.year, tmdbItem.year),
                            tmdbid: tmdbItem.tmdbid,
                            tmdbtype: tmdbItem.tmdbtype,
                            doubanid: doubanItem.doubanid,
                        },
                        tmdbItem._searchNames ?? [],
                    ),
                ]
            }
        }

        // 豆瓣搜索没命中时，再用 WMDB 精确匹配兜底（最多两个名字，失败即止）
        let imdbData: ImdbFallbackData | null = null
        if (!tmdbItem) {
            try {
                const outcome = await fetchTitle(client, config, imdbid, {full: false})
                imdbData = outcome.data as unknown as ImdbFallbackData
            } catch (error) {
                console.warn(`[bridge] IMDb title fallback failed:`, error instanceof Error ? error.message : error)
            }
        }

        const year = normalizeYear(imdbData?.year) || normalizeYear(tmdbItem?.year) || ''
        const names = [
            ...(tmdbItem ? [tmdbItem.name, ...(tmdbItem._searchNames ?? [])] : buildNameCandidates(imdbData)),
        ]
            .map((value) => String(value ?? '').trim())
            .filter(Boolean)
        const seenCandidates = new Set<string>()

        for (const candidate of names) {
            if (seenCandidates.size >= 2) break
            const candidateKey = candidate.toLowerCase()
            if (seenCandidates.has(candidateKey)) continue
            seenCandidates.add(candidateKey)

            try {
                const results = await searchWmdbByName(client, config, candidate, year)
                const exact = results.find((item) => item.imdbid === imdbid)
                if (exact) {
                    return [await localizeBridgeItem(client, config, exact) as InternalCandidate]
                }
            } catch (error) {
                console.warn(
                    `[bridge] WMDB fallback failed for "${candidate}":`,
                    error instanceof Error ? error.message : error,
                )
                break
            }
        }

        // 拿不到豆瓣映射时返回已有的部分结果（IMDb + TMDB），由调用方决定是否留空
        if (tmdbItem) {
            return [tmdbItem]
        }

        throw ApiError.notFound('未找到对应的媒体 ID')
    })
}

// ---------------------------------------------------------------------------
// Bangumi 补全（动画资源发布到 M-Team 等站点需要 Bangumi 条目链接）
// ---------------------------------------------------------------------------

function normalizeMatchText(value: string): string {
    return value
        .toLowerCase()
        .replace(/[\s　]+/g, '')
        .replace(/[·・:：\-—–_'’"“”()（）\[\]【】!！?？,，.。~～]/g, '')
}

function scoreBangumiItem(
    candidate: string,
    query: {names: string[]; year: string},
    result: { title?: string; subtitle?: string; year?: string },
): number {
    const queryNames = query.names.map(normalizeMatchText).filter(Boolean)
    const resultNames = [result.title, result.subtitle].map((value) => normalizeMatchText(String(value ?? ''))).filter(Boolean)

    let score = 0
    for (const resultName of resultNames) {
        for (const queryName of queryNames) {
            if (resultName === queryName) {
                score = Math.max(score, 8)
            } else if (
                resultName.length >= 2 &&
                queryName.length >= 2 &&
                (resultName.includes(queryName) || queryName.includes(resultName))
            ) {
                score = Math.max(score, 4)
            }
        }
    }

    const resultYear = String(result.year ?? '').slice(0, 4)
    if (query.year && resultYear) {
        score += query.year === resultYear ? 3 : -2
    }
    return score
}

async function lookupBangumi(
    client: HttpClient,
    config: AppConfig,
    item: BridgeItem,
    searchNames: string[],
): Promise<{bangumiid: string; bangumi: string} | null> {
    const rawNames = [item.name, ...searchNames]
        .map((value) => String(value ?? '').trim())
        .filter(Boolean)
    const names = [...new Set(rawNames)]
    if (names.length === 0) return null

    const year = normalizeYear(item.year) || ''
    const cacheKey = `v1_${names.join('|').toLowerCase()}_${year}`

    const cachedValue = bangumiCache.get(cacheKey)
    if (cachedValue !== undefined) return cachedValue

    let best: {sid: string; score: number; url: string} | null = null
    // 最多用前两个名字查询，避免为不相关别名消耗过多请求
    for (const name of names.slice(0, 2)) {
        try {
            const results = await searchBangumi(client, config, name, 5, 'anime')
            for (const result of results) {
                if (!result?.sid) continue
                const score = scoreBangumiItem(name, {names, year}, {
                    title: result.title,
                    subtitle: result.subtitle,
                    year: result.year,
                })
                if (score >= 6 && (!best || score > best.score)) {
                    best = {
                        sid: result.sid,
                        score,
                        url: /^https?:\/\//.test(result.url || '')
                            ? result.url
                            : `https://bangumi.tv/subject/${result.sid}`,
                    }
                }
            }
            if (best && best.score >= 8) break
        } catch (error) {
            console.warn(
                `[bridge] Bangumi search failed for "${name}":`,
                error instanceof Error ? error.message : error,
            )
        }
    }

    const value = best ? {bangumiid: best.sid, bangumi: best.url} : null
    bangumiCache.set(cacheKey, value)
    return value
}

async function attachBangumi(
    client: HttpClient,
    config: AppConfig,
    items: BridgeItem[],
): Promise<BridgeItem[]> {
    return Promise.all(
        items.map(async (item) => {
            const searchNames = (item as InternalCandidate)._searchNames ?? []
            const found = await lookupBangumi(client, config, item, searchNames)
            return found ? {...item, ...found} : item
        }),
    )
}

// ---------------------------------------------------------------------------
// 请求解析与入口
// ---------------------------------------------------------------------------

async function extractRequestBody(request: Request): Promise<Record<string, unknown>> {
    if (request.method !== 'POST') {
        return {}
    }

    const contentType = request.headers.get('content-type') || ''
    if (!contentType.includes('application/json')) {
        return {}
    }

    try {
        const text = await request.clone().text()
        if (!text.trim()) {
            return {}
        }
        const parsed = JSON.parse(text)
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw new Error('body must be a JSON object')
        }
        return parsed as Record<string, unknown>
    } catch (error) {
        throw ApiError.badRequest(`Invalid JSON body: ${error instanceof Error ? error.message : String(error)}`)
    }
}

export interface BridgeQueryResult {
    query_type: 'imdbid' | 'doubanid' | 'name'
    items: BridgeItem[]
}

export async function queryMediaIdBridge(
    request: Request,
    url: URL,
    config: AppConfig,
): Promise<BridgeQueryResult> {
    if (!['GET', 'POST'].includes(request.method)) {
        throw new ApiError('METHOD_NOT_ALLOWED', 'Method Not Allowed')
    }

    const body = await extractRequestBody(request)
    const rawImdbId = firstNonEmpty(
        body.imdbid,
        body.imdbId,
        url.searchParams.get('imdbid'),
        url.searchParams.get('imdbId'),
    )
    const rawDoubanId = firstNonEmpty(
        body.doubanid,
        body.doubanId,
        url.searchParams.get('doubanid'),
        url.searchParams.get('doubanId'),
    )
    const rawName = firstNonEmpty(body.name, url.searchParams.get('name'))
    const rawYear = firstNonEmpty(body.year, url.searchParams.get('year'))
    const includeBangumi =
        url.searchParams.get('bangumi') === '1' ||
        url.searchParams.get('bangumi') === 'true' ||
        body.bangumi === true ||
        body.bangumi === 1 ||
        body.bangumi === '1' ||
        body.bangumi === 'true'

    if (!rawImdbId && !rawDoubanId && !rawName) {
        throw ApiError.badRequest('A valid query parameter is required.', {
            available_params: AVAILABLE_PARAMS,
        })
    }

    const imdbid = normalizeImdbId(rawImdbId)
    if (rawImdbId && !imdbid) {
        throw ApiError.badRequest('Invalid imdbid parameter.')
    }

    const doubanid = normalizeDoubanId(rawDoubanId)
    if (rawDoubanId && !doubanid) {
        throw ApiError.badRequest('Invalid doubanid parameter.')
    }

    const year = normalizeYear(rawYear)
    if (rawYear && !year) {
        throw ApiError.badRequest('Invalid year parameter. Expected YYYY.')
    }

    const client = await getHttpClient(config)

    let queryType: BridgeQueryResult['query_type']
    let items: BridgeItem[]

    if (imdbid) {
        queryType = 'imdbid'
        items = await resolveByImdbId(client, config, imdbid)
    } else if (doubanid) {
        queryType = 'doubanid'
        items = await resolveByDoubanId(client, config, doubanid)
    } else {
        queryType = 'name'
        items = await resolveByName(client, config, rawName, year ?? '')
    }

    if (includeBangumi) {
        items = await attachBangumi(client, config, items)
    }

    // 去掉内部字段后再返回
    const publicItems = items.map((item) => {
        const {_searchNames: _ignored, ...rest} = item as InternalCandidate
        return rest
    })

    return {query_type: queryType, items: publicItems}
}
