import {get} from 'node:http'
import {setTimeout as delay} from 'node:timers/promises'
import {load} from 'cheerio'
import type {BackendContext, ExternalRequest, SessionResponse} from '@host/plugin-sdk'
import {busLists, busLoginRedirect, busSessionExpired} from './campus-bus'
import {communityTarget, identityOrigins, isIdentity, isVpnLogin, portal, portalPage, vpnTarget} from './targets'

export class UserError extends Error {}
export class Offline extends UserError {}
export class Expired extends UserError {}
class LoginRequired extends UserError {}
export type Options = {body?: string; headers?: Record<string, string>; image?: boolean}
type Reply = {status: number; body: string; headers: Record<string, string>}
const card = 'https://ecard.fudan.edu.cn/epay'
const index = card + '/consume/index'
const history = card + '/consume/query'
const cancelled = '连接已变更，请重新查询。'
const authenticate = '校园服务仍需认证，请重新发起查询。'
const expired = '校园网连接已失效，请重新登录 WebVPN。'

function login(text: string) {
    return text.trimStart().startsWith('<') && /<input[^>]+type\s*=\s*["']?password|<form[^>]+id=["']logon|id\.fudan\.edu\.cn\/authserver\/login|<title[^>]*>[^<]*(?:统一身份认证|资源访问控制系统\s*登录)|cas_login=true/i.test(text.slice(0, 131072))
}

function decode(bytes: Buffer, type: string) {
    const sample = type + bytes.subarray(0, 1024).toString('latin1')
    const gb = /charset\s*=\s*["']?gb(?:k|2312|18030)/i.test(sample)
    if (!gb) {
        try {
            return new TextDecoder('utf-8', {fatal: true}).decode(bytes)
        } catch {}
    }
    return new TextDecoder('gb18030').decode(bytes)
}

async function classroom(url: string, signal: AbortSignal): Promise<Reply> {
    if (!vpnTarget(url)?.classroom) throw new UserError('无效的教室地址。')
    const target = new URL(url)
    const failed = () => new Offline('无法直连校内教室系统，请连接校园网。')
    return new Promise((resolve, reject) => {
        const req = get({
            hostname: '10.64.130.6', port: 80, path: target.pathname + target.search, agent: false,
            signal: AbortSignal.any([signal, AbortSignal.timeout(15000)])
        }, response => {
            const parts: Buffer[] = []
            let size = 0
            response.on('error', () => reject(failed()))
            response.on('data', (chunk: Buffer) => {
                size += chunk.length
                if (size > 8 * 1024 * 1024) return response.destroy(failed())
                parts.push(chunk)
            })
            response.on('end', () => {
                if (response.statusCode !== 200 || !response.complete) return reject(failed())
                resolve({status: 200, headers: {}, body: decode(Buffer.concat(parts), response.headers['content-type'] ?? '')})
            })
        })
        req.on('error', () => reject(failed()))
    })
}

function text(response: SessionResponse, binary = false): Reply {
    const {status, headers, body} = response
    if (typeof body !== 'string' && body !== null) throw new UserError('校内服务未返回可读内容。')
    return {status, headers, body: binary && body ? decode(Buffer.from(body, 'base64'), headers['content-type']) : body ?? ''}
}

function returnPage(url: string) {
    if (url.startsWith('https://my.fudan.edu.cn/data_tables/')) return 'https://my.fudan.edu.cn/'
    if (url === card || url === history) return index
    if (url.startsWith('https://fdjwgl.fudan.edu.cn/')) return 'https://fdjwgl.fudan.edu.cn/student/for-std/course-table'
    return url
}

export type WebSessions = Pick<BackendContext['sessions'], 'open' | 'waitForReturn' | 'fetch' | 'close' | 'abort'>

export class Transport {
    private gateway?: string
    private direct?: {origin: string; id: string}
    private readonly windows = new Set<string>()
    private controller = new AbortController()
    private communityController = new AbortController()
    private authorizing?: AbortSignal
    private queue: Promise<void> = Promise.resolve()
    constructor(private readonly ctx: BackendContext, private readonly sessions: WebSessions) {}

    get waitingForLogin() {
        return !!this.authorizing && !this.authorizing.aborted
    }

    private async close(id: string) {
        if (!this.windows.delete(id)) return
        if (this.gateway === id) this.gateway = undefined
        if (this.direct?.id === id) this.direct = undefined
        await this.sessions.close(id).catch(() => undefined)
    }

    async reset() {
        this.cancelCommunity()
        this.controller.abort()
        this.controller = new AbortController()
        this.queue = Promise.resolve()
        await Promise.all([...this.windows].map(id => this.close(id)))
    }

    cancelCommunity() {
        this.communityController.abort()
        this.communityController = new AbortController()
    }

    private async open(url: string, signal: AbortSignal, id?: string) {
        signal.throwIfAborted()
        const origin = new URL(url).origin
        const result = await this.sessions.open(id ? {sessionId: id, url} : {
            url, title: origin === portal ? '复旦大学 WebVPN · 统一身份认证' : '复旦大学 · 校园服务认证',
            allowedOrigins: [origin, ...identityOrigins]
        })
        if (!result.ok) {
            if (result.error.includes('WebView2') || result.error.includes('Windows x64')) {
                throw new UserError('登录组件需要 Windows x64、.NET Framework 4.8 和 Microsoft Edge WebView2 运行时。')
            }
            if (result.error === '已取消本次认证。') throw new UserError(result.error)
            throw new UserError(id ? '服务页面未能载入，请重试该项查询。' : '学校登录页未能载入，请检查网络并重试。')
        }
        const handle = result.data.sessionId
        this.windows.add(handle)
        if (signal.aborted) {
            await this.close(handle)
            throw new UserError(cancelled)
        }
        return handle
    }

    private async returned(id: string, url: string, signal: AbortSignal) {
        signal.throwIfAborted()
        const target = new URL(url)
        const stop = () => { void this.close(id) }
        signal.addEventListener('abort', stop, {once: true})
        try {
            const result = await this.sessions.waitForReturn(id, target.origin + target.pathname)
            signal.throwIfAborted()
            if (!result.ok) {
                if (result.error === '已取消本次认证。') throw new UserError(result.error)
                throw new UserError('认证窗口已关闭或等待超时，请重新发起查询。')
            }
        } finally {
            signal.removeEventListener('abort', stop)
        }
    }

    private async request(input: ExternalRequest, signal: AbortSignal) {
        signal.throwIfAborted()
        const requestId = crypto.randomUUID()
        const sessions = input.sessionId ? this.sessions : this.ctx.sessions
        const stop = () => { void sessions.abort(requestId).catch(() => undefined) }
        signal.addEventListener('abort', stop, {once: true})
        try {
            const result = await sessions.fetch({...input, timeoutMs: 20000, requestId})
            signal.throwIfAborted()
            if (!result.ok) {
                if (input.auth && /该请求不允许重定向|请先登录|需要登录认证/.test(result.error)) {
                    throw new LoginRequired(authenticate)
                }
                if (/窗口不存在|窗口已关闭|账号授权已变更/.test(result.error) && input.sessionId) {
                    if (this.gateway === input.sessionId) throw new Expired('学校认证窗口会话已关闭，请重新连接 WebVPN。')
                    await this.close(input.sessionId)
                    throw new UserError('认证窗口已关闭，请重新查询。')
                }
                throw new Offline('校内服务连接失败，请检查网络或重新认证。')
            }
            return text(result.data, input.responseType === 'base64')
        } finally {
            signal.removeEventListener('abort', stop)
        }
    }

    private async portalPage(id: string, signal: AbortSignal) {
        let url = portal + '/'
        for (let attempt = 0; attempt < 4; attempt++) {
            const reply = await this.request({url, sessionId: id}, signal)
            if (reply.headers.location && portalPage(reply.headers.location)) {
                url = reply.headers.location
                continue
            }
            if (reply.status === 401 || (reply.headers.location &&
                (isVpnLogin(reply.headers.location) || isIdentity(reply.headers.location)))) return null
            const html = reply.body.slice(0, 131072)
            if (login(html)) return null
            if (reply.status === 200 && html.trimStart().startsWith('<') && !login(html) &&
                /退出登录|退出系统|注销|常用站点|快速跳转|\/logout|vpn-portal|vpn-resource|<title>\s*资源访问控制系统\s*<\/title>[^]*id=["']app["']/i.test(html)) {
                return url.split(/[?#]/, 1)[0]
            }
            break
        }
        throw new Offline('暂时无法核实网关状态，请稍后检测连接。')
    }

    async connect() {
        const signal = this.controller.signal
        const id = await this.open(portal + '/login?cas_login=true', signal)
        try {
            await this.returned(id, portal + '/', signal)
            signal.throwIfAborted()
            this.gateway = id
            try {
                await this.check()
            } catch (error) {
                if (!(error instanceof Offline)) throw error
                await delay(1000, undefined, {signal})
                await this.check()
            }
        } catch (error) {
            await this.close(id)
            throw error
        }
    }

    async check() {
        const id = this.gateway
        const signal = this.controller.signal
        if (!id) throw new Expired(expired)
        if (await this.portalPage(id, signal)) return
        await delay(700, undefined, {signal})
        if (!await this.portalPage(id, signal)) throw new Expired('网关连续两次要求重新登录，请重新连接 WebVPN。')
    }

    private async exclusive<T>(run: (signal: AbortSignal) => Promise<T>, cancel?: AbortSignal) {
        const signal = cancel ? AbortSignal.any([this.controller.signal, cancel]) : this.controller.signal
        const task = this.queue.then(() => {
            signal.throwIfAborted()
            return run(signal)
        })
        this.queue = task.then(() => {}, () => {})
        return task
    }

    async community(url: string, options: Options = {}) {
        return this.exclusive(async signal => {
            const post = options.body !== undefined
            const target = communityTarget(url, post ? 'POST' : 'GET')
            if (!target || !this.gateway) throw new UserError('社区服务未连接。')
            const response = await this.request({
                sessionId: this.gateway, url: target, method: post ? 'POST' : 'GET',
                headers: {...options.headers, ...(post ? {'Content-Type': 'application/json'} : {})},
                body: options.body || undefined, responseType: options.image ? 'dataUrl' : 'text'
            }, signal)
            if (response.status === 0 || response.headers.location || login(response.body)) {
                await this.check()
                throw new UserError('社区服务返回了非预期跳转。')
            }
            return response
        }, this.communityController.signal)
    }

    async school(url: string, vpn: boolean, options: Options = {}, cancel?: AbortSignal) {
        return this.exclusive(async signal => {
            const target = vpnTarget(url)
            if (!target) throw new UserError('未接入此校园服务。')
            if (vpn && !this.gateway) throw new Expired(expired)
            if (target.classroom && !vpn) return classroom(url, signal)
            const base = vpn ? target.base : new URL(url).origin + '/'
            const translate = (value: string) => vpn ? vpnTarget(value)!.href : value
            const origin = new URL(url).origin
            let sessionId = vpn ? this.gateway : this.direct?.origin === origin ? this.direct.id : undefined
            const send = async (address: string, body?: string) => {
                const post = body !== undefined
                const form: Record<string, string> = post ? {'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8'} : {}
                if (post && sessionId && url !== busLists) form['X-Requested-With'] = 'XMLHttpRequest'
                if (address === history) Object.assign(form, {Accept: 'text/xml', Referer: translate(index)})
                const headers = {...form, ...options.headers}
                const input: ExternalRequest = {
                    url: translate(address), method: post ? 'POST' : 'GET', body,
                    ...(sessionId ? {sessionId} : {auth: 'fudan-uis'}),
                    ...(Object.keys(headers).length ? {headers} : {}),
                    responseType: target.classroom ? 'base64' : 'text'
                }
                const response = await this.request(input, signal)
                if (address === card && (response.status === 0 && !response.headers.location ||
                    [base + 'epay/', base + 'epay/myepay/index'].includes(response.headers.location))) {
                    return this.request({...input, url: response.headers.location || base + 'epay/myepay/index'}, signal)
                }
                return response
            }
            const challenge = async (reply: Reply) => {
                const location = reply.headers.location
                if (reply.status === 0 && !location) {
                    if (vpn) await this.check()
                    return true
                }
                if (vpn && ((location && (isVpnLogin(location) || portalPage(location))) ||
                    (login(reply.body) && /<title[^>]*>[^<]*资源访问控制系统|\/login\?cas_login=true/i.test(reply.body.slice(0, 131072))))) {
                    await this.check()
                    throw new UserError('网关已连接，当前服务未开放或需要单独认证，请稍后重新查询。')
                }
                if (location) {
                    if (isIdentity(location) || busLoginRedirect(location, base) ||
                        (location.startsWith(base) && /\/(?:login|sso|auth)(?:[/?#.]|$)/i.test(location))) return true
                    throw new UserError('已拦截意外的校园服务跳转。')
                }
                return login(reply.body) || reply.status === 401 || (url === busLists && busSessionExpired(reply.body))
            }
            const read = async () => {
                let body = options.body
                if (url === history) {
                    if (!sessionId) return
                    const page = await send(index)
                    if (await challenge(page)) return
                    if (page.status < 200 || page.status >= 300) return page
                    const csrf = load(page.body)('meta[name="_csrf"]').attr('content')
                    if (!csrf || csrf.length > 1024) throw new UserError('未取得校园卡验证信息，请重新认证。')
                    const params = new URLSearchParams(body)
                    params.set('_csrf', csrf)
                    body = params.toString()
                }
                const response = await send(url, body)
                if (!await challenge(response)) return response
            }
            const first = await read().catch(error => {
                if (!vpn && !sessionId && error instanceof LoginRequired) return
                throw error
            })
            if (first) return first
            if (target.classroom) throw new UserError(authenticate)
            const page = translate(returnPage(url))
            if (!vpn && this.direct && !sessionId) await this.close(this.direct.id)
            signal.throwIfAborted()
            const authSignal = vpn ? this.controller.signal : signal
            this.authorizing = authSignal
            try {
                sessionId = await this.open(page, authSignal, sessionId)
                await this.returned(sessionId, page, authSignal)
                if (!vpn) this.direct = {origin, id: sessionId}
            } catch (error) {
                if (vpn && !authSignal.aborted) {
                    await this.check()
                    throw new UserError('该项服务的认证没有完成，校园网仍已连接。请重试该项查询。')
                }
                if (sessionId) await this.close(sessionId)
                throw error
            } finally {
                if (this.authorizing === authSignal) this.authorizing = undefined
            }
            signal.throwIfAborted()
            const second = await read()
            if (!second) throw new UserError(authenticate)
            return second
        }, cancel)
    }
}
