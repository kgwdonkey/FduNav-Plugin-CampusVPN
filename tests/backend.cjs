const assert = require('node:assert/strict')
const {test} = require('node:test')
const {join, resolve} = require('node:path')
const {setTimeout: wait} = require('node:timers/promises')
const {build} = require('esbuild')

const host = resolve(process.env.FDUNAV_ROOT || join(__dirname, '../../FduNav-Desktop'))
const backend = build({
    entryPoints: [join(__dirname, '../backend/index.ts')],
    alias: {'@host': join(host, 'src'), cheerio: join(__dirname, '../node_modules/cheerio/dist/browser/index.js')},
    bundle: true, platform: 'node', target: 'node24', format: 'esm', write: false,
    plugins: [{name: 'offline', setup(builder) {
        builder.onResolve({filter: /^(\.\/sessions|node:http)$/}, ({path}) => ({path, namespace: 'fixture'}))
        builder.onLoad({filter: /.*/, namespace: 'fixture'}, ({path}) => ({
            contents: path === './sessions' ? 'export const createSessions = ctx => ctx.testSessions' :
                'export const get = () => { throw Error("禁止联网") }'
        }))
    }}]
}).then(({outputFiles}) => import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64')))

const portal = 'https://webvpn.fudan.edu.cn'
const bus = {url: 'https://zlapp.fudan.edu.cn/fudanbus/wap/default/lists', method: 'POST', body: 'holiday=0'}
const electric = {url: 'https://zlapp.fudan.edu.cn/fudanelec/wap/default/info'}
const table = 'https://fdjwgl.fudan.edu.cn/student/for-std/course-table'
const print = table + '/semester/1/print-data'
const history = 'https://ecard.fudan.edu.cn/epay/consume/query'
const campus = 'https://fdjwgl.fudan.edu.cn/student/for-std/grade/'
const ok = data => ({ok: true, data})
const fail = error => ({ok: false, error})
const reply = (body, status = 200, headers = {}) => ok({status, ok: status >= 200 && status < 300,
    headers, body: typeof body === 'string' ? body : JSON.stringify(body)})
const redirect = location => reply('', 302, {location})
const landing = () => reply('<html><a href="/logout">退出登录</a></html>')
const timetablePage = '<select id="allSemesters"><option value="1">示例学期</option></select>' +
    '<script>let semesters = JSON.parse(\'[{"id":1,"name":"示例学期","startDate":"2026-03-02"}]\')</script>'
const busData = {e: 0, d: {data: [{line: '示例线路'}]}}
const external = 'https://example.invalid/unexpected'
const forbidden = 'PRIVATE_FIXTURE'
const share = {email: 'fixture@example.invalid', password: 'fixture-input'}
const user = {username: 'fixture', status: 'signed-in', lastLogin: 1}
const accountChanged = 'host:account.changed'
const missing = async () => { throw Error('不应调用默认服务') }
const fallback = async () => ok('original')
const context = (signal = new AbortController().signal) => ({signal})

async function until(predicate) {
    for (let i = 0; i < 220; i++) {
        if (await predicate()) return
        await wait(10)
    }
    assert.fail('模拟会话等待超时')
}

function data(result) {
    assert.ok(result.ok, result.error)
    return result.data
}

function rejected(result, pattern) {
    assert.equal(result.ok, false)
    assert.doesNotMatch(result.error, /PRIVATE_FIXTURE|example\.invalid|fixture-input/)
    if (pattern) assert.match(result.error, pattern)
}

async function fixture(t, activate = false) {
    const {start, activate: launch} = await backend
    const plugin = new AbortController()
    const events = {}
    const routes = {}
    const account = {...user}
    const opened = [], returned = [], closed = [], requests = [], aborted = [], notifications = [], errors = []
    const stub = {
        portal: landing, authorize: async () => ok(),
        handle: async req => {
            const path = new URL(req.url).pathname
            if (path.endsWith('/fudanbus/wap/default/lists')) return reply(busData)
            if (path.endsWith('/fudanelec/wap/default/info')) return reply({e: 0, d: {fj_surplus: '100', ignored: forbidden}})
            if (path.endsWith('/getspaceseat')) return reply({code: 1, data: [{campusName: '示例馆', inNum: 9}]})
            if (path.endsWith('/api/login')) return reply({access: 'mock-access', refresh: 'mock-refresh'})
            if (path.endsWith('/api/holes')) return reply([{id: 12, floors: {first_floor: {content: '示例'}}}])
            if (path.endsWith('/course-table')) return reply(timetablePage)
            if (path.endsWith('/print-data')) return reply({studentTableVms: [{id: 55, studentCode: user.username, activities: []}]})
            throw Error('缺少离线响应')
        }
    }
    const receive = async (req, direct) => {
        requests.push(req)
        try {
            assert.equal(direct, !req.sessionId)
            assert.equal(req.auth, direct ? 'fudan-uis' : undefined)
            assert.equal(typeof req.requestId, 'string')
            if (req.url === portal + '/') return await stub.portal(req)
            return await stub.handle(req)
        } catch (error) {
            errors.push(error)
            return fail('模拟响应错误')
        }
    }
    const abort = async id => {
        aborted.push(id)
        return ok()
    }
    const sessions = {
        open: async input => {
            opened.push(input)
            return ok({sessionId: input.sessionId ?? 'window-' + opened.length})
        },
        waitForReturn: async (id, url) => {
            returned.push({id, url})
            return stub.authorize(id, url)
        },
        fetch: req => receive(req, false),
        close: async id => {closed.push(id); return ok()},
        abort
    }
    let api
    const ctx = {
        plugin: {signal: plugin.signal},
        host: {
            accounts: {getState: async () => ok({...account})},
            messagePreferences: {get: async () => ok({identity: 'student', educationLevel: 'undergraduate'})}
        },
        services: {
            expose: methods => {api = methods},
            override: (key, handler) => {routes[key] = handler}
        },
        events: {
            publish: async (...args) => {notifications.push(args); return ok()},
            on: (key, handler) => {
                events[key] = handler
                return () => delete events[key]
            }
        },
        sessions: {fetch: req => receive(req, true), abort},
        testSessions: sessions
    }
    const stop = activate ? launch(ctx) : start(ctx, sessions)
    t.after(async () => {
        await stop()
        assert.deepEqual(errors, [])
        assert.ok(notifications.every(([key, payload]) => key === 'route.changed' && payload === undefined))
    })
    const ticket = () => {
        const value = crypto.randomUUID()
        events['vpn.authorize'](value)
        return value
    }
    const control = async (action, input) => data(await api.control({action, ...input}, ticket()))
    const status = async () => data(await api.control({action: 'status'}))
    const settled = () => until(async () => {
        const state = await status()
        return !state.pending && !state.communityPending
    })
    const connect = async (mode = 'force') => {
        await control('mode', {mode})
        assert.equal((await control('login')).pending, true)
        await settled()
        const state = await status()
        assert.ok(state.connected, state.error)
        return state
    }
    const login = async () => {
        assert.equal((await control('communityLogin', share)).communityPending, true)
        await settled()
        assert.equal((await status()).communitySignedIn, true)
    }
    const read = (query, signal) => api.readCampus(query, context(signal))
    return {account, api, control, status, settled, connect, login, stub, ticket, read,
        routes, events, opened, returned, closed, requests, aborted, plugin}
}

test('启动和停用只注册约定查询，控制票仅供页面单次使用且账号切换时清空', async t => {
    const f = await fixture(t, true)
    const initial = await f.status()
    assert.equal(initial.mode, 'off')
    assert.equal(initial.community, true)
    assert.deepEqual(Object.keys(f.routes).sort(), ['campusCard.balance', 'library.crowding', 'research.floors',
        'research.image', 'research.posts', 'research.searchCandidates', 'timetable.cached', 'timetable.get', 'timetable.setStartDate'])
    for (const route of Object.values(f.routes)) assert.equal(data(await route(null, fallback)), 'original')
    const command = {action: 'mode', mode: 'force'}
    rejected(await f.api.control(command))
    const ticket = f.ticket()
    assert.equal(data(await f.api.control(command, ticket)).mode, 'force')
    rejected(await f.api.control(command, ticket))
    const stale = f.ticket()
    f.events[accountChanged]()
    rejected(await f.api.control(command, stale))
    assert.equal(f.requests.length, 0)
    f.plugin.abort()
    assert.deepEqual(f.events, {})
})

test('强制模式登录前阻断查询，登录只打开一次窗口并等待学校返回，不重载门户', async t => {
    const f = await fixture(t)
    await f.control('mode', {mode: 'force'})
    rejected(await f.read(bus), /WebVPN/)
    rejected(await f.routes['library.crowding'](false, missing), /WebVPN/)
    const auth = Promise.withResolvers()
    f.stub.authorize = () => auth.promise
    await f.control('login')
    await until(() => f.returned.length)
    assert.equal(f.requests.length, 0)
    rejected(await f.read(bus))
    auth.resolve(ok())
    await f.settled()
    assert.equal((await f.status()).connected, true)
    assert.deepEqual(f.opened.map(item => item.url), [portal + '/login?cas_login=true'])
    assert.deepEqual(f.returned, [{id: 'window-1', url: portal + '/'}])
    assert.deepEqual(f.requests.map(item => item.url), [portal + '/'])
    assert.equal(data(await f.routes['library.crowding'](false, missing)).items[0].count, 9)
    assert.equal(f.requests.at(-1).sessionId, 'window-1')
    await f.control('logout')
    assert.deepEqual(f.closed, ['window-1'])
    assert.equal(data(await f.routes['library.crowding'](false, fallback)), 'original')
})

test('等待学校认证时断开，迟到返回不能重新接通或泄露旧窗口', async t => {
    const f = await fixture(t)
    const pending = Promise.withResolvers()
    f.stub.authorize = () => pending.promise
    await f.control('mode', {mode: 'force'})
    await f.control('login')
    await until(() => f.returned.length)
    await f.control('logout')
    pending.resolve(ok())
    await wait(10)
    assert.deepEqual(f.closed, ['window-1'])
    assert.equal(f.requests.length, 0)
    assert.equal((await f.status()).mode, 'off')
    assert.equal((await f.status()).connected, false)
})

test('一次认证失败可以重试，门户瞬时故障不清除会话，连续两次要求登录才失效', async t => {
    const f = await fixture(t)
    f.stub.authorize = () => fail('模拟超时')
    await f.control('mode', {mode: 'force'})
    await f.control('login')
    await f.settled()
    assert.equal((await f.status()).connected, false)
    assert.deepEqual(f.closed, ['window-1'])
    f.stub.authorize = () => ok()
    await f.connect()
    f.stub.portal = () => reply('未就绪', 503)
    await f.control('check')
    await f.settled()
    assert.equal((await f.status()).connected, true)
    assert.ok((await f.status()).error)
    let count = 0
    f.stub.portal = () => ++count === 1 ? redirect(portal + '/login') : landing()
    await f.control('check')
    await f.settled()
    assert.equal((await f.status()).connected, true)
    assert.equal(count, 2)
    f.stub.portal = () => reply('<html><input type="password"></html>')
    await f.control('check')
    await f.settled()
    assert.equal((await f.status()).connected, false)
    assert.deepEqual(f.closed, ['window-1', 'window-2'])
    rejected(await f.read(bus), /WebVPN/)
})

test('校车 10013 与校方登录跳转触发一次二次授权，在已连接窗口内重试同一表单', async t => {
    const f = await fixture(t)
    await f.connect()
    for (const first of [reply({e: '10013'}), redirect('https://zlapp.fudan.edu.cn/uc/wap/login')]) {
        let tries = 0
        f.stub.handle = () => ++tries === 1 ? first : reply(busData)
        const dataBus = data(await f.read(bus))
        assert.deepEqual(JSON.parse(dataBus.body), busData)
        assert.equal(tries, 2)
        const [a, b] = f.requests.slice(-2)
        assert.equal(a.url, b.url)
        assert.ok(a.url.startsWith(portal + '/https/'))
        assert.equal(a.method, 'POST')
        assert.equal(a.body, bus.body)
        assert.equal(b.body, bus.body)
        assert.equal(a.headers['X-Requested-With'], undefined)
        assert.equal(f.opened.at(-1).sessionId, 'window-1')
        assert.equal(f.returned.at(-1).url, a.url)
    }
    assert.equal(f.opened.length, 3)
    assert.deepEqual(f.closed, [])
})

test('无位置的重定向仅触发已知校车页验证，确认网关后沿用已授权会话', async t => {
    const f = await fixture(t)
    await f.connect()
    let calls = 0
    f.stub.handle = () => ++calls === 1 ? reply('', 0) : reply(busData)
    assert.deepEqual(JSON.parse(data(await f.read(bus)).body), busData)
    assert.equal(f.opened.length, 2)
    assert.equal(f.opened.at(-1).sessionId, 'window-1')
    assert.equal(f.opened.at(-1).url, f.requests.at(-1).url)
    assert.equal(calls, 2)
    assert.equal((await f.status()).connected, true)
})

test('校车二次认证超时、页面取消或重复失效不会断开校园网和其他服务', async t => {
    const f = await fixture(t)
    await f.connect()
    const respond = f.stub.handle
    f.stub.handle = req => req.url.endsWith('/lists') ? reply({e: 10013}) : respond(req)
    for (const reason of ['等待超时', '用户取消', '仍需授权']) {
        f.stub.authorize = () => reason === '仍需授权' ? ok() : fail(reason)
        const before = f.requests.length
        rejected(await f.read(bus), /认证/)
        assert.equal(f.requests.length, before + 2)
        assert.equal((await f.status()).connected, true)
        assert.equal(JSON.parse(data(await f.read(electric)).body).d.fj_surplus, '100')
        assert.deepEqual(f.closed, [])
    }
    assert.equal(f.opened.length, 4)
})

test('取消校车调用时忽略迟到的二次认证，不重发校车表单，其他查询仍可使用', async t => {
    const f = await fixture(t)
    await f.connect()
    const pending = Promise.withResolvers()
    const controller = new AbortController()
    f.stub.authorize = () => pending.promise
    const respond = f.stub.handle
    f.stub.handle = req => req.url.endsWith('/lists') ? reply({e: 10013}) : respond(req)
    const request = f.read(bus, controller.signal)
    await until(() => f.returned.length === 2)
    controller.abort()
    pending.resolve(ok())
    rejected(await request)
    assert.equal(f.requests.filter(req => req.url.endsWith('/lists')).length, 1)
    assert.equal(data(await f.routes['library.crowding'](false, missing)).items[0].count, 9)
    assert.deepEqual(f.closed, [])
})

test('自动模式按网络错误切换，已用 VPN 的课表继续读写同一缓存', async t => {
    const f = await fixture(t)
    await f.connect('auto')
    const route = f.routes['library.crowding']
    assert.equal(data(await route(false, fallback)), 'original')
    rejected(await route(false, async () => fail('参数无效')), /参数无效/)
    assert.equal(f.requests.length, 1)
    const offline = async () => fail('网络错误')
    assert.equal(data(await route(false, offline)).items[0].count, 9)
    assert.equal(data(await f.routes['timetable.get']({}, offline)).semesterId, '1')
    assert.equal(data(await f.routes['timetable.cached'](undefined, missing)).startDate, '2026-03-01')
    assert.equal(data(await f.routes['timetable.setStartDate']('2026-02-22', missing)).startDate, '2026-02-22')
    assert.equal(data(await f.routes['timetable.cached'](undefined, missing)).startDate, '2026-02-22')
    await f.control('logout')
    assert.equal(data(await f.routes['timetable.cached'](undefined, fallback)), 'original')
})

test('自动模式对校车先直连，网络失败转网关，HTTP 业务错误不重放，内网教室始终走网关', async t => {
    const f = await fixture(t)
    await f.connect('auto')
    const respond = f.stub.handle
    f.stub.handle = req => req.url === bus.url ? fail('模拟超时') : respond(req)
    assert.deepEqual(JSON.parse(data(await f.read(bus)).body), busData)
    assert.equal(f.requests[1].auth, 'fudan-uis')
    assert.equal(f.requests[2].sessionId, 'window-1')
    f.stub.handle = () => reply(forbidden, 409, {'set-cookie': forbidden})
    assert.deepEqual(data(await f.read(bus)), {ok: false, status: 409, headers: {}, body: ''})
    assert.equal(f.requests.length, 4)
    f.stub.handle = () => reply(Buffer.from('示例教室').toString('base64'))
    const result = data(await f.read({url: 'https://classroom.campus.invalid/daystatus.asp?b=H2&day=2026-03-02'}))
    assert.equal(result.body, '示例教室')
    assert.equal(f.requests.at(-1).responseType, 'base64')
    assert.equal(f.requests.at(-1).sessionId, 'window-1')
})

test('直连登录重定向仅为当前服务建窗，重用同源会话并在退出时清理', async t => {
    const f = await fixture(t)
    const respond = f.stub.handle
    f.stub.handle = req => req.sessionId ? respond(req) : fail('该请求不允许重定向')
    assert.deepEqual(JSON.parse(data(await f.read(bus)).body), busData)
    assert.equal(JSON.parse(data(await f.read(electric)).body).d.fj_surplus, '100')
    assert.deepEqual(f.opened.map(item => item.url), [bus.url])
    assert.deepEqual(f.requests.map(item => item.sessionId), [undefined, 'window-1', 'window-1'])
    await f.control('logout')
    assert.deepEqual(f.closed, ['window-1'])
})

test('未支持的地址、额外请求头、未知表单字段和非只读请求在出站前拒绝', async t => {
    const f = await fixture(t)
    for (const input of [
        {url: external}, {url: 'https://id.fudan.edu.cn/'}, {url: bus.url, method: 'DELETE'},
        {...electric, headers: {Authorization: forbidden}}, {...bus, body: 'holiday=1&holiday=0'},
        {...bus, body: 'holiday=1&extra=1'}, {...bus, body: 'holiday=2'}, {url: print + '?extra=1'},
        {url: campus + 'sheet/info/55?semester=1'}, {url: 'https://classroom.campus.invalid/daystatus.asp?b=H2&day=2026-02-30'}
    ]) rejected(await f.read(input))
    assert.equal(f.requests.length, 0)
    assert.equal(f.opened.length, 0)
})

test('校园和社区异常跳转不跟随，第三方不能获取身份信息或接收表单', async t => {
    const f = await fixture(t)
    await f.connect()
    await f.login()
    const after = f.requests.length
    f.stub.handle = () => redirect(external)
    rejected(await f.read(bus), /跳转/)
    rejected(await f.api.forum({}, f.ticket()))
    assert.equal((await f.status()).connected, true)
    assert.equal(f.opened.length, 1)
    const tail = f.requests.slice(after)
    assert.equal(tail.length, 3)
    assert.ok(tail.every(req => new URL(req.url).origin === portal))
    assert.equal(tail[0].headers.Authorization, undefined)
    assert.equal(tail[1].headers.Authorization, 'Bearer mock-access')
    assert.equal(tail[2].headers, undefined)
})

test('用户切换会清理登录、作用域和票据并中断在途请求，迟到响应不可见', async t => {
    const f = await fixture(t)
    await f.connect()
    await f.login()
    const ticket = f.ticket()
    const pending = Promise.withResolvers()
    f.stub.handle = () => pending.promise
    const request = f.read(electric)
    await until(() => f.requests.at(-1).url.endsWith('/info'))
    const id = f.requests.at(-1).requestId
    f.account.username = 'next'
    f.events[accountChanged]()
    pending.resolve(reply({e: 0, d: {fj_surplus: forbidden}}))
    rejected(await request, /账号|连接/)
    rejected(await f.api.control({action: 'login'}, ticket))
    assert.deepEqual(f.aborted, [id])
    assert.deepEqual(f.closed, ['window-1'])
    assert.equal((await f.status()).communitySignedIn, false)
    assert.equal((await f.status()).mode, 'off')
})

test('教务读权限绑定身份，课程列表、绩点及成绩只返回本人所需字段', async t => {
    const f = await fixture(t)
    await f.connect()
    assert.deepEqual(JSON.parse(data(await f.read({url: print})).body), {studentTableVms: [{id: 55}]})
    const index = {url: campus + 'my-gpa/search-index/55'}
    const rank = {url: campus + 'my-gpa/search?studentAssoc=55&grade=2025&departmentAssoc=23&majorAssoc='}
    rejected(await f.read(rank))
    f.stub.handle = () => reply('<input name="grade" value="2025"><input name="departmentAssoc" value="23"><div>' + forbidden + '</div>')
    assert.ok(!data(await f.read(index)).body.includes(forbidden))
    f.stub.handle = () => reply({data: [
        {code: forbidden, ranking: 1, major: '示例', name: forbidden},
        {code: user.username, studentAssoc: 55, ranking: 2, major: '示例', name: forbidden, credit: 20}
    ]})
    const result = data(await f.read(rank))
    assert.ok(!result.body.includes(forbidden))
    assert.deepEqual(JSON.parse(result.body), {count: 2, majorCount: 2, data: [{
        code: user.username, ranking: 2, major: '示例', credit: 20, ordinal: 2, majorRank: 2, majorOrdinal: 2
    }]})
    f.stub.handle = () => reply({semesterId2studentGrades: {'1': [{courseName: '示例课', unused: forbidden}], '2': [{courseName: forbidden}]}})
    const grades = data(await f.read({url: campus + 'sheet/info/55?semester=1'}))
    assert.deepEqual(JSON.parse(grades.body), {semesterId2studentGrades: {'1': [{courseName: '示例课'}]}})
    f.stub.handle = () => reply({studentTableVms: [{id: 66, studentCode: 'other'}]})
    rejected(await f.read({url: print}), /身份/)
    const count = f.requests.length
    rejected(await f.read(index))
    rejected(await f.read(rank))
    assert.equal(f.requests.length, count)
})

test('校园卡只能提交会话占位符，验证信息和内部响应头不传给消费插件', async t => {
    const f = await fixture(t)
    await f.connect()
    const body = new URLSearchParams({aaxmlrequest: 'true', pageNo: '1', tabNo: '1', 'pager.offset': '10',
        tradename: '', starttime: '2026-03-01', endtime: '2026-03-31', timetype: '1', _tradedirect: 'on', _csrf: 'session'})
    const query = {url: history, method: 'POST', body: body.toString()}
    const index = {url: 'https://ecard.fudan.edu.cn/epay/consume/index'}
    f.stub.handle = input => input.url.endsWith('/index') ? reply('<meta name="_csrf" content="' + forbidden + '">') :
        reply('<rows/>', 200, {'set-cookie': forbidden})
    const result = data(await f.read(index))
    assert.ok(result.body.includes('session') && !result.body.includes(forbidden))
    const page = data(await f.read(query))
    assert.deepEqual(page, {status: 200, ok: true, headers: {'content-type': 'text/plain'}, body: '<rows/>'})
    const request = f.requests.at(-1)
    assert.equal(new URLSearchParams(request.body).get('_csrf'), forbidden)
    assert.equal(request.headers.Referer, f.requests.at(-2).url)
    const count = f.requests.length
    rejected(await f.read({...query, body: query.body.replace('session', 'other')}))
    rejected(await f.read({...query, body: query.body.replace('2026-03-31', '2026-04-30')}))
    assert.equal(f.requests.length, count)
})

test('社区登录仅走网关，关闭分流后保留原网络，拒绝向其他地址发送认证头', async t => {
    const f = await fixture(t)
    await f.connect('auto')
    const posts = f.routes['research.posts']
    rejected(await posts(null, fallback), /旦挞/)
    await f.login()
    const request = f.requests.at(-1)
    assert.ok(request.url.startsWith(portal + '/https/') && request.url.endsWith('/api/login'))
    assert.equal(request.method, 'POST')
    assert.deepEqual(JSON.parse(request.body), share)
    assert.equal(request.auth, undefined)
    assert.doesNotMatch(JSON.stringify(await f.status()), /mock-access|mock-refresh|fixture-input|example\.invalid/)
    rejected(await f.api.forum({}, 'missing'))
    rejected(await f.routes['research.image'](external, fallback))
    assert.equal(f.requests.length, 2)
    assert.deepEqual(data(await f.api.forum({}, f.ticket())), [{id: 12, content: '示例'}])
    await f.control('community', {enabled: false})
    assert.equal(data(await posts(null, fallback)), 'original')
    rejected(await f.api.forum({}, f.ticket()))
    rejected(await f.api.control({action: 'communityLogin', ...share}, f.ticket()))
    assert.equal((await f.status()).communitySignedIn, false)
    assert.equal(f.requests.length, 3)
})

test('退出社区会取消在途读取并阻止排队的课评发出，校方服务不受影响', async t => {
    const f = await fixture(t)
    await f.connect()
    await f.login()
    const pending = Promise.withResolvers()
    const respond = f.stub.handle
    f.stub.handle = req => req.url.includes('/api/holes') ? pending.promise : respond(req)
    const current = f.api.forum({}, f.ticket())
    await until(() => f.requests.at(-1).url.includes('/api/holes'))
    const id = f.requests.at(-1).requestId
    const queued = f.api.review('课程', f.ticket())
    await f.control('communityLogout')
    assert.deepEqual(f.aborted, [id])
    pending.resolve(reply([{id: 12, floors: {first_floor: {content: forbidden}}}]))
    rejected(await current)
    rejected(await queued)
    assert.ok(!f.requests.some(req => req.url.includes('/course_groups/')))
    assert.equal(data(await f.routes['library.crowding'](false, missing)).items[0].count, 9)
    assert.equal((await f.status()).communitySignedIn, false)
    assert.deepEqual(f.closed, [])
})

test('取消社区登录时不保留迟到的令牌，也不将响应错误正文暴露给用户', async t => {
    const f = await fixture(t)
    await f.connect()
    const pending = Promise.withResolvers()
    f.stub.handle = () => pending.promise
    await f.control('communityLogin', share)
    await until(() => f.requests.at(-1).url.endsWith('/api/login'))
    await f.control('communityLogout')
    pending.resolve(reply({access: 'late', refresh: 'stale'}))
    await wait(10)
    assert.equal((await f.status()).communitySignedIn, false)
    assert.equal(f.aborted.length, 1)
    f.stub.handle = () => reply(forbidden, 403)
    await f.control('communityLogin', share)
    await f.settled()
    const state = await f.status()
    assert.ok(state.communityError)
    assert.doesNotMatch(JSON.stringify(state), /PRIVATE_FIXTURE|mock-access|mock-refresh|fixture-input|example\.invalid/)
})
