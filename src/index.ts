import {connect, type CampusVpnCommand, type CampusVpnMode, type CampusVpnState} from '@host/plugin-sdk'
import './vpn.css'

const element = (id: string) => document.getElementById(id)!
const button = (id: string) => element(id) as HTMLButtonElement
const modes = [...document.querySelectorAll<HTMLInputElement>('input[name=mode]')]
const community = element('community') as HTMLInputElement
const disconnected = (): CampusVpnState => ({mode: 'off', checkedAt: null, connected: false, pending: false, error: ''})
const communityDisclosure = '旦挞是第三方社区。勾选后，无论使用哪种访问方式，复旦 WebVPN 网关都可在连接期间处理旦挞登录邮箱和密码、认证令牌、帖子、图片及课评。'

function unsupported() {
    for (const control of document.querySelectorAll<HTMLInputElement | HTMLButtonElement>('input,button')) control.disabled = true
    element('state').textContent = '当前主程序不支持校园网 VPN'
    element('detail').textContent = '请使用支持校园网连接管理权限（campusAccess.vpn）的 FduNav API 2 桌面版。'
}

async function start() {
    element('community-state').textContent = communityDisclosure
    const timeout = window.setTimeout(unsupported, 6000)
    const ctx = await connect()
    window.clearTimeout(timeout)
    let state = disconnected()
    let preferred: CampusVpnMode = 'force'
    let includeCommunity = true
    let busy = ''
    let fault = ''
    let sequence = 0
    let unavailable = false
    function render() {
        const active = state.mode !== 'off'
        const pending = state.pending || busy === 'login' || busy === 'check'
        const locked = !!busy || state.pending
        document.body.dataset.state = state.connected ? 'online' : active ? 'waiting' : 'off'
        element('state').textContent = pending ? busy === 'check' ? '正在检测连接' : '等待学校认证'
            : state.connected ? 'WebVPN 已连接' : active ? '尚未连接' : 'WebVPN 已关闭'
        const last = state.checkedAt && new Date(state.checkedAt).toLocaleTimeString('zh-CN', {hour12: false})
        element('detail').textContent = pending ? '复旦大学 WebVPN' : last ? '上次检测 ' + last :
            state.mode === 'force' ? '登录前，已接入的查询将暂停。' : state.mode === 'auto' ?
                '登录后可访问内网资源。' : '已接入的查询使用原有网络。'
        button('connect').textContent = state.connected ? '重新登录' : active ? '登录 WebVPN' : '连接校园网'
        button('connect').disabled = locked
        button('connect').classList.toggle('primary', !state.connected)
        button('check').classList.toggle('primary', state.connected)
        button('check').disabled = locked || !state.connected
        button('refresh').disabled = !!busy
        button('logout').disabled = !active && !pending || busy === 'logout'
        button('logout').textContent = pending ? '取消连接' : '断开'
        community.checked = active ? !!state.community : includeCommunity
        community.disabled = locked
        element('community-state').textContent = community.checked
            ? communityDisclosure
            : '旦挞登录、树洞与课评使用原有网络，校外可能无法访问。'
        for (const radio of modes) {
            radio.checked = radio.value === (active ? state.mode : preferred)
            radio.disabled = locked
        }
        element('error').hidden = !fault && !state.error
        element('error').textContent = fault || state.error
    }
    async function run(command: CampusVpnCommand) {
        if (unavailable) return false
        const current = ++sequence
        busy = command.action
        fault = ''
        render()
        try {
            const result = await ctx.sessions.campusVpn(command)
            if (current !== sequence) return false
            if (!result.ok) {
                if (command.action === 'status' && /未知访问请求|不支持的插件请求|未知插件请求/.test(result.error)) {
                    unavailable = true
                    return false
                }
                throw new Error(result.error)
            }
            state = result.data
            if (state.mode !== 'off') {
                preferred = state.mode
                includeCommunity = !!state.community
            }
            return true
        } catch (error) {
            if (current === sequence) fault = error instanceof Error ? error.message : '校园网连接管理暂时不可用。'
            return false
        } finally {
            if (current === sequence) {
                busy = ''
                if (unavailable) unsupported()
                else render()
            }
        }
    }
    if (ctx.plugin.manifest.apiVersion !== 2 || !ctx.plugin.manifest.campusAccess?.includes('vpn')) {
        unsupported()
        return
    }
    for (const radio of modes) radio.onchange = () => {
        preferred = radio.value as CampusVpnMode
        if (state.mode !== 'off') void run({action: 'mode', mode: preferred})
    }
    community.onchange = () => {
        includeCommunity = community.checked
        if (state.mode === 'off') render()
        else void run({action: 'community', enabled: includeCommunity})
    }
    button('connect').onclick = async () => {
        if (state.mode === 'off' && !await run({action: 'mode', mode: preferred, community: includeCommunity})) return
        await run({action: 'login'})
    }
    button('check').onclick = () => void run({action: 'check'})
    button('logout').onclick = () => void run({action: 'logout'})
    button('refresh').onclick = () => void run({action: 'status'})
    ctx.events.on('host:account.changed', () => {
        state = disconnected()
        preferred = 'force'
        includeCommunity = true
        void run({action: 'status'})
    })
    const update = () => {
        if (!busy && !document.hidden) void run({action: 'status'})
    }
    document.addEventListener('visibilitychange', update)
    window.addEventListener('focus', update)
    await run({action: 'status'})
    window.setInterval(() => {
        if (!fault && (state.pending || state.connected)) update()
    }, 5000)
}

void start().catch(() => {
    element('state').textContent = '无法连接 FduNav'
    element('detail').textContent = '请重新打开插件页面。'
})
