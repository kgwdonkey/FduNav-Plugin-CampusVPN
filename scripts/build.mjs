import {readFileSync, mkdirSync, writeFileSync} from 'node:fs'
import {execFileSync} from 'node:child_process'
import {dirname, join, resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import {createRequire} from 'node:module'
import {build} from 'esbuild'
import {unzipSync, zipSync} from 'fflate'
import assert from 'node:assert/strict'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const host = resolve(process.env.FDUNAV_ROOT || join(root, '../FduNav-Desktop'))
const source = join(host, 'src')
const dist = join(root, 'dist')
const read = name => readFileSync(join(root, name))
const manifest = JSON.parse(read('plugin.json'))
assert.equal(manifest.version, JSON.parse(read('package.json')).version)
assert.equal(manifest.apiVersion, 2)
assert.deepEqual(manifest.campusAccess, ['vpn'])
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
assert.deepEqual(parsePluginManifest(manifest).campusAccess, manifest.campusAccess, '需要支持 campusAccess.vpn 的 FduNav Desktop')

mkdirSync(dist, {recursive: true})
for (const name of ['plugin.json', 'index.html']) writeFileSync(join(dist, name), read(name))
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
    const entries = Object.fromEntries(['plugin.json', 'index.html', 'vpn.js', 'vpn.css'].map(
        name => [name, readFileSync(join(dist, name))]))
    const bytes = Buffer.from(zipSync(entries, {level: 9, mtime: new Date(2025, 0, 1)}))
    await validateArchive(bytes, () => {})
    const copy = unzipSync(bytes)
    for (const [name, data] of Object.entries(entries)) assert.ok(data.equals(copy[name]))
    writeFileSync(join(root, 'package.zip'), bytes)
    console.log('package.zip', bytes.length, 'bytes')
}
