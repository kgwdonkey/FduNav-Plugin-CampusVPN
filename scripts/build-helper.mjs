import {createHash} from 'node:crypto'
import {execFileSync} from 'node:child_process'
import {existsSync, mkdirSync, mkdtempDisposableSync, readFileSync, writeFileSync} from 'node:fs'
import {join, resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import {build} from 'esbuild'
import {unzipSync} from 'fflate'

const root = resolve(import.meta.dirname, '..')
const target = join(root, 'dist', 'native')
const version = '1.0.4370.26'
const digest = '6y+vmgBDP/1YeSZiQt9JRSj3w5ffdiL/uu/SwIQ3hSgyvqcnRGunhOvwGGG5WOrDp150G6MP8JjRG8AtW5FZ5w=='
const sdk = {
    'Microsoft.Web.WebView2.Core.dll': 'lib/net462/Microsoft.Web.WebView2.Core.dll',
    'Microsoft.Web.WebView2.WinForms.dll': 'lib/net462/Microsoft.Web.WebView2.WinForms.dll',
    'WebView2Loader.dll': 'runtimes/win-x64/native/WebView2Loader.dll',
    'Microsoft.Web.WebView2.LICENSE.txt': 'LICENSE.txt',
    'Microsoft.Web.WebView2.NOTICE.txt': 'NOTICE.txt'
}
export const helperFiles = ['CampusSession.exe', ...Object.keys(sdk)].map(name => 'native/' + name)

export async function loadSdk() {
    const name = 'microsoft.web.webview2.' + version + '.nupkg'
    const cache = join(root, 'native', '.cache')
    const file = join(cache, name)
    const verify = bytes => createHash('sha512').update(bytes).digest('base64') === digest
    if (existsSync(file)) {
        const bytes = readFileSync(file)
        if (verify(bytes)) return bytes
    }
    const response = await fetch('https://api.nuget.org/v3-flatcontainer/microsoft.web.webview2/' + version + '/' + name,
        {signal: AbortSignal.timeout(120000)})
    if (!response.ok) throw new Error('无法下载 WebView2 SDK。')
    const bytes = Buffer.from(await response.arrayBuffer())
    if (!verify(bytes)) throw new Error('WebView2 SDK 完整性校验失败。')
    mkdirSync(cache, {recursive: true})
    writeFileSync(file, bytes)
    return bytes
}

export async function writeSites(path) {
    const host = resolve(process.env.FDUNAV_ROOT || join(root, '../FduNav-Desktop'))
    const output = await build({
        absWorkingDir: root,
        entryPoints: ['backend/targets.ts'],
        alias: {'@host': join(host, 'src')},
        bundle: true, write: false, platform: 'node', format: 'esm'
    })
    const {prefix} = await import('data:text/javascript;base64,' + Buffer.from(output.outputFiles[0].contents).toString('base64'))
    const schools = ['fdjwgl', 'yjsxk', 'yzsfwapp', 'zlapp', 'my', 'ecard', 'mlibrary', 'id', 'uis']
    const sites = [...schools.map(name => 'https://' + name + '.fudan.edu.cn'),
        ...['auth', 'forum', 'danke', 'image'].map(name => 'https://' + name + '.fduhole.com'), 'http://10.64.130.6']
    const entries = sites.map(name => JSON.stringify(new URL(prefix(new URL(name))).pathname) + ', ' + JSON.stringify(name))
    writeFileSync(path, 'static class Sites { public static readonly System.Collections.Generic.Dictionary<string,string> Routes = ' +
        'new System.Collections.Generic.Dictionary<string,string> { {' + entries.join('}, {') + '} }; }\n')
}

export async function buildHelper(testDirectory) {
    if (process.platform !== 'win32' || process.arch !== 'x64') throw new Error('请在 Windows x64 构建本插件。')
    const dest = testDirectory || target
    if (testDirectory && resolve(dest) === target) throw new Error('测试输出不能写入发布目录。')
    const compiler = join(process.env.SystemRoot, 'Microsoft.NET/Framework64/v4.0.30319/csc.exe')
    if (!existsSync(compiler)) throw new Error('请先安装 .NET Framework 4.8。')
    const files = unzipSync(await loadSdk(), {filter: entry => Object.values(sdk).includes(entry.name)})
    mkdirSync(dest, {recursive: true})
    for (const [name, entry] of Object.entries(sdk)) writeFileSync(join(dest, name), files[entry])
    const temp = mkdtempDisposableSync(join(root, 'native', '.cache', 'compile-'))
    try {
        const path = join(temp.path, 'Sites.cs')
        await writeSites(path)
        execFileSync(compiler, [
            '/nologo', '/target:winexe', '/platform:x64', '/optimize+', '/codepage:65001', '/warnaserror+',
            '/reference:System.Web.Extensions.dll', '/reference:System.Windows.Forms.dll', '/reference:System.Drawing.dll',
            '/reference:' + join(dest, 'Microsoft.Web.WebView2.Core.dll'),
            '/reference:' + join(dest, 'Microsoft.Web.WebView2.WinForms.dll'),
            '/out:' + join(dest, 'CampusSession.exe'), path, join(root, 'native/Policy.cs'), join(root, 'native/Session.cs'),
            ...(testDirectory ? ['/define:LOCAL_TEST'] : [])
        ], {cwd:root, windowsHide:true, stdio:'inherit'})
    } finally {
        temp.remove()
    }
    return helperFiles
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await buildHelper()
