const {basename,dirname,join,resolve} = require('node:path')
const {execFileSync} = require('node:child_process')
const {mkdirSync,writeFileSync,readFileSync,mkdtempSync,rmSync,realpathSync} = require('node:fs')
const {tmpdir} = require('node:os')
const assert = require('node:assert/strict')
const {setTimeout:wait} = require('node:timers/promises')
const {unzipSync} = require('fflate')

const host = resolve(process.env.FDUNAV_ROOT || '../FduNav-Desktop')
const scratch = realpathSync(tmpdir())
if (!process.versions.electron) {
    const dir = mkdtempSync(join(scratch,'fdunav-vpn-ui-'))
    const env = {...process.env,QA_PROFILE:dir,FDUNAV_USER_DATA_DIR:dir}
    delete env.ELECTRON_RUN_AS_NODE
    try {
        require('esbuild').buildSync({
            stdin:{contents:"export {parsePluginManifest} from './plugin-manifest'; export {PluginStore} from './plugin-store'",resolveDir:join(host,'src/main')},
            bundle:true,platform:'node',target:'node24',external:['electron'],outfile:join(dir,'host.cjs')
        })
        execFileSync(require(join(host,'node_modules/electron')),[__filename,'--user-data-dir='+dir],
            {env,stdio:'inherit',windowsHide:true,timeout:60000})
    } finally {
        assert.equal(realpathSync(dir),dir)
        assert.equal(dirname(dir),scratch)
        assert.match(basename(dir),/^fdunav-vpn-ui-[A-Za-z0-9]{6}$/)
        rmSync(dir,{recursive:true,force:true,maxRetries:10,retryDelay:100})
    }
    return
}
const {app,BrowserWindow,protocol,session} = require('electron')
const dir=process.env.QA_PROFILE
assert.equal(dirname(dir),scratch)
const {parsePluginManifest,PluginStore}=require(join(dir,'host.cjs'))
const archive=unzipSync(readFileSync('package.zip'))
const raw=JSON.parse(Buffer.from(archive['plugin.json']))
const manifest=parsePluginManifest(raw)
assert.equal(manifest.apiVersion,2)
assert.ok(manifest.main && archive[manifest.main])
assert.deepEqual(Object.keys(raw).filter(k=>!Object.hasOwn(manifest,k)),[])
const tokens=readFileSync(join(host,'src/renderer/src/styles/tokens.css'),'utf8')
const shots=process.env.VPN_UI_SCREENSHOTS
app.setPath('userData',dir)
app.setPath('sessionData',dir)
app.commandLine.appendSwitch('host-resolver-rules','MAP * ~NOTFOUND')
app.commandLine.appendSwitch('disable-background-networking')
app.commandLine.appendSwitch('force-device-scale-factor','1')
app.on('window-all-closed',()=>{})
protocol.registerSchemesAsPrivileged([{scheme:'fdunav-plugin',privileges:{standard:true,secure:true,supportFetchAPI:true,corsEnabled:true}}])

function mount(manifest,tokens) {
    const frame=document.querySelector('iframe')
    frame.onload=()=>{
        const {port1,port2}=new MessageChannel()
        port1.onmessage=async ({data})=>{
            if(data.type!=='request')return
            const response=await fetch('/rpc',{method:'POST',body:JSON.stringify(data)})
            port1.postMessage({id:data.id,type:'result',ok:true,value:await response.json()})
        }
        window.signal=(name,value)=>port1.postMessage({type:'signal',name:'host:'+name,value})
        const origin='fdunav-plugin://'+manifest.id
        frame.contentWindow.postMessage({type:'fdunav:connect',apiVersion:2,manifest,surface:'plugin.network',theme:'light',
            tokens,state:{},location:{path:'/',search:'',canGoBack:false,canGoForward:false},icons:{}},origin,[port2])
    }
    frame.src='fdunav-plugin://'+manifest.id+'/index.html'
}

const initial=()=>({mode:'off',connected:false,pending:false,error:'',community:true,checkedAt:null,
    communityPending:false,communitySignedIn:false,communityError:''})
let state=initial()
let unavailable=true
let poll=0
let queries=0
let failCheck=false
let holdReview
const grants=new Set()
const used=new Set()
const failures=[]
const ok=data=>({ok:true,data})
const deny={ok:false,error:'模拟拒绝'}
const user='fixture@example.invalid'
const secret='fixture-input-only'
const now=new Date(2026,8,1,15,30,0).getTime()
async function rpc({method,args}) {
    if(method==='cancel')return ok()
    if(method==='emit'){
        const [name,ticket]=args
        assert.equal(name,'vpn.authorize')
        assert.match(ticket,/^[a-f0-9-]{36}$/i)
        assert(!grants.has(ticket)&&!used.has(ticket))
        grants.add(ticket)
        return ok()
    }
    assert.equal(method,'call')
    const [target,key,[payload,ticket]]=args
    assert.equal(target,manifest.id)
    if(key==='control'&&payload.action==='status'){
        assert.equal(ticket,undefined)
        if(unavailable)return deny
        if((state.pending||state.communityPending)&&++poll>=2){
            if(state.pending)Object.assign(state,{pending:false,connected:true,checkedAt:now})
            if(state.communityPending)Object.assign(state,{communityPending:false,communitySignedIn:true})
        }
        return ok(state)
    }
    assert.ok(grants.delete(ticket),'missing or reused ticket')
    used.add(ticket)
    if(key==='control'){
        switch(payload.action){
            case 'mode':
                assert.ok(['force','auto'].includes(payload.mode))
                state.mode=payload.mode
                if(payload.community!==undefined)state.community=payload.community
                break
            case 'login':
                assert.notEqual(state.mode,'off')
                Object.assign(state,{pending:true,connected:false,communitySignedIn:false})
                poll=0
                break
            case 'logout':
                state=initial()
                break
            case 'check':
                if(failCheck)Object.assign(state,{connected:false,communitySignedIn:false,error:'模拟连接已失效'})
                break
            case 'community':
                Object.assign(state,{community:payload.enabled,communitySignedIn:false})
                break
            case 'communityLogin':
                assert.ok(state.connected&&state.community&&!state.communitySignedIn)
                assert.ok(payload.email===user&&payload.password===secret,'unexpected anonymous test input')
                state.communityPending=true
                poll=0
                break
            case 'communityLogout':
                state.communityPending=false
                state.communitySignedIn=false
                break
            default: assert.fail('unexpected control command')
        }
        return ok(state)
    }
    assert.ok(state.connected&&state.community&&state.communitySignedIn)
    queries++
    if(key==='forum'){
        if(payload.holeId){
            assert.equal(payload.holeId,120)
            return ok([{id:7,content:'楼层示例文字'}])
        }
        return ok([{id:120,content:payload.query?'已搜索示例':'模拟树洞正文',reply:1}])
    }
    assert.equal(key,'review')
    if(payload==='暂无')return ok([])
    if(payload==='失败')return deny
    if(payload==='暂缓'){
        holdReview=Promise.withResolvers()
        await holdReview.promise
    }
    return ok([{name:'示例课程',code:'DEMO01',reviews:[{term:'示例学期',teacher:'示例教师',rank:'4 / 5',content:'示例课评原文 <b>文本</b>'}]},
        {name:'另一门示例课',code:'DEMO02',reviews:[]}])
}

async function run(){
    const store=new PluginStore(join(dir,'plugins'))
    await store.load()
    await store.installArchive(resolve('package.zip'),manifest.id)
    await store.setEnabled(manifest.id,true)
    const current=store.snapshot(false).installed.find(item=>item.enabled)
    assert.equal(current.manifest.id,manifest.id)
    const win=new BrowserWindow({show:false,width:1040,height:860,useContentSize:true,
        webPreferences:{offscreen:true,nodeIntegration:false,sandbox:true,contextIsolation:true,backgroundThrottling:false}})
    const wc=win.webContents
    const profile=session.defaultSession
    const before=await profile.resolveProxy('https://example.invalid/')
    profile.webRequest.onBeforeRequest((info,done)=>{
        if(!info.url.startsWith('fdunav-plugin://')&&info.url!=='about:blank'){
            failures.push('unexpected network request')
            done({cancel:true})
        }else done({})
    })
    protocol.handle('fdunav-plugin',async req=>{
        const url=new URL(req.url)
        if(url.hostname==='frame.test'){
            if(url.pathname==='/rpc'){
                try{return Response.json(await rpc(await req.json()))}
                catch(err){failures.push(err.message);return Response.json(deny)}
            }
            return new Response('<body style="margin:0"><iframe style="width:100%;height:100%;border:0"></iframe></body>',{headers:{'Content-Type':'text/html'}})
        }
        const asset=url.pathname.slice(1)
        if(url.hostname!==manifest.id||!Object.hasOwn(archive,asset))return new Response(null,{status:404})
        const type=asset.endsWith('.js')?'text/javascript':asset.endsWith('.css')?'text/css':'text/html'
        return new Response(archive[asset],{headers:{'Content-Type':type+'; charset=utf-8',
            'Content-Security-Policy':"default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; base-uri 'none'; form-action 'none'"}})
    })
    await win.loadURL('fdunav-plugin://frame.test/')
    const outside=cmd=>wc.executeJavaScript(cmd)
    await outside('('+mount.toString()+')(...'+JSON.stringify([current.manifest,tokens])+')')
    const inner=cmd=>wc.mainFrame.frames[0]?.executeJavaScript(cmd)
    async function until(condition){
        for(let n=0;n<180;n++){
            assert.deepEqual(failures,[])
            if(await inner(condition))return
            await wait(35)
        }
        throw Error('页面超时 '+condition)
    }
    const ready=label=>until('document.getElementById("refresh") && !document.getElementById("refresh").disabled && document.getElementById("state").innerText === '+JSON.stringify(label))
    const visible=label=>until('document.body?.innerText.includes('+JSON.stringify(label)+')')
    const click=selector=>inner('document.querySelector('+JSON.stringify(selector)+').click()')
    const fill=(id,text)=>inner('document.getElementById('+JSON.stringify(id)+').value='+JSON.stringify(text))
    async function shot(name){
        await wait(220)
        assert.equal(await inner('document.documentElement.scrollWidth <= innerWidth'),true)
        assert.ok(!(await inner('document.body.innerText')).includes(user))
        assert.equal(await inner('document.getElementById("password").value.length'),0)
        if(!shots)return
        const image=await wc.capturePage()
        assert(!image.isEmpty())
        mkdirSync(shots,{recursive:true})
        writeFileSync(join(shots,name+'.png'),image.toPNG())
    }
    await visible('暂时无法访问插件后台')
    assert.equal(await inner('document.getElementById("connect").disabled'),true)
    unavailable=false
    await click('#refresh')
    await ready('WebVPN 已关闭')
    assert.equal(await inner('document.getElementById("community").checked'),true)
    assert.equal(await inner('document.querySelector("input[name=mode]:checked").value'),'force')
    assert.equal(await inner('document.getElementById("login-form").offsetHeight'),0)
    await shot('01-off')
    await click('#connect')
    await ready('等待学校认证')
    assert.equal(state.mode,'force')
    assert.equal(state.community,true)
    await ready('WebVPN 已连接')
    await click('#community')
    await ready('WebVPN 已连接')
    assert(!state.community)
    assert.equal(await inner('document.getElementById("community-login").disabled'),true)
    await click('#community')
    await ready('WebVPN 已连接')
    assert(state.community)
    await click('[value=auto]')
    await ready('WebVPN 已连接')
    assert.equal(state.mode,'auto')
    await click('[value=force]')
    await ready('WebVPN 已连接')
    assert.equal(state.mode,'force')
    await outside("signal('theme.changed','dark')")
    await shot('02-force-simulated')
    const login=async(cancel=false)=>{
        await fill('email',user)
        await fill('password',secret)
        await inner('document.getElementById("password").focus();window.dispatchEvent(new Event("focus"))')
        await ready('WebVPN 已连接')
        assert.equal(await inner('document.activeElement.id'),'password')
        await click('#community-login')
        await visible('正在登录')
        assert.equal(await inner('document.getElementById("password").value.length'),0)
        if(cancel){
            await ready('WebVPN 已连接')
            await click('#community-logout')
            await visible('尚未登录')
            assert.equal(state.communitySignedIn,false)
            assert.equal(state.communityPending,false)
            return
        }
        await visible('仅在本次连接中有效')
    }
    await login(true)
    await login()
    assert.equal(queries,0)
    await click('#lookup')
    await visible('模拟树洞正文')
    await click('article button')
    await visible('楼层示例文字')
    await click('#back')
    await visible('模拟树洞正文')
    await fill('query','示例')
    await click('#lookup')
    await visible('已搜索示例')
    await click('#tab-review')
    await fill('query','示例')
    await click('#lookup')
    await visible('示例课评原文')
    assert.equal(await inner('document.querySelectorAll("#results b").length'),0)
    win.setContentSize(1040,1100)
    await shot('03-review-simulated')
    win.setContentSize(345,710)
    await shot('04-narrow-simulated')
    await fill('query','暂无')
    await click('#lookup')
    await visible('没有找到课程')
    await fill('query','失败')
    await click('#lookup')
    await visible('未能读取')
    await fill('query','暂缓')
    await click('#lookup')
    for(let i=0;i<80&&!holdReview;i++)await wait(20)
    assert(holdReview)
    await click('#community-logout')
    await visible('尚未登录')
    holdReview.resolve()
    await wait(150)
    assert.equal(await inner('document.getElementById("results").childElementCount'),0)
    assert.equal(await inner('document.getElementById("query").value'), '')
    await login()
    failCheck=true
    await click('#check')
    await ready('尚未连接')
    assert(!state.communitySignedIn)
    assert.equal(await inner('document.getElementById("error").hidden'),false)
    await click('#logout')
    await ready('WebVPN 已关闭')
    await click('#community')
    await click('#connect')
    await ready('等待学校认证')
    assert(!state.community)
    await click('#logout')
    await ready('WebVPN 已关闭')
    state=initial()
    await outside("signal('account.changed',{status:'signed-out'})")
    await ready('WebVPN 已关闭')
    assert.equal(await inner('document.getElementById("community").checked'),true)
    assert.equal(await profile.resolveProxy('https://example.invalid/'),before)
    await store.setEnabled(manifest.id,false)
    assert.ok(!store.snapshot(false).installed.some(item=>item.enabled))
    assert.deepEqual(failures,[])
    assert.equal(grants.size,0)
    assert.ok(used.size>10)
    win.destroy()
    console.log('PASS API 2 VPN UI with mock services, status polling, per-call ticket, cancel, independent community login, forum, review, stale replies, narrow and dark')
}

app.whenReady().then(run).then(()=>app.exit(0),err=>{console.error(err);app.exit(1)})
