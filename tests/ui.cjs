const {join, resolve} = require('node:path')
const {execFileSync} = require('node:child_process')
const {mkdirSync, writeFileSync, readFileSync, mkdtempSync, rmSync} = require('node:fs')
const {EventEmitter} = require('node:events')
const {tmpdir} = require('node:os')
const assert = require('node:assert/strict')
const {setTimeout: wait} = require('node:timers/promises')
const {unzipSync} = require('fflate')

const host = resolve(process.env.FDUNAV_ROOT || '../FduNav-Desktop')
if (!process.versions.electron) {
    const dir = mkdtempSync(join(tmpdir(), 'fdunav-vpn-ui-'))
    const env = {...process.env, QA_PROFILE: dir}
    delete env.ELECTRON_RUN_AS_NODE
    try {
        require('esbuild').buildSync({
            stdin: {contents: "export {createPluginAccess} from './plugin-access'; export {CampusVpn} from './campus-vpn'; export {VpnSession} from './campus-vpn-session'; export {parsePluginManifest} from './plugin-manifest'; export {PluginStore} from './plugin-store'", resolveDir: join(host,'src/main')},
            bundle:true, platform:'node', target:'node24', external:['electron'], outfile:join(dir,'host.cjs')
        })
        execFileSync(require(join(host, 'node_modules/electron')), [__filename, '--user-data-dir=' + dir], {env, stdio:'inherit', windowsHide:true, timeout:60000})
    } finally {
        assert.ok(dir.startsWith(join(tmpdir(), 'fdunav-vpn-ui-')))
        rmSync(dir, {recursive:true, force:true, maxRetries:10, retryDelay:100})
    }
    return
}
const {app, BrowserWindow, protocol, session} = require('electron')
const dir = process.env.QA_PROFILE
const {createPluginAccess, CampusVpn, VpnSession, parsePluginManifest, PluginStore} = require(join(dir,'host.cjs'))
const archive = unzipSync(readFileSync('package.zip'))
const manifest = parsePluginManifest(JSON.parse(Buffer.from(archive['plugin.json'])))
const tokens = readFileSync(join(host,'src/renderer/src/styles/tokens.css'), 'utf8')
const fixture = {username:'test-user',status:'signed-in',lastLogin:'sample'}
const accounts = {sessionEvents:new EventEmitter(),getState:()=>({...fixture})}
let valid = true
VpnSession.prototype.authenticate = async function () {}
VpnSession.prototype.verify = async function () {return valid}
app.setPath('userData',dir)
app.setPath('sessionData',dir)
app.commandLine.appendSwitch('host-resolver-rules','MAP * ~NOTFOUND')
app.commandLine.appendSwitch('disable-background-networking')
app.commandLine.appendSwitch('force-device-scale-factor','1')
app.on('window-all-closed',()=>{})
protocol.registerSchemesAsPrivileged([{scheme:'fdunav-plugin',privileges:{standard:true,secure:true,supportFetchAPI:true,corsEnabled:true}}])

function mount(manifest,tokens) {
    const el = document.querySelector('iframe')
    el.onload = () => {
        const {port1,port2} = new MessageChannel()
        port1.onmessage = async ({data}) => {
            if (data.type !== 'request') return
            const response = await fetch('/rpc',{method:'POST',body:JSON.stringify(data)})
            port1.postMessage({id:data.id,type:'result',ok:true,value:await response.json()})
        }
        window.theme = value => port1.postMessage({type:'signal',name:'host:theme.changed',value})
        el.contentWindow.postMessage({type:'fdunav:connect',apiVersion:2,manifest,surface:'plugin.network',theme:'light',tokens,state:{},location:{},icons:{}},
            'fdunav-plugin://' + manifest.id,[port2])
    }
    el.src = 'fdunav-plugin://' + manifest.id + '/index.html'
}

async function run() {
    const store = new PluginStore(join(dir,'plugins'))
    await store.load()
    await store.install(resolve('dist'),manifest.id)
    await store.setEnabled(manifest.id,true)
    const current = () => store.snapshot(false).installed.find(p=>p.enabled)?.manifest
    assert.deepEqual(current().campusAccess,['vpn'])
    assert.throws(()=>parsePluginManifest({...manifest,campusAccess:['all']}))
    assert.throws(()=>parsePluginManifest({...manifest,campusAccess:['read','read']}))
    const fallback = {...manifest, campusAccess:['read']}
    const accountsVpn = accounts.vpn = new CampusVpn(accounts)
    const access = createPluginAccess(accounts,{},id=>id===manifest.id?current():fallback)
    const win = new BrowserWindow({show:false,width:1040,height:794,useContentSize:true,webPreferences:{offscreen:true,nodeIntegration:false,sandbox:true,contextIsolation:true,backgroundThrottling:false}})
    const wc = win.webContents
    const profile = session.defaultSession
    const defaultProxy = await profile.resolveProxy('https://github.com/')
    await assert.rejects(access.invoke('other','campus.vpn',{action:'login'},win),/权限/)
    await assert.rejects(access.invoke(manifest.id,'campus.vpn',{action:'mode',mode:'all'},win),/无效/)
    await assert.rejects(access.invoke(manifest.id,'net.fetch',{url:'https://my.fudan.edu.cn/simple_list/stqk',campus:true,auth:'fudan-uis'},win),/未授权/)
    protocol.handle('fdunav-plugin',async req=>{
        const url = new URL(req.url)
        if(url.hostname==='frame.test'){
            if(url.pathname==='/rpc'){
                const {method,args:[key,input]} = await req.json()
                assert.equal(method,'session')
                assert.equal(key,'campus.vpn')
                try{
                    const data = await access.invoke(manifest.id,key,input,win)
                    if (data.checkedAt) data.checkedAt = new Date(2026,8,1,15,30,0).getTime()
                    return Response.json({ok:true,data})
                }
                catch(e){return Response.json({ok:false,error:e.message})}
            }
            return new Response('<body style="margin:0"><iframe style="width:100%;height:100%;border:0"></iframe></body>',{headers:{'Content-Type':'text/html'}})
        }
        const asset = url.pathname.slice(1)
        if(url.hostname!==manifest.id || !Object.hasOwn(archive,asset)) return new Response(null,{status:404})
        const type = asset.endsWith('.js')?'text/javascript':asset.endsWith('.css')?'text/css':'text/html'
        return new Response(archive[asset],{headers:{'Content-Type':type+'; charset=utf-8'}})
    })
    await win.loadURL('fdunav-plugin://frame.test/')
    const inner = cmd=>wc.mainFrame.frames[0]?.executeJavaScript(cmd)
    async function until(condition) {
        for(let n=0;n<180;n++){
            if(await inner(condition))return
            await wait(30)
        }
        throw Error(condition+' '+await inner('document.body.innerText'))
    }
    const ready = label=>until('document.getElementById("refresh") && !document.getElementById("refresh").disabled && document.getElementById("state").innerText === '+JSON.stringify(label))
    const click = selector=>inner('document.querySelector('+JSON.stringify(selector)+').click()')
    async function shot(name) {
        await wait(220)
        assert.equal(await inner('document.documentElement.scrollWidth <= innerWidth'),true)
        const image = await wc.capturePage()
        assert(!image.isEmpty())
        mkdirSync('screenshots',{recursive:true})
        writeFileSync('screenshots/'+name+'.png',image.toPNG())
    }
    const attach = info => wc.executeJavaScript('('+mount.toString()+')(...'+JSON.stringify([info,tokens])+')')
    await attach({...manifest,campusAccess:undefined})
    await until('document.getElementById("state")?.textContent.includes("不支持校园网 VPN")')
    assert.equal(await inner('document.querySelectorAll("input:enabled,button:enabled").length'),0)
    await win.loadURL('fdunav-plugin://frame.test/')
    await attach(manifest)
    await ready('WebVPN 已关闭')
    const disclosure = await inner('document.getElementById("community-state").textContent')
    for (const word of ['第三方','网关','密码','令牌','图片','课评']) assert.ok(disclosure.includes(word))
    assert.equal(await inner('document.getElementById("community").checked'),true)
    assert.equal(await inner('document.querySelector("input[name=mode]:checked").value'),'force')
    await shot('01-off')
    await click('#connect')
    await ready('WebVPN 已连接')
    assert.equal(accountsVpn.getState().mode,'force')
    assert.equal(accountsVpn.getState().community,true)
    await click('#community')
    await ready('WebVPN 已连接')
    assert(!accountsVpn.getState().community)
    assert.match(await inner('document.getElementById("community-state").textContent'), /使用原有网络/)
    await click('#community')
    await ready('WebVPN 已连接')
    assert.equal(accountsVpn.getState().community,true)
    await click('[value=auto]')
    await ready('WebVPN 已连接')
    assert.equal(accountsVpn.getState().mode,'auto')
    assert.equal(accountsVpn.getState().community,true)
    await click('[value=force]')
    await ready('WebVPN 已连接')
    assert.equal(accountsVpn.getState().mode,'force')
    await wc.executeJavaScript("theme('dark')")
    await shot('02-force-simulated')
    valid = false
    await click('#check')
    await ready('尚未连接')
    assert.equal(accountsVpn.getState().community,true)
    assert.equal(await inner('document.getElementById("error").hidden'),false)
    win.setContentSize(380,740)
    assert.equal(await inner('document.documentElement.scrollWidth <= innerWidth'),true)
    await click('#logout')
    await ready('WebVPN 已关闭')
    assert(!accountsVpn.getState().community)
    await click('#community')
    valid = true
    await click('#connect')
    await ready('WebVPN 已连接')
    assert.equal(accountsVpn.getState().community,false)
    fixture.username = 'other-user'
    accounts.sessionEvents.emit('change')
    assert.equal(accountsVpn.getState().mode,'off')
    await click('#refresh')
    await ready('WebVPN 已关闭')
    await click('#connect')
    await ready('WebVPN 已连接')
    access.cancelPlugin(manifest.id)
    assert.equal(accountsVpn.getState().mode,'off')
    assert.equal(await profile.resolveProxy('https://github.com/'),defaultProxy)
    await access.dispose()
    win.destroy()
    console.log('OK VPN UI, real plugin store, API 2, unsupported host, permission isolation, login simulation, modes, account switch, revocation, default proxy, dark/light and narrow')
}
app.whenReady().then(run).then(()=>app.exit(0),e=>{console.error(e);app.exit(1)})
