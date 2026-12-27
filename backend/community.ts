import {readCampusTokens, validateCampusLogin} from '@host/shared/research.ts'
import type {ForumQuery, Post, Review} from './contracts'

type Response = {status: number; body: string; headers: Record<string, string>}
type Options = {body?: string; headers?: Record<string, string>; image?: boolean}
type Request = (url: string, options?: Options) => Promise<Response>
type Tokens = {access: string; refresh: string}
const auth = 'https://auth.fduhole.com/api'
const forum = 'https://forum.fduhole.com/api'
const courses = 'https://danke.fduhole.com/api/v3/course_groups'
const invalid = '旦挞返回格式异常。'
const expired = '旦挞会话已失效，请重新登录。'

function record(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function integer(value: unknown, min = 1): value is number {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= min
}

function text(value: unknown, limit: number) {
    if (typeof value !== 'string') return ''
    const trimmed = value.trim()
    if (trimmed.length <= limit) return trimmed
    return trimmed.slice(0, limit).replace(/[\uD800-\uDBFF]$/, '') + '…'
}

function json(response: Response): unknown {
    if (response.status === 429) throw new Error('旦挞请求过于频繁，请稍后再试。')
    if (response.status < 200 || response.status >= 300) throw new Error('旦挞请求失败。')
    try {
        return JSON.parse(response.body)
    } catch {
        throw new Error(invalid)
    }
}

function loginTokens(response: Response): Tokens {
    const tokens = readCampusTokens(json(response))
    if (!tokens || Math.max(tokens.access.length, tokens.refresh.length) + 'Bearer '.length > 8192) throw new Error(invalid)
    return {access: tokens.access, refresh: tokens.refresh}
}

function forumList(key: string, input: unknown) {
    if (key === 'research.posts') {
        if (input != null && (typeof input !== 'string' || input.length > 64 || !Number.isFinite(Date.parse(input)))) {
            throw new Error('帖子分页时间无效。')
        }
        const params = new URLSearchParams({order: 'time_created', size: '10'})
        if (input) params.set('offset', input)
        return forum + '/holes?' + params
    }
    if (!record(input) || !integer(input.offset, 0)) throw new Error('分页参数无效。')
    if (key === 'research.floors' && integer(input.id)) {
        return forum + '/holes/' + input.id + '/floors?offset=' + input.offset + '&size=30&sort=asc&order_by=id'
    }
    if (key === 'research.searchCandidates') {
        const {query, accurate, offset, endTime} = input
        if (typeof query !== 'string' || !query.trim() || query.length > 128 || typeof accurate !== 'boolean' ||
            offset > 10000 || (endTime != null && !integer(endTime))) throw new Error('树洞搜索参数无效。')
        const params = new URLSearchParams({search: query, accurate: String(accurate), offset: String(offset), size: '20'})
        if (endTime != null) params.set('end_time', String(endTime))
        return forum + '/floors/search?' + params
    }
    throw new Error('树洞请求无效。')
}

function excerpt(group: unknown, summary: Record<string, unknown>): Review {
    if (!record(group) || group.id !== summary.id || !Array.isArray(group.course_list)) throw new Error(invalid)
    const name = text(summary.name, 200)
    const code = text(summary.code, 64)
    const reviews: Review['reviews'] = []
    const seen = new Set<number>()
    for (const course of group.course_list) {
        if (!record(course) || !integer(course.id) || !Array.isArray(course.review_list)) continue
        const {year, semester} = course
        const season = integer(semester) ? ['', '秋季', '寒假', '春季', '暑假'][semester] : ''
        const term = integer(year, 1900) && year <= 2200 ? year + ' 学年' + (season || '') : ''
        const teacher = text(course.teachers, 300)
        for (const item of course.review_list) {
            if (!record(item) || !integer(item.id) || seen.has(item.id) || item.deleted || item.time_deleted) continue
            const content = text(item.content, 1000)
            if (!content) continue
            const score = record(item.rank) ? item.rank.overall : null
            const rank = integer(score) && score <= 5 ? '总体 ' + score + '/5' : ''
            reviews.push({term, teacher, rank, content})
            seen.add(item.id)
            if (reviews.length === 2) return {name, code, reviews}
        }
    }
    return {name, code, reviews}
}

export class Community {
    private generation = 0
    private tokens?: Tokens
    private refreshing?: Promise<void>

    constructor(private readonly request: Request) {}

    get signedIn() {
        return !!this.tokens
    }

    clear() {
        ++this.generation
        this.tokens = undefined
        this.refreshing = undefined
    }

    private current(generation: number) {
        if (generation !== this.generation) throw new Error('旦挞会话已切换。')
    }

    private async send(generation: number, url: string, options: Options) {
        this.current(generation)
        let response: Response
        try {
            response = await this.request(url, options)
        } catch {
            throw new Error('旦挞请求失败，请检查校园网连接。')
        }
        this.current(generation)
        return response
    }

    async login(email: string, password: string) {
        const credentials = validateCampusLogin({email, password})
        if (!credentials.ok) throw new Error(credentials.error)
        this.clear()
        const generation = this.generation
        const response = await this.send(generation, auth + '/login', {
            body: JSON.stringify(credentials.data), headers: {'Content-Type': 'application/json'}
        })
        this.current(generation)
        if ([400, 401, 403].includes(response.status)) throw new Error('请检查旦挞邮箱、密码及账号状态。')
        this.tokens = loginTokens(response)
    }

    private async refresh(generation: number, tokens: Tokens) {
        const response = await this.send(generation, auth + '/refresh', {
            body: '', headers: {Authorization: 'Bearer ' + tokens.refresh}
        })
        this.current(generation)
        if (response.status === 401 || response.status === 403) {
            this.clear()
            throw new Error(expired)
        }
        this.tokens = loginTokens(response)
    }

    private async read(generation: number, url: string, image = false) {
        this.current(generation)
        if (!this.tokens) throw new Error('请先在校园网 VPN 中登录旦挞。')
        const get = (tokens: Tokens) => this.send(generation, url, {
            headers: {Authorization: 'Bearer ' + tokens.access}, image
        })
        const first = this.tokens
        let response = await get(first)
        this.current(generation)
        if (response.status === 401) {
            if (first === this.tokens) {
                this.refreshing ??= this.refresh(generation, first).finally(() => {
                    if (this.generation === generation) this.refreshing = undefined
                })
                await this.refreshing
                this.current(generation)
            }
            const retry = this.tokens
            response = await get(retry)
            this.current(generation)
            if (response.status === 401) {
                if (retry === this.tokens) this.clear()
                throw new Error(expired)
            }
        }
        return response
    }

    async research(key: string, input: unknown) {
        const generation = this.generation
        if (key === 'research.image') {
            if (typeof input !== 'string' || input.length > 8192 || !URL.canParse(input)) throw new Error('树洞图片地址无效。')
            const url = new URL(input)
            if (url.origin !== 'https://image.fduhole.com' || url.username || url.password || url.hash ||
                url.search.length > 4096 || url.href !== input || url.pathname.length < 2) throw new Error('树洞图片地址无效。')
            const response = await this.read(generation, input, true)
            this.current(generation)
            if (response.status !== 200 || response.body.length > 4 * Math.ceil(8 * 1024 * 1024 / 3) + 32 ||
                !/^data:image\/(?:png|jpeg|gif|webp|avif);base64,[A-Za-z0-9+/]+={0,2}$/.test(response.body)) {
                throw new Error('树洞图片格式无效。')
            }
            return response.body
        }
        const response = await this.read(generation, forumList(key, input))
        this.current(generation)
        const rows = json(response)
        if (!Array.isArray(rows) || !rows.every(record)) throw new Error(invalid)
        return rows
    }

    async forum(input: ForumQuery): Promise<Post[]> {
        if (!record(input) || (input.query !== undefined && typeof input.query !== 'string')) throw new Error('树洞请求无效。')
        const {holeId, offset = 0} = input
        const query = input.query?.trim()
        const generation = this.generation
        const rows = holeId !== undefined ? await this.research('research.floors', {id: holeId, offset}) :
            query ? await this.research('research.searchCandidates', {query, offset, accurate: false}) :
                await this.research('research.posts', null)
        this.current(generation)
        if (!Array.isArray(rows)) throw new Error(invalid)
        const posts = new Map<number, Post>()
        for (const row of rows) {
            const id = query && !holeId ? row.hole_id : row.id
            const hole = query && !holeId ? row.hole : row
            const floor = holeId || query ? row : record(row.floors) ? row.floors.first_floor : null
            if (!integer(id) || posts.has(id) || !record(floor) || floor.deleted || floor.fold_v2 || floor.hidden ||
                floor.time_deleted || (record(hole) && (hole.deleted || hole.time_deleted || hole.hidden)) ||
                (holeId && floor.hole_id !== holeId) || (!holeId && query && floor.ranking !== 0) ||
                (!holeId && floor.hole_id !== undefined && floor.hole_id !== id)) continue
            const content = text(floor.content, 1500)
            if (!content) continue
            const post: Post = {id, content}
            if (!holeId && record(hole) && integer(hole.reply, 0)) post.reply = hole.reply
            posts.set(id, post)
        }
        return [...posts.values()]
    }

    async review(query: string): Promise<Review[]> {
        if (typeof query !== 'string' || !query.trim() || query.length > 200) throw new Error('请输入课程名称或代码。')
        const generation = this.generation
        const params = new URLSearchParams({query: query.trim(), page: '1', page_size: '3'})
        const result = json(await this.read(generation, courses + '/search?' + params))
        this.current(generation)
        if (!record(result) || !Array.isArray(result.items) || result.items.length > 3) throw new Error(invalid)
        const reviews: Review[] = []
        for (const group of result.items) {
            if (!record(group) || !integer(group.id) || !text(group.name, 200)) throw new Error(invalid)
            const detail = json(await this.read(generation, courses + '/' + group.id))
            this.current(generation)
            reviews.push(excerpt(detail, group))
        }
        return reviews
    }
}
