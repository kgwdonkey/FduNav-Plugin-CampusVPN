import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import {once} from 'node:events'
import {mkdirSync, mkdtempDisposableSync, readdirSync} from 'node:fs'
import {createServer} from 'node:http'
import {join} from 'node:path'
import {createInterface} from 'node:readline'
import {test} from 'node:test'
import {setTimeout as delay} from 'node:timers/promises'
import {buildHelper} from '../scripts/build-helper.mjs'

function start(path) {
    const processHandle = spawn(join(path,'CampusSession.exe'),[],{
        windowsHide:true,stdio:['pipe','pipe','ignore'],env:{...process.env,TEMP:path,TMP:path}
    })
    const ended = once(processHandle,'exit')
    const listeners = new Map()
    let sequence = 0
    const reader = createInterface({input:processHandle.stdout})
    reader.on('line',line=>{
        const response = JSON.parse(line)
        listeners.get(response.id)?.(response)
        listeners.delete(response.id)
    })
    function send(action,payload={}) {
        const id = String(++sequence)
        return new Promise((resolve,reject)=>{
            const timeout = setTimeout(()=>reject(new Error(action+' timeout')),24000)
            listeners.set(id,result=>{clearTimeout(timeout); resolve(result)})
            processHandle.stdin.write(JSON.stringify({id,action,...payload})+'\n')
        })
    }
    return {send, async shutdown() {
        if (processHandle.exitCode !== null) return
        const done = await send('close')
        assert.ok(done.ok)
        const [exit] = await ended
        assert.equal(exit,0)
        assert.equal(readdirSync(path).some(name=>name.startsWith('CampusSession-')),false)
    }}
}

test('isolated WebView2 loopback', {timeout:80000}, async t=>{
    const cache = join(import.meta.dirname,'.cache')
    mkdirSync(cache,{recursive:true})
    const temp = mkdtempDisposableSync(join(cache,'fixture-'))
    await buildHelper(temp.path)
    const hits=[]
    const types={'text/plain':'pass','application/json':'{"结果":"复旦","rows":1}'}
    const limit=Buffer.alloc(8*1024*1024,Buffer.from([0,255,127,254,251,2]))
    const server=createServer(async (req,res)=>{
        let body=''
        for await (const chunk of req) body += chunk
        hits.push({path:req.url,method:req.method,body,session:req.headers.cookie?.includes('example=local') || false,
            fixtureHeader:req.headers.authorization==='Bearer fixture'})
        if (req.url==='/start' && hits.length===1) return req.socket.destroy()
        if (req.url==='/start') {
            res.setHeader('Set-Cookie','example=local; HttpOnly; SameSite=Strict; Path=/')
            res.setHeader('Cache-Control','no-store')
            res.setHeader('Content-Security-Policy',"default-src 'none'")
        }
        if (req.url.startsWith('/probe/')) {
            const [, , mode, id]=req.url.split('/')
            const type=Object.keys(types)[Number(id)]
            return res.writeHead(200,{'content-type':type,...(mode==='private'?{'cache-control':'no-store'}:{})}).end(types[type])
        }
        if (req.url==='/wait') return
        if (req.url==='/close') return res.writeHead(200,{'content-type':'text/html'}).end('<script>setTimeout(()=>window.close(),200)</script>')
        if (req.url.startsWith('/redirect/')) return res.writeHead(Number(req.url.split('/')[2]),{location:'/unwanted?private=example'}).end()
        if (req.url==='/away') return res.writeHead(302,{location:'https://outside.invalid/'}).end()
        if (req.url==='/limit') return res.writeHead(200,{'content-type':'application/octet-stream','cache-control':'no-store'}).end(limit)
        if (req.url==='/huge') return res.writeHead(200,{'content-type':'text/plain'}).end(Buffer.alloc(8*1024*1024+1,65))
        if (req.url==='/empty') return res.writeHead(204).end()
        if (req.url==='/error') return res.writeHead(401,{'content-type':'text/plain'}).end('denied')
        if (req.url==='/data') return res.writeHead(200,{'content-type':'application/json','set-cookie':'other=dummy; Path=/'}).end('{"rows":1}')
        res.writeHead(200,{'content-type':'text/html; charset=utf-8'}).end('<html><body>Sample</body></html>')
    })
    await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
    t.after(async ()=>{
        server.closeAllConnections()
        server.close()
        for(let attempt=0;;attempt++) {
            try {temp.remove();break}
            catch(e){ if (attempt===12) throw e }
            await delay(300)
        }
    })
    const base='http://127.0.0.1:'+server.address().port
    const {send,shutdown}=start(temp.path)
    try {
        const payload={url:base+'/start',allowedOrigins:[base]}
        assert.equal((await send('open',{...payload,url:'https://outside.invalid/'})).error,'DENIED')
        assert.equal((await send('fetch',{url:base+'/data'})).error,'CLOSED')
        assert.equal((await send('open',payload)).ok,true)
        assert.equal((await send('wait',{url:payload.url,timeoutMs:2000})).ok,true)
        assert.equal(hits.filter(hit=>hit.path==='/start').length,2)
        const matrix=[]
        for(const mode of ['private','default']) for(const [id,type] of Object.keys(types).entries()) {
            const path='/probe/'+mode+'/'+id
            const item=await send('fetch',{url:base+path,timeoutMs:2000})
            assert.ok(hits.find(hit=>hit.path===path)?.session)
            matrix.push([mode,type,item.data?.status??item.error,item.data?.body===Buffer.from(types[type]).toString('base64')])
        }
        t.diagnostic(JSON.stringify(matrix))
        assert.ok(matrix.every(item=>item[2]===200 && item[3]))
        const get=await send('fetch',{url:base+'/data'})
        assert.deepEqual(get.data,{status:200,headers:{'content-type':'application/json'},body:Buffer.from('{"rows":1}').toString('base64')})
        assert.equal(hits.find(hit=>hit.path==='/data').session,true)
        const post={method:'POST',headers:{'content-type':'application/x-www-form-urlencoded'},body:'item=1'}
        const item=await send('fetch',{...post,url:base+'/post'})
        assert.equal(item.data?.status,200)
        assert.equal(hits.find(hit=>hit.path==='/post').body,'item=1')
        assert.equal(hits.find(hit=>hit.path==='/post').session,true)
        const data={body:'{"text":"测试"}',headers:{'content-type':'application/json'}}
        const asJson=await send('fetch',{...data,method:'POST',url:base+'/json'})
        assert.equal(asJson.data?.status,200)
        assert.equal(hits.find(hit=>hit.path==='/json').body,data.body)
        for (const status of [307,308]) for (const method of ['GET','POST']) {
            const path='/redirect/'+status+'/'+method
            const auth={Authorization:'Bearer fixture'}
            const redirect=await send('fetch',{...(method==='POST'?post:{}),url:base+path,
                headers:method==='POST'?{...post.headers,...auth}:auth,timeoutMs:1800})
            assert.deepEqual(redirect.data,{status:0,headers:{},body:'',redirected:true})
            const actual=hits.filter(hit=>hit.path===path)
            assert.equal(actual.length,1)
            assert.equal(actual[0].fixtureHeader,true)
            assert.equal(actual[0].method,method)
            assert.equal(actual[0].body,method==='POST'?'item=1':'')
        }
        assert.deepEqual(hits.filter(hit=>hit.path.startsWith('/unwanted')).map(hit=>[hit.method,hit.fixtureHeader,hit.body.length]),[])
        assert.deepEqual((await send('fetch',{url:base+'/away',timeoutMs:1500})).data,{status:0,headers:{},body:'',redirected:true})
        assert.equal((await send('fetch',{url:base+'/empty',timeoutMs:1500})).data?.status,204)
        assert.equal((await send('fetch',{url:base+'/error',timeoutMs:1500})).data?.status,401)
        const boundary=await send('fetch',{url:base+'/limit',timeoutMs:12000})
        assert.equal(boundary.data?.status,200)
        assert.equal(boundary.data.body.length,4*Math.ceil(limit.length/3))
        assert.ok(Buffer.from(boundary.data.body,'base64').equals(limit))
        assert.equal((await send('fetch',{url:base+'/huge',timeoutMs:3000})).error,'TOO_LARGE')
        const count=hits.filter(hit=>hit.path!=='/favicon.ico').length
        for (const details of [{headers:{Host:'other.invalid'}},{headers:{Cookie:'dummy=denied'}},{method:'PUT'},{url:'https://other.invalid/'}]) {
            assert.equal((await send('fetch',{url:base+'/data',...details})).error,'DENIED')
        }
        assert.equal(hits.filter(hit=>hit.path!=='/favicon.ico').length,count)
        const slow=send('fetch',{url:base+'/wait',requestId:'one'})
        await delay(300)
        assert.ok((await send('abort',{requestId:'one'})).ok)
        assert.equal((await slow).error,'CANCELLED')
        assert.equal((await send('fetch',{url:base+'/wait',timeoutMs:250})).error,'TIMEOUT')
        assert.ok((await send('open',{url:base+'/secondary'})).ok)
        assert.equal((await send('wait',{url:base+'/different',timeoutMs:150})).error,'TIMEOUT')
        assert.ok((await send('open',{url:base+'/close'})).ok)
        assert.equal((await send('wait',{url:base+'/different',timeoutMs:1800})).error,'CANCELLED')
        assert.equal((await send('fetch',{url:base+'/data'})).data?.status,200)
        assert.ok((await send('open',{url:base+'/secondary'})).ok)
    } finally {
        await shutdown()
    }
})
