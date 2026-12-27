const assert = require('node:assert/strict')
const {test} = require('node:test')
const {EventEmitter} = require('node:events')
const {PassThrough} = require('node:stream')
const {join} = require('node:path')
const {build} = require('esbuild')

const portal = 'https://webvpn.fudan.edu.cn'
const outside = 'https://example.invalid/'
const directory = join(__dirname, 'mock-plugin')
const open = {url: portal + '/login?cas_login=true', allowedOrigins: [portal, 'https://id.fudan.edu.cn']}
const privateText = 'PRIVATE_FIXTURE'
const env = {SystemRoot: 'SystemRoot', PATH: 'Path', Temp: 'Temp', API_TOKEN: privateText,
    HTTP_PROXY: privateText, NODE_OPTIONS: privateText, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: privateText}
const limit = 8 * 1024 * 1024
const encoded = text => Buffer.from(text).toString('base64')
const body = (value, headers = {}, status = 200) => ({body: encoded(value), status, headers})
const json = (input, data) => JSON.stringify({id: input.id, ok: true, data}) + '\r\n'

async function bundle(platform, arch) {
    const {outputFiles} = await build({
        stdin: {
            contents: "export {createSessions} from './sessions'; export {connect} from 'node:child_process'",
            resolveDir: join(__dirname, '../backend')
        },
        define: {'process.platform': JSON.stringify(platform), 'process.arch': JSON.stringify(arch), 'process.env': JSON.stringify(env)},
        plugins: [{name: 'mock-child', setup(builder) {
            builder.onResolve({filter: /^node:child_process$/}, () => ({path: 'process', namespace: 'fixture'}))
            builder.onLoad({filter: /.*/, namespace: 'fixture'}, () => ({
                contents: 'export let spawn; export function connect(handler){spawn = handler}'
            }))
        }}],
        bundle: true, platform: 'node', target: 'node24', format: 'esm', write: false
    })
    return import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64'))
}

const windows = bundle('win32', 'x64')
function assertFailure(result, pattern) {
    assert.equal(result.ok, false)
    assert.doesNotMatch(result.error, /PRIVATE_FIXTURE|example\.invalid/)
    if (pattern) assert.match(result.error, pattern)
}

function fakeChild() {
    const child = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(), stdout: new PassThrough(), exitCode: null, pid: 11, commands: [],
        finish(code = 0) {
            if (this.exitCode !== null) return
            this.exitCode = code
            this.emit('exit', code)
        },
        kill() { this.finish(1) },
        send(input, data) { this.stdout.write(json(input, data)) },
        reject(input, error) { this.stdout.write(JSON.stringify({id: input.id, ok: false, error}) + '\n') }
    })
    child.stdin.on('data', chunk => {
        const frame = chunk.toString()
        assert.equal(frame.indexOf('\n'), frame.length - 1)
        const command = JSON.parse(frame)
        child.commands.push(command)
        if (command.action === 'close') child.send(command)
        else child.handle?.(command)
    })
    return child
}

async function fixture(t, module = windows) {
    const {connect, createSessions} = await module
    const children = [], launches = []
    const controller = new AbortController()
    const stub = {handle: (child, cmd) => {
        if (cmd.action === 'open') child.send(cmd)
    }}
    connect((exe, args, options) => {
        launches.push({exe, args, options})
        const child = fakeChild()
        child.handle = cmd => stub.handle(child, cmd)
        children.push(child)
        return child
    })
    const sessions = createSessions({plugin: {directory, signal: controller.signal}})
    t.after(() => {
        controller.abort()
        for (const child of children) child.finish()
    })
    const start = async () => {
        const result = await sessions.open(open)
        assert.ok(result.ok, result.error)
        return result.data.sessionId
    }
    const fetch = (sessionId, options = {}) => sessions.fetch({sessionId, url: portal + '/', ...options})
    return {sessions, start, fetch, children, launches, controller, stub}
}

test('仅 Windows x64 创建助手，命令行不带地址或凭据，环境只保留运行必需项', async t => {
    for (const [platform, arch] of [['linux', 'x64'], ['win32', 'arm64']]) {
        const f = await fixture(t, bundle(platform, arch))
        assertFailure(await f.sessions.open(open), /Windows x64/)
        assert.equal(f.children.length, 0)
    }
    const f = await fixture(t)
    const id = await f.start()
    assert.equal(f.launches.length, 1)
    const {exe, args, options} = f.launches[0]
    assert.equal(exe, join(directory, 'native', 'CampusSession.exe'))
    assert.deepEqual(args, [])
    assert.equal(options.cwd, join(directory, 'native'))
    assert.equal(options.windowsHide, true)
    assert.deepEqual(options.stdio, ['pipe', 'pipe', 'ignore'])
    assert.match(options.env.TEMP, /[\\/]fdunav-webview-[a-zA-Z0-9]{6}$/)
    assert.deepEqual(options.env, {SystemRoot: 'SystemRoot', PATH: 'Path', TEMP: options.env.TEMP, TMP: options.env.TEMP})
    const [child] = f.children
    const first = child.commands[0]
    assert.equal(first.action, 'open')
    assert.equal(first.url, open.url)
    assert.deepEqual(first.allowedOrigins, open.allowedOrigins)
    child.handle = cmd => child.send(cmd)
    const again = await f.sessions.open({sessionId: id, url: portal + '/'})
    assert.equal(again.data.sessionId, id)
    assert.equal(child.commands[1].allowedOrigins, undefined)
    assert.equal(f.children.length, 1)
    await f.sessions.waitForReturn(id, portal + '/')
    assert.equal(child.commands[2].action, 'wait')
    assert.equal(child.commands[2].timeoutMs, 240000)
})

test('子进程按行分帧，多字节拆包与合并、乱序、重复和迟到回复按 ID 配对', async t => {
    const f = await fixture(t)
    const id = await f.start()
    const [child] = f.children
    const first = f.fetch(id)
    const second = f.fetch(id)
    const [a, b] = child.commands.slice(1)
    assert.notEqual(a.id, b.id)
    const chunk = Buffer.from('\n' + json(b, body('第二条', {ignored: '示例'})) +
        json(b, body('重复')) + json({id: 'unknown'}, body('无关')) + json(a, body('第一条')))
    const split = chunk.indexOf('示例') + 1
    child.stdout.write(chunk.subarray(0, split))
    child.stdout.write(chunk.subarray(split))
    assert.equal((await first).data.body, '第一条')
    assert.equal((await second).data.body, '第二条')
    const third = f.fetch(id)
    child.send(a, body('迟到'))
    child.send(child.commands.at(-1), body('第三条'))
    assert.equal((await third).data.body, '第三条')
})

test('跨站拒绝保留助手错误分类，重定向只返回位置，不跟随或转交 Cookie', async t => {
    const f = await fixture(t)
    const id = await f.start()
    const [child] = f.children
    child.handle = cmd => child.reject(cmd, 'DENIED')
    assertFailure(await f.fetch(id, {url: outside}), /允许范围/)
    child.handle = cmd => child.send(cmd, body('', {
        location: outside, 'set-cookie': privateText, 'content-type': 'Text/Plain', ignored: privateText
    }, 302))
    const result = await f.fetch(id)
    assert.deepEqual(result.data, {status: 302, ok: false, body: '', headers: {'content-type': 'text/plain', location: outside}})
    assert.equal(child.commands.length, 3)
    child.handle = cmd => child.send(cmd, body('正常', {location: outside, 'set-cookie': privateText}))
    assert.deepEqual((await f.fetch(id)).data.headers, {'content-type': ''})
    child.handle = cmd => child.reject(cmd, privateText)
    assertFailure(await f.fetch(id), /连接失败/)
})

test('不存在的会话、主程序认证选项、错误表单和超限请求不发入管道', async t => {
    const f = await fixture(t)
    const id = await f.start()
    const [child] = f.children
    child.handle = cmd => child.send(cmd, body('意外发送'))
    assertFailure(await f.fetch('other'))
    for (const options of [{auth: 'fudan-uis'}, {method: 'GET', body: ''}, {method: 'PATCH'},
        {method: 'POST', body: {value: 1}}, {method: 'POST', body: '文'.repeat(Math.floor(limit / 3) + 1)}]) {
        assertFailure(await f.fetch(id, options), /允许范围/)
    }
    assert.equal(child.commands.length, 1)
    const payload = JSON.stringify({content: '模拟正文\n多行内容'})
    await f.fetch(id, {method: 'POST', body: payload, timeoutMs: 15000})
    assert.equal(child.commands[1].body, payload)
    assert.equal(child.commands[1].timeoutMs, 15000)
    assert.equal(child.commands.length, 2)
})

test('并发会话的请求编号不可复用，取消只发给持有请求的助手', async t => {
    const f = await fixture(t)
    const a = await f.start()
    const b = await f.start()
    const [first, second] = f.children
    const requestId = 'example-id'
    const pending = f.fetch(a, {requestId})
    assertFailure(await f.fetch(b, {requestId}), /允许范围/)
    assert.equal(second.commands.length, 1)
    const request = first.commands.at(-1)
    first.handle = cmd => {
        assert.equal(cmd.action, 'abort')
        assert.equal(cmd.requestId, requestId)
        first.reject(request, 'CANCELLED')
        first.send(cmd)
    }
    await f.sessions.abort(requestId)
    assertFailure(await pending, /取消/)
    await f.sessions.abort(requestId)
    assert.equal(first.commands.length, 3)
    second.handle = cmd => second.send(cmd, body('另一个会话'))
    assert.equal((await f.fetch(b, {requestId})).data.body, '另一个会话')
})

test('八个在途任务达到并发上限后仍可取消及关闭，剩余任务全部收尾', async t => {
    const f = await fixture(t)
    const id = await f.start()
    const [child] = f.children
    const running = Array.from({length: 8}, (_, i) => f.fetch(id, {requestId: String(i)}))
    assertFailure(await f.fetch(id), /等待/)
    child.handle = cmd => { if (cmd.action === 'abort') child.send(cmd) }
    await f.sessions.abort('0')
    assert.equal(child.commands.at(-1).action, 'abort')
    assert.equal(child.commands.at(-1).requestId, '0')
    await f.sessions.close(id)
    assert.equal(child.commands.at(-1).action, 'close')
    for (const request of running) assertFailure(await request, /关闭/)
    assert.equal(child.stdin.writableEnded, true)
    assertFailure(await f.fetch(id), /关闭/)
})

test('会话上限与插件停用清理所有独立助手，未完成的等待不能恢复旧会话', async t => {
    const f = await fixture(t)
    const ids = await Promise.all([f.start(), f.start(), f.start()])
    assertFailure(await f.sessions.open(open), /等待/)
    assert.equal(f.children.length, 3)
    await f.sessions.close(ids[0])
    await f.start()
    const pending = f.sessions.waitForReturn(ids[1], portal + '/')
    f.controller.abort()
    assertFailure(await pending, /关闭/)
    assertFailure(await f.sessions.open(open), /关闭/)
    for (const child of f.children) {
        assert.equal(child.commands.filter(cmd => cmd.action === 'close').length, 1)
        assert.equal(child.stdin.writableEnded, true)
    }
})

test('二进制响应保留原字节，图片仅限指定类型，异常状态及无效编码均拒绝', async t => {
    const f = await fixture(t)
    const id = await f.start()
    const [child] = f.children
    const bytes = Buffer.from([0, 1, 128, 255])
    child.handle = cmd => child.send(cmd, body(bytes, {'content-type': 'IMAGE/PNG; charset=binary'}))
    assert.equal((await f.fetch(id, {responseType: 'base64'})).data.body, encoded(bytes))
    assert.equal((await f.fetch(id, {responseType: 'dataUrl'})).data.body, 'data:image/png;base64,' + encoded(bytes))
    child.handle = cmd => child.send(cmd, body('页面', {'content-type': 'text/html'}))
    assertFailure(await f.fetch(id, {responseType: 'dataUrl'}))
    child.handle = cmd => child.send(cmd, body('', {location: portal + '/login'}, 0))
    assert.equal((await f.fetch(id)).data.headers.location, portal + '/login')
    child.handle = cmd => child.send(cmd, {...body('', {}, 0), redirected: true})
    assert.deepEqual((await f.fetch(id)).data, {ok: false, status: 0, headers: {'content-type': ''}, body: ''})
    for (const invalid of [null, body('', {}, 0), body('unexpected', {location: portal}, 0),
        body('', {}, 600), body('', {}, 199), {...body(''), body: 'bad base64'}, body('', null)]) {
        child.handle = cmd => child.send(cmd, invalid)
        assertFailure(await f.fetch(id))
    }
})

test('响应按解码字节上限校验，超大未结束帧中止助手并拒绝全部在途调用', async t => {
    const f = await fixture(t)
    const id = await f.start()
    const [child] = f.children
    child.handle = cmd => child.send(cmd, body(Buffer.alloc(limit + 1)))
    assertFailure(await f.fetch(id))
    child.handle = undefined
    const first = f.fetch(id)
    const second = f.sessions.waitForReturn(id, portal + '/')
    child.stdout.write(' '.repeat(12 * 1024 * 1024 + 1))
    assertFailure(await first, /上限/)
    assertFailure(await second, /上限/)
    assertFailure(await f.fetch(id), /关闭/)
})

test('运行时错误、管道中断和进程退出均收尾，不将助手内部消息拼入结果', async t => {
    const f = await fixture(t)
    f.stub.handle = child => child.emit('error', Error(privateText))
    assertFailure(await f.sessions.open(open), /WebView2/)
    f.stub.handle = (child, cmd) => child.send(cmd)
    for (const action of ['exit', 'stdin', 'stdout', 'invalid']) {
        const id = await f.start()
        const child = f.children.at(-1)
        child.handle = undefined
        const pending = f.fetch(id)
        if (action === 'exit') child.finish(1)
        else if (action === 'invalid') child.stdout.write(privateText + '\n')
        else child[action].emit('error', Error(privateText))
        assertFailure(await pending)
        assert.equal(child.stdin.writableEnded, true)
        assertFailure(await f.fetch(id), /关闭/)
    }
})

test('查询超时只释放当前编号，迟到结果不复用，打开助手超时则关闭进程', async t => {
    const f = await fixture(t)
    t.mock.timers.enable({apis: ['setTimeout']})
    const id = await f.start()
    const [child] = f.children
    const pending = f.fetch(id, {requestId: 'reusable', timeoutMs: 1000})
    const cmd = child.commands.at(-1)
    t.mock.timers.tick(4001)
    assertFailure(await pending, /超时/)
    const next = f.fetch(id, {requestId: 'reusable'})
    child.send(cmd, body('迟到'))
    child.send(child.commands.at(-1), body('已恢复'))
    assert.equal((await next).data.body, '已恢复')
    f.stub.handle = () => {}
    const opening = f.sessions.open(open)
    t.mock.timers.tick(45001)
    assertFailure(await opening, /超时/)
    const helper = f.children.at(-1)
    assert.equal(helper.stdin.writableEnded, true)
    t.mock.timers.tick(8001)
    assert.equal(helper.exitCode, 1)
})
