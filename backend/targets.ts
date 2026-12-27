import {createCipheriv} from 'node:crypto'
import {asciiControl} from '@host/shared/control-characters.ts'

export const identityOrigins = ['https://id.fudan.edu.cn', 'https://uis.fudan.edu.cn']
export const portal = 'https://webvpn.fudan.edu.cn'
const services = new Set(['fdjwgl', 'yjsxk', 'yzsfwapp', 'zlapp', 'my', 'ecard', 'mlibrary'].map(host => `https://${host}.fudan.edu.cn`))
const classroom = 'http://10.64.130.6'

export function prefix(url: URL) {
    const key = Buffer.from('wrdvpnisthebest!')
    const cipher = createCipheriv('aes-128-cfb', key, key)
    const host = Buffer.concat([key, cipher.update(url.hostname), cipher.final()]).toString('hex')
    return `${portal}/${url.protocol.slice(0, -1)}/${host}/`
}

const identities = identityOrigins.map(origin => prefix(new URL(origin)))

function validAddress(value: string) {
    return typeof value === 'string' && value.length <= 8192 && !asciiControl.test(value) &&
        !/[\\\s#]/.test(value) && URL.canParse(value)
}

export function communityTarget(value: string, method: string) {
    if (!validAddress(value)) return null
    const url = new URL(value)
    if (url.protocol !== 'https:' || url.port || url.username || url.password || url.href !== value ||
        /%2f|%5c|%25|%2e|\/\//i.test(url.pathname)) return null
    if (!communityAllowed(url, method)) return null
    return prefix(url) + url.pathname.slice(1) + url.search
}

function communityAllowed({hostname, pathname, search}: URL, method: string) {
    if (method === 'POST') return hostname === 'auth.fduhole.com' && !search && /^\/api\/(?:login|refresh)$/.test(pathname)
    if (method !== 'GET') return false
    switch (hostname) {
        case 'forum.fduhole.com':
            return /^\/api\/(?:floors\/search|holes|holes\/[1-9][0-9]{0,18}(?:\/floors)?)$/.test(pathname)
        case 'danke.fduhole.com':
            return /^\/api\/(?:v3\/course_groups\/search|v3\/course_groups\/[1-9][0-9]{0,18}|courses\/[A-Za-z0-9_-]{1,64}\/reviews)$/.test(pathname)
        case 'image.fduhole.com':
            return pathname.length > 1
        default:
            return false
    }
}

export function vpnTarget(input: string) {
    if (!validAddress(input)) return null
    const url = new URL(input)
    const address = input.split('?', 1)[0]
    if (address !== url.origin && !address.startsWith(url.origin + '/')) return null
    const rawPath = address.slice(url.origin.length)
    if (url.username || url.password || url.port || url.pathname.startsWith('//') ||
        /%2f|%5c|%25|%2e|\/\.{1,2}(?:\/|$)/i.test(rawPath)) return null
    if (url.origin === classroom) {
        if (!['/', '/daystatus.asp'].includes(url.pathname) ||
            [...url.searchParams.keys()].some(k => !['b', 'day', 'c', 'p'].includes(k))) return null
    } else if (!services.has(url.origin)) return null
    const base = prefix(url)
    return {base, href: base + url.pathname.slice(1) + url.search, classroom: url.origin === classroom}
}

export function isIdentity(value: string) {
    return identityOrigins.some(origin => value.startsWith(origin + '/')) || identities.some(base => value.startsWith(base))
}

export function portalPage(value: string) {
    if (!value.startsWith(portal + '/')) return false
    const path = new URL(value).pathname.toLowerCase()
    if (path.startsWith('/portal/')) return true
    const page = path.endsWith('/') ? path.slice(0, -1) : path
    return ['', '/', '/index', '/index.html', '/portal', '/vpn/index', '/vpn/index.html', '/welcome'].includes(page)
}

export function isVpnLogin(value: string) {
    return value.startsWith(portal + '/') && /^\/(?:login|auth|cas|logout)(?:[./]|$)/i.test(new URL(value).pathname)
}
