import type {BackendContext} from '@host/plugin-sdk'
import {studentTable} from './identity'
import type {CampusCardBalance} from '@host/shared/campus-card'
import type {LibraryCrowding} from '@host/shared/library'
import {type Timetable, validDate} from '@host/shared/timetable'
import {parseLibraryCrowding} from '@host/main/library'
import {parseCampusCardBalance} from '@host/main/campus-card-parser'
import {parsePostgraduateCourses, parseSemesters, parseUndergraduateCourses} from '@host/main/timetable-parser'

type Read = (url: string, options?: {body?: string; headers?: Record<string, string>}) =>
    Promise<{status: number; headers: Record<string, string>; body: string}>

const library = 'https://mlibrary.fudan.edu.cn/api/common/h5/getspaceseat'
const card = 'https://ecard.fudan.edu.cn/epay'
const undergraduate = 'https://fdjwgl.fudan.edu.cn/student/for-std/course-table'
const postgraduate = 'https://yjsxk.fudan.edu.cn/yjsxkapp/sys/xsxkappfudan/xsxkCourse/loadKbxx.do'

function recent(data: {updatedAt: string}, ttl: number) {
    const age = Date.now() - Date.parse(data.updatedAt)
    return age >= 0 && age < ttl
}

export class Native {
    private generation = 0
    private crowd?: LibraryCrowding
    private balance?: {account: string; data: CampusCardBalance}
    private table?: {account: string; data: Timetable}
    private pending?: {key: string; result: Promise<Timetable>}

    constructor(private readonly fetch: Read, private readonly ctx: BackendContext) {}

    clear() {
        this.generation++
        this.crowd = this.balance = this.table = this.pending = undefined
    }

    private check(generation: number) {
        if (generation !== this.generation) throw new Error('连接已变更，请重新查询。')
    }

    private async account() {
        const state = await this.ctx.host.accounts.getState()
        if (!state.ok || state.data.status !== 'signed-in' || !state.data.username) throw new Error('请先登录复旦账号。')
        return {username: state.data.username, key: JSON.stringify([state.data.username, state.data.lastLogin])}
    }

    private async kind(): Promise<Timetable['kind'] | null> {
        const prefs = await this.ctx.host.messagePreferences.get()
        if (!prefs.ok) throw new Error('无法读取学历设置，请稍后重试。')
        if (prefs.data.identity !== 'student') return null
        switch (prefs.data.educationLevel) {
            case 'undergraduate': return 'undergraduate'
            case 'master':
            case 'doctoral': return 'postgraduate'
            default: throw new Error('请先设置学历阶段。')
        }
    }

    private async read(generation: number, name: string, url: string, options?: Parameters<Read>[1]) {
        this.check(generation)
        const response = await this.fetch(url, options)
        this.check(generation)
        if (response.status < 200 || response.status >= 300) throw new Error(`${name}查询失败，请检查校园网连接和登录状态。`)
        return response.body
    }

    async run(key: string, input: unknown) {
        const generation = this.generation
        if (key === 'library.crowding' || key === 'campusCard.balance') {
            if (input !== undefined && typeof input !== 'boolean') throw new Error('刷新参数无效。')
            if (key === 'library.crowding') {
                if (!input && this.crowd && recent(this.crowd, 60_000)) return this.crowd
                const body = await this.read(generation, '图书馆', library, {body: '', headers: {Accept: 'application/json'}})
                this.check(generation)
                try {
                    const items = parseLibraryCrowding(JSON.parse(body))
                    return this.crowd = {items, updatedAt: new Date().toISOString()}
                } catch {
                    throw new Error('暂时无法读取图书馆人数，请稍后重试。')
                }
            }
            const {key: account} = await this.account()
            this.check(generation)
            if (this.balance?.account !== account) this.balance = undefined
            if (!input && this.balance && recent(this.balance.data, 300_000)) return this.balance.data
            const entry = await this.read(generation, '校园卡', card)
            let balance: string
            try {
                balance = parseCampusCardBalance(entry)
            } catch {
                const page = await this.read(generation, '校园卡', card + '/myepay/index')
                balance = parseCampusCardBalance(page)
            }
            if (account !== (await this.account()).key) throw new Error('账号已切换，请重新查询校园卡余额。')
            this.check(generation)
            const data = {balance, updatedAt: new Date().toISOString()}
            this.balance = {account, data}
            return data
        }

        if (!['timetable.get', 'timetable.cached', 'timetable.setStartDate'].includes(key)) throw new Error('不支持该查询。')
        const [{key: account, username}, kind] = await Promise.all([this.account(), this.kind()])
        this.check(generation)
        if (this.table?.account !== account || this.table.data.kind !== kind) this.table = undefined
        const cached = this.table?.data
        if (key === 'timetable.cached') return cached ?? null
        if (!kind) throw new Error('暂不支持教职员工课表。')
        if (key === 'timetable.setStartDate') {
            if (this.pending) throw new Error('请等待课表获取完成。')
            if (!validDate(input) || new Date(input).getUTCDay() !== 0) throw new Error('请选择第一周的星期日。')
            if (!cached) throw new Error('请先获取课表。')
            const data = {...cached, startDate: input}
            this.table = {account, data}
            return data
        }
        const options = input ?? {}
        if (typeof options !== 'object' || Array.isArray(options)) throw new Error('课表请求无效。')
        const {refresh, semesterId} = options as Record<string, unknown>
        if (refresh !== undefined && typeof refresh !== 'boolean') throw new Error('刷新参数无效。')
        if (semesterId !== undefined && (typeof semesterId !== 'string' || !/^\d{1,12}$/.test(semesterId))) {
            throw new Error('学期编号无效。')
        }
        const requestKey = JSON.stringify([account, kind, semesterId])
        if (this.pending) {
            if (this.pending.key === requestKey) return this.pending.result
            throw new Error('正在获取其他课表，请稍候。')
        }
        if (!refresh && cached && (!semesterId || semesterId === cached.semesterId)) return cached
        const result = this.loadTable(generation, kind, username, cached, semesterId).then(async data => {
            const [current, level] = await Promise.all([this.account(), this.kind()])
            this.check(generation)
            if (current.key !== account || level !== kind) throw new Error('账号或学历设置已变更，请重新获取课表。')
            this.table = {account, data}
            return data
        }).finally(() => {
            if (this.pending?.result === result) this.pending = undefined
        })
        this.pending = {key: requestKey, result}
        return result
    }

    private async loadTable(generation: number, kind: Timetable['kind'], username: string, cached?: Timetable, id?: string): Promise<Timetable> {
        const read = (url: string) => this.read(generation, '课表', url)
        if (kind === 'postgraduate') {
            const courses = parsePostgraduateCourses(await read(postgraduate + '?_=' + Date.now()))
            return {kind, semesters: [], semesterId: '', startDate: cached?.startDate ?? null, courses, updatedAt: new Date().toISOString()}
        }
        const {semesters, defaultId} = parseSemesters(await read(undergraduate))
        const requested = id ?? cached?.semesterId ?? defaultId
        const term = semesters.find(item => item.id === requested) ?? semesters.find(item => item.id === defaultId)
        if (!term || !/^\d{1,12}$/.test(term.id)) throw new Error('无法确定学期，请刷新课表。')
        const text = await read(`${undergraduate}/semester/${term.id}/print-data`)
        studentTable(text, username)
        const courses = parseUndergraduateCourses(text)
        const startDate = cached?.semesterId === term.id ? cached.startDate ?? term.startDate : term.startDate
        return {kind, semesters, semesterId: term.id, startDate, courses, updatedAt: new Date().toISOString()}
    }
}
