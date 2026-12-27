import type {Result} from '@host/plugin-sdk'

export type VpnMode = 'off' | 'auto' | 'force'
export interface VpnState {
    mode: VpnMode
    connected: boolean
    pending: boolean
    community: boolean
    checkedAt: number | null
    error: string
    communitySignedIn: boolean
    communityPending: boolean
    communityError: string
}
export type VpnCommand =
    | {action: 'status' | 'login' | 'check' | 'logout' | 'communityLogout'}
    | {action: 'mode'; mode: VpnMode; community?: boolean}
    | {action: 'community'; enabled: boolean}
    | {action: 'communityLogin'; email: string; password: string}

export type Review = {name: string; code: string; reviews: {term: string; teacher: string; rank: string; content: string}[]}
export type Post = {id: number; content: string; reply?: number}
export type ForumQuery = {query?: string; holeId?: number; offset?: number}
export type CampusQuery = {url: string; method?: 'POST' | 'GET'; body?: string}
export type CampusReply = {status: number; ok: boolean; headers: Record<string,string>; body: string}
export interface NetworkApi {
    control(command: VpnCommand, ticket?: string): Promise<Result<VpnState>>
    review(query: string, ticket: string): Promise<Result<Review[]>>
    forum(input: ForumQuery, ticket: string): Promise<Result<Post[]>>
    readCampus(query: CampusQuery): Promise<Result<CampusReply>>
    waitingForLogin(): Promise<Result<boolean>>
}
