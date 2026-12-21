import {test} from 'node:test'
import assert from 'node:assert/strict'
import {queryMediaIdBridge} from '../src/bridge/media-id-bridge'
import {resolveConfig} from '../src/config'
import {app} from '../src'
import type {Bindings} from '../src/types'
import {validateImageUrl} from '../src/routes/img'

const doubanSearchHtml = `
<html>
  <body>
    <script>
      window.__DATA__ = {
        "items": [{
          "id": 35134291,
          "labels": [{"text": "剧集"}],
          "title": "面包理发店 브레드이발소‎ (2019)",
          "abstract": "韩国 / 动画 / BreadBarbershop / Bread Ibalso / 25分钟"
        }]
      };
      window.__USER__ = {};
    </script>
  </body>
</html>`

test('media-id-bridge resolves imdbid through TMDB + Douban search', async () => {
    const originalFetch = globalThis.fetch
    const requestedUrls: string[] = []

    globalThis.fetch = (async (input: RequestInfo | URL) => {
        const urlString = String(input)
        requestedUrls.push(urlString)

        if (urlString.includes('/find/tt12912830')) {
            return new Response(JSON.stringify({
                movie_results: [],
                tv_results: [{
                    id: 129832,
                    name: 'Bread Barbershop',
                    original_name: 'Bread Barbershop',
                    first_air_date: '2019-01-03',
                }],
            }), {headers: {'content-type': 'application/json'}})
        }

        if (urlString.includes('search.douban.com/movie/subject_search')) {
            return new Response(doubanSearchHtml, {headers: {'content-type': 'text/html'}})
        }

        throw new Error(`Unexpected fetch: ${urlString}`)
    }) as typeof fetch

    try {
        const config = resolveConfig({TMDB_API_KEY: 'test_key'})
        const url = new URL('https://example.test/api/media-id-bridge?imdbid=tt12912830')
        const result = await queryMediaIdBridge(new Request(url), url, config)

        assert.equal(result.query_type, 'imdbid')
        assert.deepEqual(result.items, [{
            imdbid: 'tt12912830',
            name: '面包理发店 브레드이발소',
            year: '2019',
            tmdbid: 129832,
            tmdbtype: 'tv',
            doubanid: 35134291,
        }])
        assert.ok(requestedUrls.some((url) => url.includes('/find/tt12912830')))
        assert.ok(requestedUrls.some((url) => url.includes('search.douban.com/movie/subject_search')))
        assert.equal(requestedUrls.some((url) => url.includes('www.imdb.com/title/tt12912830')), false)
    } finally {
        globalThis.fetch = originalFetch
    }
})

test('media-id-bridge resolves name through WMDB and can attach Bangumi link', async () => {
    const originalFetch = globalThis.fetch
    const queriedBangumiBodies: string[] = []

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const urlString = String(input)

        if (urlString.includes('api.wmdb.tv/api/v1/movie/search')) {
            const q = new URL(urlString).searchParams.get('q') ?? ''
            const isCowboyBebop = q.includes('星际牛仔')
            return new Response(JSON.stringify({
                data: [{
                    doubanId: isCowboyBebop ? 1424535 : 1292052,
                    imdbId: isCowboyBebop ? 'tt0213338' : 'tt0111161',
                    tmdbId: isCowboyBebop ? 30991 : 278,
                    tmdbType: isCowboyBebop ? 'tv' : 'movie',
                    year: isCowboyBebop ? '1998' : '1994',
                    data: [
                        {lang: 'Cn', name: isCowboyBebop ? '星际牛仔' : '肖申克的救赎'},
                        {lang: 'En', name: isCowboyBebop ? 'Cowboy Bebop' : 'The Shawshank Redemption'},
                    ],
                }],
            }), {headers: {'content-type': 'application/json'}})
        }

        if (urlString.includes('api.bgm.tv/v0/search/subjects')) {
            queriedBangumiBodies.push(String(init?.body ?? ''))
            return new Response(JSON.stringify({
                data: [{
                    id: 10380,
                    name: 'COWBOY BEBOP',
                    name_cn: '星际牛仔',
                    date: '1998-04-03',
                    rating: {score: 8.9},
                    images: {medium: ''},
                }],
            }), {headers: {'content-type': 'application/json'}})
        }

        throw new Error(`Unexpected fetch: ${urlString}`)
    }) as typeof fetch

    try {
        const config = resolveConfig({})
        const wmdbUrl = new URL('https://example.test/api/media-id-bridge?name=%E8%82%96%E7%94%B3%E5%85%8B&year=1994')
        const wmdbResult = await queryMediaIdBridge(new Request(wmdbUrl), wmdbUrl, config)
        assert.equal(wmdbResult.query_type, 'name')
        assert.equal(wmdbResult.items[0]?.doubanid, 1292052)
        assert.equal(wmdbResult.items[0]?.imdbid, 'tt0111161')
        assert.equal(wmdbResult.items[0]?.bangumiid, undefined)

        const bgmUrl = new URL('https://example.test/api/media-id-bridge?name=%E6%98%9F%E9%99%85%E7%89%9B%E4%BB%94&year=1998&bangumi=1')
        const bgmResult = await queryMediaIdBridge(new Request(bgmUrl), bgmUrl, config)
        assert.equal(bgmResult.items[0]?.bangumiid, '10380')
        assert.equal(bgmResult.items[0]?.bangumi, 'https://bangumi.tv/subject/10380')
        assert.ok(queriedBangumiBodies.some((body) => body.includes('星际牛仔')))
    } finally {
        globalThis.fetch = originalFetch
    }
})

test('/api/media-id-bridge requires auth token and returns envelope', async () => {
    const env: Bindings = {API_TOKEN: 'secret-token', RATE_LIMIT_MAX: '0'}

    const unauthorized = await app.request('/api/media-id-bridge?name=test', {}, env)
    assert.equal(unauthorized.status, 401)

    const missing = await app.request(
        '/api/media-id-bridge',
        {headers: {'x-api-key': 'secret-token'}},
        env,
    )
    assert.equal(missing.status, 400)
    const missingBody = await missing.json() as {code: number; error: {type: string} | null}
    assert.equal(missingBody.code, 40000)
    assert.equal(missingBody.error?.type, 'BAD_REQUEST')
})

test('config falls back to legacy API_KEY secret name', () => {
    const legacy = resolveConfig({API_KEY: 'legacy-key'})
    assert.equal(legacy.apiToken, 'legacy-key')

    const preferred = resolveConfig({API_TOKEN: 'new-key', API_KEY: 'legacy-key'})
    assert.equal(preferred.apiToken, 'new-key')
})

test('/img validates protocol, credentials, ports and host allowlist', () => {
    const allowed = ['doubanio.com', 'douban.com', 'tmdb.org']

    assert.equal(
        validateImageUrl('https://img9.doubanio.com/view/photo/l/public/p1.webp', allowed).hostname,
        'img9.doubanio.com',
    )
    assert.equal(validateImageUrl('http://img1.doubanio.com/a.jpg', allowed).protocol, 'http:')

    assert.throws(() => validateImageUrl('file:///etc/passwd', allowed), /http\/https/)
    assert.throws(() => validateImageUrl('https://evil.com/a.jpg', allowed), /白名单/)
    assert.throws(() => validateImageUrl('https://doubanio.com.evil.com/a.jpg', allowed), /白名单/)
    assert.throws(() => validateImageUrl('https://user:pass@img1.doubanio.com/a.jpg', allowed), /凭据/)
    assert.throws(() => validateImageUrl('https://img1.doubanio.com:8080/a.jpg', allowed), /端口/)
})

test('/img requires auth token and rejects disallowed hosts', async () => {
    const env: Bindings = {API_TOKEN: 'secret-token', RATE_LIMIT_MAX: '0'}

    const unauthorized = await app.request('/img?url=https://img1.doubanio.com/a.jpg', {}, env)
    assert.equal(unauthorized.status, 401)

    const disallowed = await app.request(
        '/img?url=http://127.0.0.1/secret',
        {headers: {authorization: 'Bearer secret-token'}},
        env,
    )
    assert.equal(disallowed.status, 403)
})
