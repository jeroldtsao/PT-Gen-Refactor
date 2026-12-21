import {Hono} from 'hono'
import type {Context} from 'hono'
import type {AppEnv} from '../types'
import {readEnv} from '../lib/env'
import {abortableTimeout} from '../lib/timeout'
import {ApiError} from '../lib/errors'
import {sendMethodNotAllowed} from '../lib/methods'

/**
 * 图片代理（迁移自 v1 的 `/img?url=...`）。
 *
 * 主要用途是绕过豆瓣图片的 Referer 防盗链（pt-hub 转存海报时调用）。
 * 与 v1 的开放代理不同，这里只放行图片 CDN 白名单内的域名，
 * 并校验协议、端口与响应 Content-Type，避免被当作任意 URL 代理。
 */

const IMG_TIMEOUT_MS = 15_000
const MAX_REDIRECTS = 3

const DEFAULT_ALLOWED_HOSTS = [
    'doubanio.com',
    'douban.com',
    'tmdb.org',
    'steamstatic.com',
    'akamaihd.net',
    'media-amazon.com',
    'imdb.com',
    'bgm.tv',
    'bangumi.tv',
    'm-team.cc',
]

const REQUEST_HEADERS = {
    'User-Agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36',
    Accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
    'Accept-Language': 'zh-CN,zh;q=0.9,en-US;q=0.8',
}

function allowedHosts(env: AppEnv['Bindings'] | undefined): string[] {
    const extra = readEnv(env, 'IMG_PROXY_ALLOWED_HOSTS')
    if (!extra) return DEFAULT_ALLOWED_HOSTS
    return [
        ...DEFAULT_ALLOWED_HOSTS,
        ...extra
            .split(/[\s,;]+/)
            .map((host) => host.trim().toLowerCase())
            .filter(Boolean),
    ]
}

function hostMatches(hostname: string, suffix: string): boolean {
    const host = hostname.toLowerCase()
    const cleanSuffix = suffix.replace(/^\.+/, '')
    return host === cleanSuffix || host.endsWith(`.${cleanSuffix}`)
}

export function validateImageUrl(raw: string, allowed: string[]): URL {
    let parsed: URL
    try {
        parsed = new URL(raw)
    } catch {
        throw ApiError.badRequest('无效的图片 URL')
    }

    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw ApiError.badRequest('图片 URL 仅支持 http/https 协议')
    }
    if (parsed.username || parsed.password) {
        throw ApiError.badRequest('图片 URL 不允许包含凭据')
    }
    if (parsed.port && parsed.port !== '80' && parsed.port !== '443') {
        throw ApiError.badRequest('图片 URL 不允许使用非标准端口')
    }
    if (!allowed.some((suffix) => hostMatches(parsed.hostname, suffix))) {
        throw new ApiError('FORBIDDEN', `图片域名不在代理白名单内: ${parsed.hostname}`, {
            details: {hint: '可通过 IMG_PROXY_ALLOWED_HOSTS 追加允许的域名后缀'},
        })
    }
    return parsed
}

async function handleImageProxy(c: Context<AppEnv>): Promise<Response> {
    const rawUrl = c.req.query('url')?.trim() ?? ''
    if (!rawUrl) {
        throw ApiError.badRequest("Missing 'url' parameter")
    }

    const allowed = allowedHosts(c.env)
    let target = validateImageUrl(rawUrl, allowed)

    let upstream: Response | null = null
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
        const {signal, clear} = abortableTimeout(IMG_TIMEOUT_MS)
        try {
            upstream = await fetch(target.toString(), {
                headers: {...REQUEST_HEADERS, Referer: 'https://movie.douban.com/'},
                redirect: 'manual',
                signal,
            })
        } finally {
            clear()
        }

        if ([301, 302, 303, 307, 308].includes(upstream.status)) {
            const location = upstream.headers.get('location')
            if (!location) break
            if (hop === MAX_REDIRECTS) {
                throw ApiError.upstreamError('图片上游重定向次数过多')
            }
            const next = new URL(location, target).toString()
            target = validateImageUrl(next, allowed)
            await upstream.body?.cancel().catch(() => undefined)
            continue
        }
        break
    }

    if (!upstream) {
        throw ApiError.upstreamError('图片上游无响应')
    }

    if (!upstream.ok) {
        await upstream.body?.cancel().catch(() => undefined)
        throw ApiError.upstreamError(`图片上游返回 HTTP ${upstream.status}`, {status: upstream.status})
    }

    const contentType = upstream.headers.get('Content-Type') || 'application/octet-stream'
    if (!contentType.toLowerCase().startsWith('image/')) {
        await upstream.body?.cancel().catch(() => undefined)
        throw ApiError.upstreamError('上游返回的不是图片内容', {contentType})
    }

    const headers = new Headers()
    headers.set('Content-Type', contentType)
    headers.set('Cache-Control', 'public, max-age=86400')
    headers.set('X-Content-Type-Options', 'nosniff')
    const contentLength = upstream.headers.get('Content-Length')
    if (contentLength) headers.set('Content-Length', contentLength)

    return new Response(upstream.body, {status: 200, headers})
}

const img = new Hono<AppEnv>()

const IMG_ALLOW = 'GET, HEAD, OPTIONS'
for (const path of ['/', '']) {
    img.get(path, handleImageProxy)
    img.on(['POST', 'PUT', 'PATCH', 'DELETE'], path, (c) => sendMethodNotAllowed(c, IMG_ALLOW))
}

export {img, handleImageProxy}
