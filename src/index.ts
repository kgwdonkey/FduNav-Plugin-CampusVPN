import {connect, type PageContext} from '@host/plugin-sdk'
import type {VpnState, VpnCommand, NetworkApi, Post, Review} from '../backend/contracts'
import './vpn.css'

const element = (id: string) => document.getElementById(id)!
const input = (id: string) => element(id) as HTMLInputElement
const button = (id: string) => element(id) as HTMLButtonElement
const modes = [...document.querySelectorAll<HTMLInputElement>('input[name=mode]')]
const community = input('community')
const disconnected = (): VpnState => ({
    mode: 'off', checkedAt: null, connected: false, pending: false, error: '',
    community: true, communitySignedIn: false, communityPending: false, communityError: ''
})
const disclosure = '请在此单独登录第三方旦挞社区。复旦 WebVPN 网关会中转旦挞邮箱、密码、登录令牌、帖子、图片和课评。插件只在内存中保留社区令牌。取消勾选可让主程序沿用原有连接。'

function message(id: string, text: string) {
    const node = element(id)
    node.textContent = text
    node.hidden = !text
}

function append(parent: HTMLElement, tag: string, value: string) {
    const node = document.createElement(tag)
    node.textContent = value
    parent.append(node)
    return node
}

async function authorize(ctx: PageContext) {
    const ticket = crypto.randomUUID()
    const result = await ctx.events.emit('vpn.authorize', ticket)
    if (!result.ok) throw new Error('页面授权失败，请重新打开插件。')
    return ticket
}

function createReader(ctx: PageContext, available: () => boolean) {
    const list = element('results')
    const status = element('result-status')
    const query = input('query')
    let version = 0
    let reviews = false
    let posts: Post[] = []
    let working: AbortController | undefined
    function controls() {
        query.disabled = !!working || !available()
        button('lookup').disabled = query.disabled
        button('lookup').textContent = reviews ? '查询课评' : query.value.trim() ? '搜索树洞' : '查看树洞'
        element('query-label').textContent = reviews ? '课程名称或代码' : '关键词（可选）'
        query.required = reviews
        button('tab-forum').setAttribute('aria-pressed', String(!reviews))
        button('tab-review').setAttribute('aria-pressed', String(reviews))
    }
    function reset() {
        version++
        working?.abort()
        working = undefined
        posts = []
        query.value = ''
        status.textContent = ''
        button('back').hidden = true
        list.replaceChildren()
        controls()
    }
    function changeTab(showReviews: boolean) {
        reviews = showReviews
        reset()
    }
    function showPosts(items: Post[], holeId?: number) {
        button('back').hidden = !holeId
        list.replaceChildren()
        if (holeId) status.textContent = items.length ? '树洞 #' + holeId + ' · 楼层正文' : '暂无楼层。'
        else {
            posts = items
            status.textContent = items.length ? '本页 ' + items.length + ' 条树洞' : '没有找到帖子。'
        }
        for (const item of items) {
            const article = append(list, 'article', '')
            append(article, 'h3', (holeId ? '楼层 #' : '树洞 #') + item.id)
            append(article, 'p', item.content)
            if (!holeId) {
                const detail = document.createElement('button')
                detail.type = 'button'
                detail.textContent = item.reply === undefined ? '查看楼层' : '查看楼层 · ' + item.reply + ' 条回复'
                detail.onclick = () => void lookup(item.id)
                article.append(detail)
            }
        }
    }
    function showCourses(items: Review[]) {
        status.textContent = items.length ? '匹配 ' + items.length + ' 门课程 · 仅显示部分课评原文' : '没有找到课程。'
        for (const course of items) {
            const article = append(list, 'article', '')
            append(article, 'h3', [course.name, course.code].filter(Boolean).join(' · '))
            if (!course.reviews.length) append(article, 'small', '暂无可显示的课评。')
            for (const review of course.reviews) {
                append(article, 'small', [review.term, review.teacher, review.rank].filter(Boolean).join(' · '))
                append(article, 'p', review.content)
            }
        }
    }
    async function lookup(holeId?: number) {
        if (!available() || working) return
        const text = query.value.trim()
        if (reviews && !text) {
            status.textContent = '请输入课程名称或代码。'
            query.focus()
            return
        }
        const current = ++version
        const request = working = new AbortController()
        status.textContent = '正在读取…'
        list.replaceChildren()
        button('back').hidden = true
        controls()
        try {
            const ticket = await authorize(ctx)
            if (current !== version || !available()) return
            const api = ctx.services.self<NetworkApi>(request.signal)
            if (reviews) {
                const result = await api.review(text, ticket)
                if (current !== version || !available()) return
                if (!result.ok) throw new Error()
                showCourses(result.data)
            } else {
                const result = await api.forum(holeId ? {holeId} : text ? {query: text} : {}, ticket)
                if (current !== version || !available()) return
                if (!result.ok) throw new Error()
                showPosts(result.data, holeId)
            }
        } catch {
            if (current !== version) return
            status.textContent = '未能读取，请检查连接和旦挞登录状态。'
            button('back').hidden = !holeId
        } finally {
            if (current === version) {
                working = undefined
                controls()
            }
        }
    }
    element('lookup-form').onsubmit = event => {
        event.preventDefault()
        void lookup()
    }
    query.oninput = controls
    button('tab-forum').onclick = () => changeTab(false)
    button('tab-review').onclick = () => changeTab(true)
    button('back').onclick = () => showPosts(posts)
    return {reset, controls}
}

function clearCredentials() {
    input('password').value = ''
    input('email').value = ''
}

async function start() {
    const ctx = await connect()
    let state = disconnected()
    let preferred: VpnState['mode'] = 'force'
    let includeCommunity = true
    let busy = ''
    let fault = ''
    let communityFault = ''
    let sequence = 0
    let available = false
    const reader = createReader(ctx, () => available && state.connected && !!state.community && state.communitySignedIn)
    function renderCommunity(locked: boolean) {
        const enabled = available && state.connected && community.checked
        const signing = state.communityPending || busy === 'communityLogin'
        const signed = enabled && state.communitySignedIn
        const writable = enabled && !signing && !signed && !locked
        element('community-state').textContent = community.checked ? disclosure
            : '已关闭社区分流。主程序使用原有连接，本页社区查询暂停。'
        element('community-status').textContent = !community.checked ? '已关闭' : !enabled ? '连接校园网后可登录'
            : signing ? '正在登录' : signed ? '已登录' : '尚未登录'
        element('community-status').dataset.active = String(signed)
        element('community-form').hidden = !enabled || signing || signed
        element('community-session').hidden = !enabled || (!signing && !signed)
        button('community-login').disabled = !writable
        input('email').disabled = !writable
        input('password').disabled = !writable
        button('community-logout').disabled = (!!busy && busy !== 'communityLogin' && busy !== 'status') || state.pending
        button('community-logout').textContent = signing ? '取消登录' : '退出旦挞'
        element('session-detail').textContent = signing ? '正在验证旦挞账号。' : '仅在本次连接中有效。查询仅在点击后发起，无需模型。'
        element('reader').hidden = !signed
        if (!signed) reader.reset()
        else reader.controls()
        if (!enabled || signed || signing) clearCredentials()
        message('community-error', enabled ? communityFault || state.communityError : '')
    }
    function render() {
        const active = state.mode !== 'off'
        const pending = state.pending || busy === 'login' || busy === 'check'
        const locked = (!!busy && busy !== 'status') || state.pending || state.communityPending
        document.body.dataset.state = state.connected ? 'online' : active ? 'waiting' : 'off'
        element('state').textContent = !available ? '正在连接插件后台' : pending ? busy === 'check' ? '正在检测连接' : '等待学校认证'
            : state.connected ? 'WebVPN 已连接' : active ? '尚未连接' : 'WebVPN 已关闭'
        const last = state.checkedAt && new Date(state.checkedAt).toLocaleTimeString('zh-CN', {hour12: false})
        element('detail').textContent = !available ? '请稍后刷新状态。' : pending ? '请在学校窗口使用与主程序相同的复旦账号。' : last ? '上次检测 ' + last :
            state.mode === 'force' ? '登录前，已接入的查询将暂停。' : state.mode === 'auto' ?
                '登录后可访问内网资源。' : '已接入的查询使用原有网络。'
        button('connect').textContent = state.connected ? '重新登录' : active ? '登录 WebVPN' : '连接校园网'
        button('connect').disabled = !available || locked
        button('connect').classList.toggle('primary', !state.connected)
        button('check').classList.toggle('primary', state.connected)
        button('check').disabled = locked || !state.connected
        button('refresh').disabled = !!busy
        button('logout').disabled = !available || (!active && !pending) || busy === 'logout'
        button('logout').textContent = pending ? '取消连接' : '断开'
        community.checked = active ? !!state.community : includeCommunity
        community.disabled = !available || locked
        for (const radio of modes) {
            radio.checked = radio.value === (active ? state.mode : preferred)
            radio.disabled = !available || locked
        }
        message('error', fault || state.error)
        renderCommunity(locked)
    }
    async function run(command: VpnCommand) {
        const current = ++sequence
        const action = command.action
        busy = action
        fault = ''
        if (action !== 'status') communityFault = ''
        if (action === 'logout' || action === 'login' || action === 'community' || action === 'communityLogout') {
            reader.reset()
            clearCredentials()
        }
        render()
        try {
            const ticket = action === 'status' ? undefined : await authorize(ctx)
            if (current !== sequence) return false
            const api = ctx.services.self<NetworkApi>()
            const result = ticket ? await api.control(command, ticket) : await api.control(command)
            if (current !== sequence) return false
            if (!result.ok) {
                if (action === 'communityLogin') communityFault = '未能登录旦挞，请核对社区账号或稍后重试。'
                else if (action === 'status') throw new Error()
                else fault = result.error
                return false
            }
            state = result.data
            available = true
            if (state.mode !== 'off') {
                preferred = state.mode
                includeCommunity = !!state.community
            }
            return true
        } catch {
            if (current === sequence) {
                if (action === 'status') {
                    available = false
                    state = disconnected()
                }
                fault = '暂时无法访问插件后台，请刷新状态或重新启用插件。'
            }
            return false
        } finally {
            if (command.action === 'communityLogin') {
                command.password = ''
                command.email = ''
            }
            if (current === sequence) {
                busy = ''
                render()
            }
        }
    }
    for (const radio of modes) radio.onchange = () => {
        preferred = radio.value as VpnState['mode']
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
    element('login-form').onsubmit = event => {
        event.preventDefault()
        if (!state.connected || !state.community || state.communityPending || state.communitySignedIn || (busy && busy !== 'status')) return
        const email = input('email').value.trim()
        const password = input('password').value
        clearCredentials()
        if (!email || !password) return
        void run({action: 'communityLogin', email, password})
    }
    button('community-logout').onclick = () => void run({action: 'communityLogout'})
    button('check').onclick = () => void run({action: 'check'})
    button('logout').onclick = () => void run({action: 'logout'})
    button('refresh').onclick = () => void run({action: 'status'})
    ctx.events.on('host:account.changed', () => {
        state = disconnected()
        preferred = 'force'
        includeCommunity = true
        available = false
        communityFault = ''
        clearCredentials()
        reader.reset()
        void run({action: 'status'})
    })
    const update = () => {
        if (!busy && !document.hidden) void run({action: 'status'})
    }
    window.addEventListener('pagehide', () => {
        sequence++
        clearCredentials()
        reader.reset()
    })
    document.addEventListener('visibilitychange', () => {
        if (document.hidden) {
            clearCredentials()
            reader.reset()
        } else update()
    })
    window.addEventListener('focus', update)
    await run({action: 'status'})
    let lastRefresh = Date.now()
    window.setInterval(() => {
        if (state.pending || state.communityPending || Date.now() - lastRefresh > 4500) {
            lastRefresh = Date.now()
            update()
        }
    }, 900)
}

void start().catch(() => {
    element('state').textContent = '无法连接 FduNav'
    element('detail').textContent = '请重新打开插件页面。'
})
