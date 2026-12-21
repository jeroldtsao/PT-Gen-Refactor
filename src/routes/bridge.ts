import {Hono} from 'hono'
import type {Context} from 'hono'
import type {AppEnv} from '../types'
import {queryMediaIdBridge} from '../bridge/media-id-bridge'
import {sendSuccess} from '../lib/response'
import {sendMethodNotAllowed} from '../lib/methods'

/**
 * 媒体 ID 桥接接口（迁移自 v1 的 `/api/media-id-bridge`）。
 *
 * 返回统一信封，`data` 为桥接结果数组，字段与 v1 保持一致
 * （`imdbid` / `doubanid` / `name` / `year` / 可选 `tmdbid`、`tmdbtype`）。
 * 传 `bangumi=1` 时会额外补全 `bangumiid` 与 `bangumi` 条目链接。
 */
const bridge = new Hono<AppEnv>()

const BRIDGE_ALLOW = 'GET, POST, HEAD, OPTIONS'
const BRIDGE_PATHS = ['/media-id-bridge', '/media-id-bridge/']

async function handleBridge(c: Context<AppEnv>): Promise<Response> {
    const config = c.get('config')
    // 直接取原始 Request，POST JSON body 只能读取一次
    const result = await queryMediaIdBridge(c.req.raw, new URL(c.req.url), config)

    return sendSuccess(result.items, {
        requestId: c.get('requestId'),
        startedAt: c.get('startedAt'),
        cached: false,
        source: 'api',
    }, {
        cache: 'bypass',
        rateLimit: c.get('rateLimit'),
        origin: c.get('corsOrigin') ?? null,
        varyAuthorization: Boolean(config.apiToken || config.authSecret),
        message: result.query_type,
    })
}

for (const path of BRIDGE_PATHS) {
    bridge.get(path, handleBridge)
    bridge.post(path, handleBridge)
    bridge.on(['PUT', 'PATCH', 'DELETE'], path, (c) => sendMethodNotAllowed(c, BRIDGE_ALLOW))
}

export {bridge}
