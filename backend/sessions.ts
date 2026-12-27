import {spawn} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import {mkdtempSync, realpathSync} from 'node:fs'
import {lstat, realpath, rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {basename, dirname, join} from 'node:path'
import type {BackendContext, Result, SessionResponse} from '@host/plugin-sdk'
import type {WebSessions} from './transport'

const messages = new Map([
    ['CLOSED', '认证窗口已关闭。'],
    ['CANCELLED', '已取消本次认证。'],
    ['TIMEOUT', '等待学校服务超时。'],
    ['DENIED', '学校服务请求超出允许范围。'],
    ['BUSY', '请等待当前认证完成。'],
    ['TOO_LARGE', '学校服务响应超过上限。'],
    ['RUNTIME', '无法启动独立认证窗口，请确认已安装 Microsoft Edge WebView2 运行时。']
])
const failure = (code: string): Result<never> => ({ok: false, error: messages.get(code) ?? '学校服务连接失败。'})
const success = <T>(data: T): Result<T> => ({ok: true, data})
const limit = 8 * 1024 * 1024

async function removeTemporaryProfile(root: string, path: string) {
    if (dirname(path) !== root || !/^fdunav-webview-[a-zA-Z0-9]{6}$/.test(basename(path))) return
    const info = await lstat(path)
    if (!info.isDirectory() || info.isSymbolicLink() || await realpath(path) !== path) return
    await rm(path, {recursive: true, force: true, maxRetries: 10, retryDelay: 300})
}

function launch(directory: string, onExit: () => void) {
    const root = realpathSync(tmpdir())
    const profile = mkdtempSync(join(root, 'fdunav-webview-'))
    const dispose = () => { void removeTemporaryProfile(root, profile).catch(() => undefined) }
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
        /^(systemroot|windir|systemdrive|userprofile|localappdata|appdata|programdata|programfiles(\(x86\))?|programw6432|path)$/i.test(name)))
    const child = spawn(join(directory, 'native', 'CampusSession.exe'), [], {
        cwd: join(directory, 'native'), windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
        env: {...env, TEMP: profile, TMP: profile}
    })
    child.once('exit', dispose)
    child.once('error', () => { if (!child.pid) dispose() })
    const pending = new Map<string, (reply: Result<unknown>) => void>()
    let stopped = false
    let buffer = ''

    const finish = (code: string) => {
        if (stopped) return
        stopped = true
        onExit()
        for (const done of pending.values()) done(failure(code))
        pending.clear()
        buffer = ''
        child.stdin.end()
        if (child.exitCode === null && child.pid) {
            const timer = setTimeout(() => {
                if (child.exitCode === null) child.kill()
            }, 8000)
            timer.unref()
            child.once('exit', () => clearTimeout(timer))
        }
    }

    child.once('error', () => finish('RUNTIME'))
    child.once('exit', () => finish('CLOSED'))
    child.stdin.on('error', () => finish('CLOSED'))
    child.stdout.on('error', () => finish('CLOSED'))
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
        if (stopped) return
        buffer += chunk
        if (buffer.length > 12 * 1024 * 1024) return finish('TOO_LARGE')
        let end: number
        while ((end = buffer.indexOf('\n')) >= 0) {
            const line = buffer.slice(0, end).trim()
            buffer = buffer.slice(end + 1)
            if (!line) continue
            try {
                const reply = JSON.parse(line)
                if (!reply || typeof reply.id !== 'string' || typeof reply.ok !== 'boolean') return finish('INVALID')
                pending.get(reply.id)?.(reply.ok ? success(reply.data) : failure(reply.error))
            } catch {
                return finish('INVALID')
            }
        }
    })

    const send = (action: string, data: object = {}, timeout = 30000): Promise<Result<unknown>> => {
        if (stopped) return Promise.resolve(failure('CLOSED'))
        if (pending.size >= 8 && action !== 'abort' && action !== 'close') return Promise.resolve(failure('BUSY'))
        const id = randomUUID()
        return new Promise(resolve => {
            const timer = setTimeout(() => {
                pending.get(id)?.(failure('TIMEOUT'))
                if (action === 'open' || action === 'close') finish('TIMEOUT')
            }, timeout)
            pending.set(id, result => {
                clearTimeout(timer)
                pending.delete(id)
                resolve(result)
            })
            child.stdin.write(JSON.stringify({...data, action, id}) + '\n', 'utf8')
        })
    }
    const close = async () => {
        if (stopped) return
        await send('close', {}, 1500)
        finish('CLOSED')
    }
    return {send, close}
}

function decode(value: unknown, format?: string): Result<SessionResponse> {
    if (!value || typeof value !== 'object') return failure('INVALID')
    const {status, headers, body} = value as SessionResponse
    const redirected = status === 0 && body === '' && (('redirected' in value && value.redirected === true) ||
        (typeof headers?.location === 'string' && !!headers.location))
    if (!Number.isInteger(status) || (!redirected && status < 200) || status > 599 || typeof body !== 'string' ||
        body.length > Math.ceil(limit / 3) * 4 || !headers || typeof headers !== 'object') return failure('INVALID')
    const type = String(headers['content-type'] ?? '').toLowerCase()
    const resultHeaders: Record<string, string> = {'content-type': type}
    if ((redirected || status >= 300 && status < 400) && typeof headers.location === 'string') {
        resultHeaders.location = headers.location
    }
    const bytes = Buffer.from(body, 'base64')
    if (bytes.length > limit || bytes.toString('base64') !== body) return failure('INVALID')
    const ok = status >= 200 && status < 300
    let content = format === 'base64' ? body : bytes.toString()
    if (format === 'dataUrl' && ok) {
        const mime = type.split(';')[0].trim()
        if (!/^image\/(png|jpeg|gif|webp|avif)$/.test(mime)) return failure('INVALID')
        content = 'data:' + mime + ';base64,' + body
    }
    return success({ok, status, headers: resultHeaders, body: content})
}

export function createSessions(ctx: BackendContext): WebSessions {
    const active = new Map<string, ReturnType<typeof launch>>()
    const requests = new Map<string, ReturnType<typeof launch>>()
    ctx.plugin.signal.addEventListener('abort', () => {
        for (const helper of active.values()) void helper.close()
        active.clear()
        requests.clear()
    }, {once: true})
    return {
        async open(input) {
            if (ctx.plugin.signal.aborted) return failure('CLOSED')
            if (process.platform !== 'win32' || process.arch !== 'x64') {
                return {ok: false, error: '独立认证窗口仅支持 Windows x64。'}
            }
            const fresh = !('sessionId' in input)
            const id = fresh ? randomUUID() : input.sessionId
            if (fresh) {
                if (active.size >= 3) return failure('BUSY')
                active.set(id, launch(ctx.plugin.directory, () => active.delete(id)))
            }
            const helper = active.get(id)
            if (!helper) return failure('CLOSED')
            const result = await helper.send('open', {
                url: input.url, allowedOrigins: fresh ? input.allowedOrigins : undefined
            }, 45000)
            if (!result.ok) {
                if (fresh) await helper.close()
                return result
            }
            return success({sessionId: id})
        },
        async waitForReturn(sessionId, url) {
            const helper = active.get(sessionId)
            if (!helper) return failure('CLOSED')
            const result = await helper.send('wait', {url, timeoutMs: 240000}, 245000)
            return result.ok ? success(undefined) : result
        },
        async fetch(input) {
            const helper = active.get(input.sessionId ?? '')
            if (!helper || ctx.plugin.signal.aborted) return failure('CLOSED')
            const {url, method = 'GET', body, headers, requestId = randomUUID(), timeoutMs = 20000} = input
            if (input.auth || !['GET', 'POST'].includes(method) || requests.has(requestId) ||
                (body !== undefined && (method !== 'POST' || typeof body !== 'string' || Buffer.byteLength(body) > limit))) {
                return failure('DENIED')
            }
            requests.set(requestId, helper)
            try {
                const result = await helper.send('fetch', {url, method, headers, body, requestId, timeoutMs}, timeoutMs + 3000)
                return result.ok ? decode(result.data, input.responseType) : result
            } finally {
                requests.delete(requestId)
            }
        },
        async abort(requestId) {
            await requests.get(requestId)?.send('abort', {requestId}, 1500)
            return success(undefined)
        },
        async close(id) {
            const helper = active.get(id)
            active.delete(id)
            await helper?.close()
            return success(undefined)
        }
    }
}
