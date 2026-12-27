import {existsSync, readFileSync, mkdirSync, writeFileSync} from 'node:fs'
import {execFileSync} from 'node:child_process'
import {dirname, join, resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import {createRequire} from 'node:module'
import {build} from 'esbuild'
import {unzipSync, zipSync} from 'fflate'
import assert from 'node:assert/strict'
import {buildHelper} from './build-helper.mjs'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const host = resolve(process.env.FDUNAV_ROOT || join(root, '../FduNav-Desktop'))
const source = join(host, 'src')
const dist = join(root, 'dist')
const read = name => readFileSync(join(root, name))
const manifest = JSON.parse(read('plugin.json'))
assert.equal(manifest.version, JSON.parse(read('package.json')).version)
assert.equal(manifest.apiVersion, 2)
assert.equal(manifest.main, 'backend.cjs')
const config = join(root, 'node_modules/.campus-tsconfig.json')
writeFileSync(config, JSON.stringify({
    extends: join(root, 'tsconfig.json'),
    compilerOptions: {paths: {'@host/*': [join(source, '*')]}}
}))
execFileSync(process.execPath, [join(root, 'node_modules/typescript/bin/tsc'), '-p', config],
    {stdio: 'inherit', windowsHide: true})
if (process.argv.includes('--typecheck')) process.exit(0)

const validator = await build({
    stdin: {
        contents: "export {parsePluginManifest} from './main/plugin-manifest'; export {validateArchive} from './main/plugin-archive'",
        resolveDir: source
    }, bundle: true, platform: 'node', format: 'cjs', write: false, target: 'node24'
})
const validatorPath = join(root, 'node_modules/.campus-manifest.cjs')
writeFileSync(validatorPath, validator.outputFiles[0].contents)
const {parsePluginManifest, validateArchive} = createRequire(import.meta.url)(validatorPath)
assert.equal(parsePluginManifest(manifest).main, manifest.main)

mkdirSync(dist, {recursive: true})
const native = await buildHelper()
const assets = ['plugin.json', 'index.html', 'LICENSE', 'NOTICE.md']
for (const name of assets) writeFileSync(join(dist, name), read(name))
const backend = await build({
    absWorkingDir: root,
    entryPoints: ['backend/index.ts'],
    bundle: true,
    alias: {'@host': source, cheerio: join(root, 'node_modules/cheerio/dist/browser/index.js')},
    platform: 'node',
    format: 'cjs',
    target: 'node22',
    metafile: true,
    legalComments: 'inline',
    outfile: join(dist, manifest.main)
})
const licenses = new Map()
for (const input of Object.keys(backend.metafile.inputs)) {
    if (!input.includes('node_modules/')) continue
    let dir = dirname(resolve(root, input))
    while (dirname(dir) !== dir && dirname(dir).split(/[\\/]/).at(-1) !== 'node_modules') dir = dirname(dir)
    const info = JSON.parse(readFileSync(join(dir, 'package.json')))
    const key = info.name + ' ' + info.version
    if (licenses.has(key)) continue
    const file = ['LICENSE', 'LICENSE.md', 'LICENSE.txt', 'LICENSE-MIT', 'LICENCE', 'LICENSE-MIT.txt']
        .find(name => existsSync(join(dir, name)))
    if (!file) assert.equal(key, 'boolbase 1.0.0')
    const notice = file ? readFileSync(join(dir, file), 'utf8').trim() :
        [info.author, info.homepage, 'SPDX-License-Identifier: ' + info.license].join('\n')
    licenses.set(key, key + '\n\n' + notice)
}
writeFileSync(join(dist, 'THIRD-PARTY-LICENSES.txt'), [...licenses.values()].sort().join('\n\n') + '\n')
await build({
    absWorkingDir: root,
    entryPoints: ['src/index.ts'],
    bundle: true,
    alias: {'@host': source},
    platform: 'browser',
    format: 'iife',
    target: 'chrome134',
    minify: true,
    legalComments: 'inline',
    outfile: join(dist, 'vpn.js')
})
if (process.argv.includes('--package')) {
    const entries = Object.fromEntries([...assets, ...native, 'THIRD-PARTY-LICENSES.txt', manifest.main, 'vpn.js', 'vpn.css'].map(
        name => [name, readFileSync(join(dist, name))]))
    const bytes = Buffer.from(zipSync(entries, {level: 9, mtime: new Date(2025, 0, 1)}))
    await validateArchive(bytes, () => {})
    const copy = unzipSync(bytes)
    for (const [name, data] of Object.entries(entries)) assert.ok(data.equals(copy[name]))
    writeFileSync(join(root, 'package.zip'), bytes)
    console.log('package.zip', bytes.length, 'bytes')
}
