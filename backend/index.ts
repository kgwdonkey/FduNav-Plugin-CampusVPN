import type {BackendContext, Override, Result} from '@host/plugin-sdk'
import type {CampusQuery, CampusReply, ForumQuery, VpnCommand, VpnState} from './contracts'
import {campusResult, campusTarget, type CampusScope} from './campus-policy'
import {Transport, UserError, Offline, Expired, type WebSessions} from './transport'
import {createSessions} from './sessions'
import {Community} from './community'
import {Native} from './native'
import {busLists} from './campus-bus'

const initial = (): VpnState => ({
    mode: 'off', connected: false, pending: false, checkedAt: null, error: '',
    community: true, communitySignedIn: false, communityPending: false, communityError: ''
})
const missing = '请在校园网 VPN 插件中登录复旦 WebVPN。'
const changed = '账号或校园网连接已更改，请重新查询。'
const communityLogin = '请先在校园网 VPN 插件中单独登录旦挞。'
const ok = <T>(data: T): Result<T> => ({ok: true, data})
const fail = (error: string): Result<never> => ({ok: false, error})
const safe = (error: unknown) => error instanceof UserError ? error.message :
    error instanceof Error && /^[\u4e00-\u9fff，。 、（）]+$/.test(error.message) && error.message.length < 90 ?
        error.message : '查询失败，请检查网络和登录状态后重试。'

export function activate(ctx: BackendContext) {
    return start(ctx, createSessions(ctx))
}

export function start(ctx: BackendContext, sessions: WebSessions) {
    const transport = new Transport(ctx, sessions)
    const community = new Community(async (url, options) => {
        const version = generation
        try {
            return await transport.community(url, options)
        } catch (error) {
            if (error instanceof Expired && generation === version) void reset(error.message, false)
            throw error
        }
    })
    const native = new Native((url, options) => transport.school(url, true, options), ctx)
    const tickets = new Map<string, number>()
    let generation = 0
    let communityGeneration = 0
    let state = initial()
    let scope: CampusScope = {}
    let stopped = false
    let vpnTable = false
    let idle: ReturnType<typeof setTimeout> | undefined

    const notify = () => {
        if (!stopped) void ctx.events.publish('route.changed').catch(() => undefined)
    }
    const clearCommunity = () => {
        communityGeneration++
        transport.cancelCommunity()
        community.clear()
        state.communitySignedIn = state.communityPending = false
        state.communityError = ''
    }
    function invalidate() {
        generation++
        native.clear()
        vpnTable = false
        scope = {}
    }
    function reset(error = '', off = true) {
        invalidate()
        clearCommunity()
        clearTimeout(idle)
        state = {...initial(), mode: off ? 'off' : state.mode, community: state.community, error}
        notify()
        return transport.reset()
    }
    function touch() {
        clearTimeout(idle)
        if (state.connected) idle = setTimeout(() => void reset('校园网会话已闲置两小时，请重新登录。', false), 7200000)
    }
    function check(version: number) {
        if (stopped || version !== generation) throw new UserError(changed)
    }
    function snapshot() {
        return {...state, communitySignedIn: community.signedIn}
    }
    function errorResult(error: unknown, version: number) {
        if (version !== generation) return fail(changed)
        if (error instanceof Expired) void reset(error.message, false)
        return fail(safe(error))
    }
    async function account(required = true) {
        const result = await ctx.host.accounts.getState()
        if (!result.ok) throw new UserError('无法确认当前登录状态。')
        const {username, status, lastLogin} = result.data
        if (required && (!username || status !== 'signed-in')) throw new UserError('请先在主程序登录复旦账号。')
        return {username: username ?? '', key: JSON.stringify([username, status, lastLogin])}
    }

    async function readCampus(input: CampusQuery, call: {signal: AbortSignal}): Promise<Result<CampusReply>> {
        const version = generation
        try {
            const url = campusTarget(input, scope)
            const user = await account(url !== busLists)
            check(version)
            let vpn = state.mode === 'force' || (state.mode === 'auto' && state.connected && url.startsWith('http://10.64.130.6/'))
            if (vpn && !state.connected) throw new UserError(missing)
            if (state.pending) throw new UserError('请等待校园网认证完成。')
            const send = (route: boolean) => transport.school(url, route, {body: input.body}, call.signal)
            const response = await send(vpn).catch(error => {
                check(version)
                if (!vpn && state.mode === 'auto' && state.connected && error instanceof Offline) {
                    vpn = true
                    return send(true)
                }
                throw error
            })
            if ((await account(false)).key !== user.key) throw new UserError(changed)
            check(version)
            call.signal.throwIfAborted()
            const {status} = response
            if (status < 200 || status >= 300) return ok({ok: false, status, headers: {}, body: ''})
            const body = campusResult(url, response.body, scope, user.username)
            if (vpn) touch()
            return ok({ok: true, status, headers: {'content-type': 'text/plain'}, body})
        } catch (error) {
            return errorResult(error, version)
        }
    }

    const offTicket = ctx.events.on('vpn.authorize', (ticket: unknown) => {
        if (typeof ticket !== 'string' || !/^[a-f0-9-]{36}$/i.test(ticket)) return
        const now = Date.now()
        for (const [key, time] of tickets) if (time < now) tickets.delete(key)
        if (tickets.size < 32) tickets.set(ticket, now + 10000)
    })
    function requireTicket(ticket: unknown) {
        if (typeof ticket !== 'string' || (tickets.get(ticket) ?? 0) < Date.now() || !tickets.delete(ticket)) {
            throw new UserError('请从校园网 VPN 页面操作。')
        }
    }
    async function authenticate(version: number, login: boolean) {
        try {
            await account()
            check(version)
            if (login) await transport.connect()
            else await transport.check()
            check(version)
            state.connected = true
            state.checkedAt = Date.now()
            state.error = ''
            touch()
        } catch (error) {
            if (generation !== version) return
            if (!login && error instanceof Offline) {
                state.error = error.message
                return
            }
            void reset(safe(error), false)
        } finally {
            if (generation === version) {
                state.pending = false
                if (login) notify()
            }
        }
    }
    async function control(command: VpnCommand, ticket?: string): Promise<Result<VpnState>> {
        const version = generation
        try {
            if (command.action === 'status') return ok(snapshot())
            requireTicket(ticket)
            if (command.action === 'logout' || (command.action === 'mode' && command.mode === 'off')) {
                await reset()
                return ok(snapshot())
            }
            if (command.action === 'communityLogout') {
                clearCommunity()
                return ok(snapshot())
            }
            if (state.pending) return fail('校园网正在认证，请稍后再试。')
            switch (command.action) {
                case 'mode':
                    if (command.mode !== 'auto' && command.mode !== 'force') return fail('请选择连接方式。')
                    if (typeof command.community === 'boolean') state.community = command.community
                    if (!state.community) clearCommunity()
                    if (state.mode !== command.mode) {
                        invalidate()
                        state.mode = command.mode
                        notify()
                    }
                    break
                case 'login':
                case 'check': {
                    if (state.mode === 'off' || (command.action === 'check' && !state.connected)) return fail(missing)
                    if (command.action === 'login') void reset('', false)
                    state.pending = true
                    void authenticate(generation, command.action === 'login')
                    break
                }
                case 'community':
                    if (typeof command.enabled !== 'boolean') return fail('社区设置无效。')
                    state.community = command.enabled
                    if (!state.community) clearCommunity()
                    break
                case 'communityLogin': {
                    if (!state.connected || !state.community || state.communityPending) return fail(missing)
                    clearCommunity()
                    const stamp = communityGeneration
                    state.communityPending = true
                    void community.login(command.email, command.password).then(() => {
                        if (stamp === communityGeneration) touch()
                    }).catch(() => {
                        if (stamp !== communityGeneration) return
                        state.communityError = '旦挞登录失败，请检查邮箱、密码及校园网连接。'
                    }).finally(() => {
                        if (stamp === communityGeneration) state.communityPending = false
                    })
                    break
                }
                default: return fail('操作无效。')
            }
            return ok(snapshot())
        } catch (error) {
            return errorResult(error, version)
        }
    }
    async function query<T>(run: () => Promise<T>, ticket: string) {
        const version = generation
        const stamp = communityGeneration
        try {
            requireTicket(ticket)
            if (!state.connected || !state.community || !community.signedIn) return fail(communityLogin)
            const result = await run()
            check(version)
            if (stamp !== communityGeneration) return fail(changed)
            touch()
            return ok(result)
        } catch (error) {
            return errorResult(error, version)
        }
    }

    ctx.services.expose({
        readCampus, control,
        waitingForLogin: async () => ok(transport.waitingForLogin),
        forum: (input: ForumQuery, ticket: string) => query(() => community.forum(input), ticket),
        review: (input: string, ticket: string) => query(() => community.review(input), ticket)
    })

    for (const key of ['library.crowding', 'campusCard.balance', 'timetable.get', 'timetable.cached',
        'timetable.setStartDate', 'research.posts', 'research.searchCandidates', 'research.floors', 'research.image'] as const) {
        const handler = async (input: unknown, next: () => Promise<Result<unknown>>) => {
            const routed = key.startsWith('research.')
            if (state.mode === 'off' || (routed && !state.community)) return next()
            const version = generation
            const stamp = communityGeneration
            try {
                if (state.mode === 'auto' && !routed && !(vpnTable && key.startsWith('timetable.'))) {
                    const result = await next()
                    check(version)
                    if (result.ok || !state.connected || !/网络|连接|超时|请求失败/.test(result.error)) return result
                }
                if (!state.connected) return fail(missing)
                if (routed && !community.signedIn) return fail(communityLogin)
                const result = routed ? await community.research(key, input) : await native.run(key, input)
                check(version)
                if (routed && stamp !== communityGeneration) return fail(changed)
                if (key === 'timetable.get' && result) vpnTable = true
                touch()
                return ok(result)
            } catch (error) {
                return errorResult(error, version)
            }
        }
        ctx.services.override(key, handler as Override<typeof key>)
    }
    const offAccount = ctx.events.on('host:account.changed', () => {
        tickets.clear()
        void reset()
    })
    function stop() {
        stopped = true
        offTicket()
        offAccount()
        tickets.clear()
        return reset()
    }
    ctx.plugin.signal.addEventListener('abort', stop, {once: true})
    return stop
}
