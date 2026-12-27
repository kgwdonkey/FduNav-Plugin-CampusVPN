const assert = require('node:assert/strict')
const {join, resolve} = require('node:path')
const {buildSync} = require('esbuild')
const {test} = require('node:test')

const host = resolve(process.env.FDUNAV_ROOT || '../FduNav-Desktop')
const {outputFiles} = buildSync({
    entryPoints: [join(__dirname, '../backend/community.ts')],
    alias: {'@host': join(host, 'src')},
    bundle: true, platform: 'node', target: 'node24', format: 'esm', write: false
})
const modulePromise = import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64'))
const email = 'example@example.invalid'
const password = 'fixture-only'
const login = 'https://auth.fduhole.com/api/login'
const refresh = 'https://auth.fduhole.com/api/refresh'
const posts = 'https://forum.fduhole.com/api/holes?order=time_created&size=10'
const courses = 'https://danke.fduhole.com/api/v3/course_groups'
const tokens = {access: 'fixture-access', refresh: 'fixture-refresh'}
const reply = (data, status = 200) => ({status, body: JSON.stringify(data), headers: {}})
async function fixture(respond) {
    const {Community} = await modulePromise
    const calls = []
    const api = new Community(async (url, options) => {
        calls.push({url, options})
        return url === login ? reply(tokens) : respond(url, options)
    })
    await api.login(email, password)
    assert.deepEqual(calls.shift(), {url: login, options: {
        body: JSON.stringify({email, password}), headers: {'Content-Type': 'application/json'}
    }})
    return {api, calls}
}

test('社区独立登录、退出、迟到登录和错误信息', async () => {
    const {Community} = await modulePromise
    const deferred = Promise.withResolvers()
    const api = new Community(() => deferred.promise)
    await assert.rejects(api.login('invalid', password), /邮箱/)
    await assert.rejects(api.login(email, '\r\n'), /密码/)
    await assert.rejects(api.forum({}), /登录/)
    const pending = api.login(email, password)
    api.clear()
    deferred.resolve(reply(tokens))
    await assert.rejects(pending, /切换/)
    assert.equal(api.signedIn, false)
    const failed = new Community(async () => { throw Error(password) })
    await assert.rejects(failed.login(email, password), error => !error.message.includes(password))
    for (const data of [{access: 'abc'}, {...tokens, access: '\r\n'}, {...tokens, refresh: 'x'.repeat(8186)}]) {
        const bad = new Community(async () => reply(data))
        await assert.rejects(bad.login(email, password), /格式/)
        assert.equal(bad.signedIn, false)
    }
})

test('保留研究服务原始分页结果，插件过滤已删、折叠、非首楼和错洞楼层', async () => {
    const opening = {id: 22, hole_id: 2, content: '树洞正文', ranking: 0}
    const page = [
        {id: 2, reply: 3, floors: {first_floor: opening}},
        {id: 3, deleted: true, floors: {first_floor: {...opening, hole_id: 3}}},
        {id: 4, floors: {first_floor: {...opening, hole_id: 4, fold_v2: '折叠'}}}
    ]
    const rows = [opening, {...opening, id: 23, ranking: 1, hole_id: 5}, {...opening, id: 24, deleted: true}]
    const {api, calls} = await fixture(url => reply(url.startsWith(posts) ? page : rows))
    assert.deepEqual(await api.research('research.posts', '2026-01-02T12:00:00Z'), page)
    assert.equal(calls[0].url, posts + '&offset=2026-01-02T12%3A00%3A00Z')
    assert.deepEqual(await api.forum({}), [{id: 2, content: opening.content, reply: 3}])
    assert.deepEqual(await api.forum({query: '文字 & #'}), [{id: 2, content: opening.content}])
    assert.equal(new URL(calls[2].url).searchParams.get('search'), '文字 & #')
    assert.deepEqual(await api.forum({holeId: 2, offset: 30}), [{id: 22, content: opening.content}])
    assert.equal(calls[3].url, 'https://forum.fduhole.com/api/holes/2/floors?offset=30&size=30&sort=asc&order_by=id')
    await api.research('research.searchCandidates', {query: 'abc', accurate: true, offset: 60, endTime: 100})
    assert.equal(calls[4].url, 'https://forum.fduhole.com/api/floors/search?search=abc&accurate=true&offset=60&size=20&end_time=100')
    assert.ok(calls.every(call => call.options.body === undefined && call.options.headers.Authorization === 'Bearer ' + tokens.access))
})

test('非法参数和非指定图片地址不出站，图片模式仅返回光栅格式', async () => {
    const image = 'https://image.fduhole.com/sample.png'
    const png = 'data:image/png;base64,ZmFrZQ=='
    const {api, calls} = await fixture(url => ({status: 200, body: url === image ? png : 'data:text/html;base64,ZmFrZQ==', headers: {}}))
    for (const value of ['https://example.invalid/', 'http://image.fduhole.com/a', 'https://x@image.fduhole.com/a']) {
        await assert.rejects(api.research('research.image', value))
    }
    await assert.rejects(api.research('research.posts', 'invalid'))
    await assert.rejects(api.research('research.floors', {id: 0, offset: 5}))
    await assert.rejects(api.research('research.searchCandidates', {query: 'ok', accurate: true, offset: 10001}))
    await assert.rejects(api.forum({holeId: -1}))
    await assert.rejects(api.review(' '))
    assert.equal(calls.length, 0)
    assert.equal(await api.research('research.image', image), png)
    assert.equal(calls[0].options.image, true)
    await assert.rejects(api.research('research.image', image + '?type=bad'), /图片格式/)
})

test('多次并发 401 只刷新一次，按新令牌各重试一次', async () => {
    const {api, calls} = await fixture((url, options) => {
        if (url === refresh) return reply({access: 'next', refresh: 'other'})
        return options.headers.Authorization === 'Bearer next' ? reply([]) : reply(null, 401)
    })
    assert.deepEqual(await Promise.all([api.forum({}), api.forum({})]), [[], []])
    assert.deepEqual(calls.map(call => call.url), [posts, posts, refresh, posts, posts])
    assert.deepEqual(calls[2].options, {body: '', headers: {Authorization: 'Bearer ' + tokens.refresh}})
    const invalid = await fixture(() => reply(null, 401))
    await assert.rejects(invalid.api.forum({}), /失效/)
    assert.equal(invalid.api.signedIn, false)
    assert.equal(invalid.calls.length, 2)
})

test('迟到的刷新、读取和课评列表都不能进入下一个会话', async () => {
    for (const operation of ['refresh', 'read', 'review']) {
        const deferred = Promise.withResolvers()
        const started = Promise.withResolvers()
        const {api, calls} = await fixture(url => {
            if (operation === 'refresh' && url === posts) return reply(null, 401)
            started.resolve()
            return deferred.promise
        })
        const pending = operation === 'review' ? api.review('示例') : api.forum({})
        await started.promise
        api.clear()
        await api.login(email, password)
        deferred.resolve(reply(operation === 'review' ? {items: [{id: 1, name: '示例'}]} : operation === 'read' ? [] : {access: 'stale', refresh: 'old'}))
        await assert.rejects(pending, /切换/)
        assert.equal(api.signedIn, true)
        assert.equal(calls.at(-1).url, login)
    }
})

test('课评按课程组匹配，仅返回可显示的两篇摘录，不转发无关字段', async () => {
    const group = {id: 5, name: '示例', code: 'EX01'}
    const review = {id: 10, rank: {overall: 5}, content: '课评正文', author: '过滤'}
    const detail = {...group, course_list: [{id: 8, year: 2026, semester: 1, teachers: '示例教师',
        review_list: [{...review, deleted: true}, review, review, {...review, id: 11}, {...review, id: 12}]}]}
    const {api, calls} = await fixture(url => reply(url === courses + '/5' ? detail : {items: [group]}))
    const sample = {term: '2026 学年秋季', teacher: '示例教师', rank: '总体 5/5', content: '课评正文'}
    assert.deepEqual(await api.review('代码+名称'), [{name: group.name, code: group.code, reviews: [sample, sample]}])
    assert.deepEqual(calls.map(call => call.url), [courses + '/search?query=%E4%BB%A3%E7%A0%81%2B%E5%90%8D%E7%A7%B0&page=1&page_size=3', courses + '/5'])
    detail.id = 6
    await assert.rejects(api.review('示例'), /格式/)
})
