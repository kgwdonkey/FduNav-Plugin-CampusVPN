const assert = require('node:assert/strict')
const {test} = require('node:test')
const {join, resolve} = require('node:path')
const {buildSync} = require('esbuild')

const host = resolve(process.env.FDUNAV_ROOT || join(__dirname, '../../FduNav-Desktop'))
const {outputFiles} = buildSync({
    entryPoints: [join(__dirname, '../backend/native.ts')],
    alias: {'@host': join(host, 'src'), cheerio: join(__dirname, '../node_modules/cheerio/dist/browser/index.js')},
    bundle: true, platform: 'node', target: 'node24', format: 'esm', write: false
})
const library = 'https://mlibrary.fudan.edu.cn/api/common/h5/getspaceseat'
const card = 'https://ecard.fudan.edu.cn/epay'
const timetable = 'https://fdjwgl.fudan.edu.cn/student/for-std/course-table'
const postgraduate = 'https://yjsxk.fudan.edu.cn/yjsxkapp/sys/xsxkappfudan/xsxkCourse/loadKbxx.do'
const table = 'timetable.get'
const cached = 'timetable.cached'
const start = 'timetable.setStartDate'
const crowd = 'library.crowding'
const balance = 'campusCard.balance'
const reply = (body, status = 200) => ({status, headers: {}, body: typeof body === 'string' ? body : JSON.stringify(body)})
const cardHtml = amount => '<span class="custname">不应返回的名字</span><div class="payway-box-bottom-item"><p>' + amount + '</p></div>'
const terms = [
    {id: 101, name: '示例秋季', startDate: '2025-09-01'},
    {id: 102, name: '示例春季', startDate: '2026-03-02'}
]
const semesterPage = '<select id="allSemesters"><option value="101">秋季</option><option value="102" selected>春季</option></select>' +
    '<script>const semesters = JSON.parse(' + JSON.stringify(JSON.stringify(terms)) + ')</script>'
const courses = term => ({studentTableVms: [{id: 55, studentCode: 'fixture', activities: [{
    lessonId: 11, lessonCode: 'DEMO', courseName: '示例' + term, weekday: 3,
    teachers: ['示例教师'], weekIndexes: [4, 1, 4], room: '示例教室', startUnit: 3, endUnit: 4
}]}]})
const undergraduate = url => {
    if (url === timetable) return reply(semesterPage)
    const term = /^\/semester\/(101|102)\/print-data$/.exec(url.slice(timetable.length))
    assert.ok(url.startsWith(timetable) && term)
    return reply(courses(term[1]))
}
const modulePromise = import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64'))
async function fixture(respond = undergraduate) {
    const {Native} = await modulePromise
    const account = {status: 'signed-in', username: 'fixture', lastLogin: 1}
    const prefs = {identity: 'student', educationLevel: 'undergraduate'}
    const ctx = {host: {
        accounts: {getState: async () => ({ok: true, data: {...account}})},
        messagePreferences: {get: async () => ({ok: true, data: {...prefs}})}
    }}
    const calls = []
    const native = new Native(async (url, options) => {
        calls.push({url, options})
        return respond(url, options)
    }, ctx)
    return {native, run: native.run.bind(native), account, prefs, calls}
}

test('图书馆保留零人数，丢弃多余字段，刷新失败不覆盖上次缓存', async () => {
    const rows = [{campusId: 11, campusName: '示例校区', inNum: '0', ignored: '无关字段'}, {campusName: '分馆', inNum: '-1'}]
    const {run, calls, native} = await fixture(() => reply({code: 1, data: rows}))
    const first = await run(crowd)
    assert.deepEqual(first.items, [{id: '11', name: '示例校区', count: 0}, {id: '分馆', name: '分馆', count: null}])
    assert.deepEqual(calls, [{url: library, options: {body: '', headers: {Accept: 'application/json'}}}])
    rows[1].campusId = 11
    await assert.rejects(run(crowd, true), /图书馆/)
    assert.deepEqual(await run(crowd, false), first)
    assert.equal(calls.length, 2)
    native.clear()
    await assert.rejects(run(crowd), /图书馆/)
    assert.equal(calls.length, 3)
})

test('校园卡缺少账户信息时只回退到余额页，余额缓存按登录批次隔离', async () => {
    let amount = '￥ 1,234.5 元'
    const {run, calls, account} = await fixture(url => reply(url === card ? '<html></html>' : cardHtml(amount)))
    const data = await run(balance)
    assert.equal(data.balance, '1234.50')
    assert.deepEqual(Object.keys(data).sort(), ['balance', 'updatedAt'])
    assert.deepEqual(calls.map(c => c.url), [card, card + '/myepay/index'])
    amount = '-1.20'
    assert.equal((await run(balance)).balance, '1234.50')
    account.lastLogin++
    assert.equal((await run(balance)).balance, '-1.20')
    assert.equal(calls.length, 4)
    amount = '1,23元'
    await assert.rejects(run(balance, true), /余额格式/)
    account.status = 'signed-out'
    await assert.rejects(run(balance), /登录/)
    assert.equal(calls.length, 6)
})

test('迟到余额遇到账号切换或连接重置不返回、不缓存', async () => {
    for (const reset of [false, true]) {
        const deferred = Promise.withResolvers()
        const started = Promise.withResolvers()
        const {run, native, account, calls} = await fixture(() => {
            if (calls.length > 1) return reply(cardHtml('2.00'))
            started.resolve()
            return deferred.promise
        })
        const pending = run(balance)
        await started.promise
        if (reset) native.clear()
        else account.username = 'next'
        deferred.resolve(reply(cardHtml('58.00')))
        await assert.rejects(pending, reset ? /连接/ : /账号/)
        assert.equal((await run(balance)).balance, '2.00')
        assert.equal(calls.length, 2)
    }
})

test('本科课表按默认学期、手动日期、跨学期切换和失效学期回退更新', async () => {
    const {run, calls} = await fixture()
    assert.equal(await run(cached), null)
    await assert.rejects(run(start, '2026-02-22'), /获取课表/)
    const initial = await run(table)
    assert.equal(initial.kind, 'undergraduate')
    assert.equal(initial.semesterId, '102')
    assert.equal(initial.startDate, '2026-03-01')
    assert.deepEqual(initial.courses[0].weeks, [1, 4])
    assert.equal(initial.courses[0].name, '示例102')
    assert.deepEqual(await run(cached), initial)
    assert.deepEqual(await run(table, {semesterId: '102'}), initial)
    assert.equal(calls.length, 2)
    await assert.rejects(run(start, '2026-03-02'), /星期日/)
    await assert.rejects(run(start, '2026-02-29'), /星期日/)
    assert.equal((await run(start, '2026-02-22')).startDate, '2026-02-22')
    assert.equal((await run(table, {refresh: true})).startDate, '2026-02-22')
    const other = await run(table, {semesterId: '101'})
    assert.equal(other.startDate, '2025-08-31')
    assert.equal(other.courses[0].name, '示例101')
    assert.equal((await run(table, {refresh: true})).semesterId, '101')
    assert.equal((await run(table, {semesterId: '888'})).semesterId, '102')
    assert.equal(calls.length, 10)
})

test('相同学期合并并发请求，拒绝冲突学期和写入，失败后可重试', async () => {
    const deferred = Promise.withResolvers()
    const started = Promise.withResolvers()
    const {run, calls} = await fixture(url => {
        if (calls.length > 1) return undergraduate(url)
        started.resolve()
        return deferred.promise
    })
    const first = run(table, {semesterId: '101'})
    await started.promise
    const second = run(table, {semesterId: '101', refresh: true})
    await assert.rejects(run(table, {semesterId: '102'}), /其他课表/)
    await assert.rejects(run(start, '2026-03-01'), /等待/)
    assert.equal(calls.length, 1)
    deferred.resolve(reply('出错', 503))
    const errors = await Promise.allSettled([first, second])
    assert.ok(errors.every(error => error.status === 'rejected' && /查询失败/.test(error.reason.message)))
    assert.equal(await run(cached), null)
    assert.equal((await run(table)).semesterId, '102')
})

test('账号、登录批次、学历或连接在取课表期间变化时丢弃旧结果', async () => {
    for (const key of ['username', 'lastLogin', 'educationLevel', 'connection']) {
        const deferred = Promise.withResolvers()
        const started = Promise.withResolvers()
        const {account, prefs, run, native} = await fixture(url => {
            if (url === timetable) return undergraduate(url)
            started.resolve()
            return deferred.promise
        })
        const pending = run(table)
        await started.promise
        if (key === 'connection') native.clear()
        else if (key === 'educationLevel') prefs.educationLevel = 'master'
        else if (key === 'username') account.username = 'next'
        else account.lastLogin++
        deferred.resolve(reply(courses('102')))
        await assert.rejects(pending, /变更/)
        assert.equal(await run(cached), null)
    }
})

test('教务系统明确返回另一账号的课表时拒绝读取并保持缓存为空', async () => {
    for (const identity of [{studentCode: 'other'}, {student: {code: 'other'}}]) {
        const {run} = await fixture(url => {
            if (url === timetable) return undergraduate(url)
            const {activities} = courses('102').studentTableVms[0]
            return reply({studentTableVms: [{...identity, activities}]})
        })
        await assert.rejects(run(table))
        assert.equal(await run(cached), null)
    }
})

test('研究生课表合并连续节次并按周次位图解码，切换角色后不复用缓存', async () => {
    const common = {KCMC: '示例课', JASMC: '示例室', JSXM: '示例教师', XQ: '2', ZCBH: '101'}
    const {run, prefs, calls} = await fixture(url => {
        assert.ok(url.startsWith(postgraduate + '?_='))
        return reply({results: [1, 2].map(n => ({...common, KSJCDM: n}))})
    })
    prefs.educationLevel = 'master'
    const result = await run(table)
    assert.equal(result.kind, 'postgraduate')
    assert.deepEqual(result.semesters, [])
    assert.equal(result.semesterId, '')
    assert.equal(result.courses.length, 1)
    assert.equal(result.courses[0].endUnit, 2)
    assert.deepEqual(result.courses[0].weeks, [1, 3])
    await run(start, '2026-03-01')
    prefs.educationLevel = 'doctoral'
    assert.equal((await run(table, {refresh: true})).startDate, '2026-03-01')
    prefs.identity = 'faculty'
    assert.equal(await run(cached), null)
    await assert.rejects(run(table), /教职/)
    prefs.identity = 'student'
    prefs.educationLevel = 'undergraduate'
    assert.equal(await run(cached), null)
    assert.equal(calls.length, 2)
})

test('刷新参数、非数字学期、无效学历和未登录请求不会触发网络读取', async () => {
    const {run, calls, prefs, account} = await fixture()
    for (const query of ['1', [], {semesterId: 5}, {semesterId: '5/print-data'}, {refresh: 'true'}]) {
        await assert.rejects(run(table, query))
    }
    await assert.rejects(run(crowd, 1))
    await assert.rejects(run(balance, null))
    prefs.educationLevel = ''
    await assert.rejects(run(table), /学历/)
    account.status = 'signed-out'
    await assert.rejects(run(balance), /登录/)
    assert.equal(calls.length, 0)
})
