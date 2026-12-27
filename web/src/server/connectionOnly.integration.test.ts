import { createServer, type Server } from 'node:http'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../commandResolution.js', () => ({ resolveCodexCommand: () => process.execPath, resolveRipgrepCommand: () => null }))
vi.mock('../utils/commandInvocation.js', () => ({ getSpawnInvocation: (_command: string, args: string[]) => ({command:process.env.CONNECTION_TEST_SPAWN_ERROR || process.execPath,args:[process.env.CONNECTION_TEST_CLI!,...args]}) }))
import { createCodexBridgeMiddleware } from './codexAppServerBridge'

const realFetch = globalThis.fetch
const originalHome = process.env.CODEX_HOME
let home = '', url = '', server: Server, middleware: ReturnType<typeof createCodexBridgeMiddleware>
let originalAuth = '', originalConfig = ''
async function request(route: string, body?: unknown, headers: Record<string, string> = {}) {
  const response = await realFetch(url + route, {method:body === undefined ? 'GET' : 'POST', headers:{'Content-Type':'application/json', Origin:url,...headers}, ...(body===undefined ? {} : {body:JSON.stringify(body)})})
  return {status:response.status, body:await response.json() as any}
}
const fakeCli = String.raw`
const fs=require('node:fs'), path=require('node:path'), rl=require('node:readline');
const home=process.env.CODEX_HOME;
const config=fs.readFileSync(path.join(home,'config.toml'),'utf8');
const models=config.includes('model_catalog_json') ? JSON.parse(fs.readFileSync(path.join(home,'cc-switch-model-catalog.json'),'utf8')).models : [];
const record=value=>fs.appendFileSync(path.join(home,'rpc-audit.jsonl'),JSON.stringify(value)+'\n');
record({args:process.argv.slice(2)});
rl.createInterface({input:process.stdin}).on('line',line=>{
 const msg=JSON.parse(line); if(!msg.id)return;
 record({method:msg.method,refreshToken:msg.params?.refreshToken,loginType:msg.params?.type,projectId:msg.params?.projectId});
 let result={};
 if(msg.method==='account/login/start') result={type:msg.params.type};
 if(msg.method==='account/read' && fs.existsSync(path.join(home,'hang-account'))) return;
 if(msg.method==='account/read') result={account:{type:'chatgpt',planType:'plus'}};
 if(msg.method==='thread/loaded/list') result={data:fs.existsSync(path.join(home,'busy'))?['busy-thread']:[]};
 if(msg.method==='project/list') result={data:[
   {id:'native-project',metadata:{'codex.localProjectId':'local-project'}},
   {id:'native-desktop-project',metadata:{'codex.localProjectId':'desktop-project'}},
 ],nextCursor:null};
 if(msg.method==='thread/metadata/update') {
   if(fs.existsSync(path.join(home,'fail-project'))) {process.stdout.write(JSON.stringify({id:msg.id,error:{code:-1,message:'fixture save failed'}})+'\n');return;}
   fs.writeFileSync(path.join(home,'membership.json'),JSON.stringify(msg.params.projectId||null));
 }
 if(msg.method==='thread/read') result={thread:{id:msg.params.threadId,status:{type:msg.params.threadId==='busy-thread'?'active':'idle'},projectId:fs.existsSync(path.join(home,'membership.json'))?JSON.parse(fs.readFileSync(path.join(home,'membership.json'),'utf8')):null}};
 if(msg.method==='model/list') result={data:[{id:'host-model',model:'host-model'},...models.map(m=>({id:m.slug,model:m.slug}))]};
 if(msg.method==='account/rateLimits/read') result={rateLimits:{primary:{usedPercent:10,windowDurationMins:300,resetsAt:123},secondary:null,credits:null,planType:'plus'}};
 process.stdout.write(JSON.stringify({id:msg.id,result})+'\n');
});
`

beforeEach(async () => {
  home=await mkdtemp(join(tmpdir(),'codex-web-connection-test-')); process.env.CODEX_HOME=home
  process.env.CONNECTION_TEST_CLI=join(home,'fixture.cjs'); await writeFile(process.env.CONNECTION_TEST_CLI,fakeCli)
  const token=`e30.${Buffer.from(JSON.stringify({exp:Date.now()/1000+3600})).toString('base64url')}.fixture`
  originalAuth=JSON.stringify({auth_mode:'chatgpt',tokens:{access_token:token,account_id:'host',refresh_token:'never-use'}})
  originalConfig='model = "host-model"\n[windows]\nsandbox = "mxc"\n'
  await writeFile(join(home,'auth.json'),originalAuth); await writeFile(join(home,'config.toml'),originalConfig)
  vi.stubGlobal('fetch',vi.fn(async () => new Response(JSON.stringify({data:[{id:'fixture-model'}]}),{status:200})))
  delete (globalThis as any).__codexRemoteSharedBridge__
  middleware=createCodexBridgeMiddleware()
  server=createServer((req,res)=>{void middleware(req,res,()=>{res.statusCode=404;res.end('{}')})})
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve))
  url=`http://127.0.0.1:${(server.address() as any).port}`
})
afterEach(async () => {
  middleware?.dispose(); server?.closeAllConnections()
  await new Promise<void>(resolve=>server?.close(()=>resolve()))
  delete (globalThis as any).__codexRemoteSharedBridge__; delete process.env.CONNECTION_TEST_CLI; delete process.env.CONNECTION_TEST_SPAWN_ERROR
  if(originalHome===undefined)delete process.env.CODEX_HOME;else process.env.CODEX_HOME=originalHome
  vi.unstubAllGlobals()
  await rm(home,{recursive:true,force:true,maxRetries:10,retryDelay:100})
})

describe('connection-only remote service', () => {
  it('reloads CC Switch catalog changes only while idle', async () => {
    const list = () => request('/codex-api/rpc', { method: 'model/list', params: {} })
    const starts = async () => (await readFile(join(home, 'rpc-audit.jsonl'), 'utf8')).trim().split('\n').filter(line => JSON.parse(line).args).length
    await list()
    const catalog = join(home, 'cc-switch-model-catalog.json')
    await writeFile(catalog, '{"models":[]}')
    await writeFile(join(home, 'config.toml'), "model_catalog_json = '" + catalog + "'\n" + originalConfig)
    await writeFile(join(home, 'busy'), '1')
    await list()
    expect(await starts()).toBe(1)
    await rm(join(home, 'busy'))
    await list()
    await list()
    expect(await starts()).toBe(2)
    await writeFile(catalog, '{"models":[{"slug":"ccs-deepseek/deepseek-flash"}]}')
    expect((await list()).body.result.data[1].id).toBe('ccs-deepseek/deepseek-flash')
    expect(await starts()).toBe(3)
    await writeFile(join(home, 'config.toml'), originalConfig)
    expect((await list()).body.result.data.map((row: { id: string }) => row.id)).toEqual(['host-model'])
    await list()
    expect(await starts()).toBe(4)
  })

  it('records a rejected receipt when the executor cannot initialize before turn submission', async () => {
    const registered=(await request('/codex-api/control/register',{label:'fixture'})).body.data
    const identity={'x-codex-client':registered.id,'x-codex-client-key':registered.key}
    const state=(await request('/codex-api/control/state?threadId=unsent',undefined,identity)).body.data
    const owned=(await request('/codex-api/control/claim',{threadId:'unsent',epoch:state.epoch,version:state.version},identity)).body.data
    const headers={...identity,'x-codex-control':JSON.stringify(owned.proof)}
    process.env.CONNECTION_TEST_SPAWN_ERROR=join(home,'missing-executable.exe')
    try {
      const id='not-sent-request-12345678'
      const result=await request('/codex-api/rpc',{method:'turn/start',requestId:id,params:{threadId:'unsent',input:[]}},headers)
      expect(result.body.error.code).toBe('request_not_sent')
      expect((await request('/codex-api/control/receipt?id='+id,undefined,identity)).body.data.state).toBe('rejected')
    } finally { delete process.env.CONNECTION_TEST_SPAWN_ERROR }
  })
  it('persists native membership without racing the desktop cache and reports unconfirmed desktop display', async () => {
    const path=join(home,'.codex-global-state.json')
    await writeFile(path,JSON.stringify({'local-projects':{'local-project':{name:'项目',rootPaths:[home]}},'projectless-thread-ids':['fixture-chat']}))
    const registered=(await request('/codex-api/control/register',{label:'fixture'})).body.data
    const identity={'x-codex-client':registered.id,'x-codex-client-key':registered.key}
    const state=(await request('/codex-api/control/state?threadId=fixture-chat',undefined,identity)).body.data
    const owned=(await request('/codex-api/control/claim',{threadId:'fixture-chat',epoch:state.epoch,version:state.version},identity)).body.data
    const headers={...identity,'x-codex-control':JSON.stringify(owned.proof)}
    const originalState=await readFile(path,'utf8')
    const moved=await request('/codex-api/thread-project',{threadId:'fixture-chat',projectId:'local-project'},headers)
    expect(moved.status).toBe(200); expect(moved.body.warning).toContain('尚不能确认')
    expect(await readFile(path,'utf8')).toBe(originalState)
    expect(JSON.parse(await readFile(join(home,'membership.json'),'utf8'))).toBe('native-project')
    expect((await request('/codex-api/workspace-roots-state')).body.data.localProjects[0].serverProjectId).toBe('native-project')
    const saved=await readFile(path,'utf8')
    await writeFile(join(home,'fail-project'),'fixture')
    expect((await request('/codex-api/thread-project',{threadId:'fixture-chat',projectId:null},headers)).status).toBe(409)
    expect(await readFile(path,'utf8')).toBe(saved)
    expect(JSON.parse(await readFile(join(home,'membership.json'),'utf8'))).toBe('native-project')
    await rm(join(home,'fail-project'))
    expect((await request('/codex-api/thread-project',{threadId:'fixture-chat',projectId:null},headers)).status).toBe(200)
    expect(JSON.parse(await readFile(join(home,'membership.json'),'utf8'))).toBeNull()
    expect(JSON.parse(await readFile(path,'utf8'))['projectless-thread-ids']).toContain('fixture-chat')
  })
  it('reports HTTP health without starting an executor or requiring a signed-in account', async () => {
    expect(await request('/codex-api/health')).toEqual({ status: 200, body: { ok: true } })
    await expect(readFile(join(home, 'rpc-audit.jsonl'), 'utf8')).rejects.toThrow()
  })

  it('reads new desktop projects and chat assignments from the current settings database', async () => {
    const jsonPath = join(home, '.codex-global-state.json')
    const legacy = JSON.stringify({
      'local-projects': { 'local-project': { name: '旧项目', rootPaths: [home] } },
      'thread-project-assignments': { 'fixture-chat': { projectKind: 'local', projectId: 'local-project' } },
    })
    await writeFile(jsonPath, legacy)
    const dbPath = join(home, '.codex-global-state.sqlite')
    const db = new DatabaseSync(dbPath)
    try {
      db.exec('CREATE TABLE settings (scope TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (scope, key)) WITHOUT ROWID')
      const insert = db.prepare('INSERT INTO settings (scope, key, value) VALUES (?, ?, ?)')
      insert.run('global', 'local-projects', JSON.stringify({
        'desktop-project': { name: '跨设备文件池', rootPaths: [home] },
        'empty-project': { name: '新建项目', rootPaths: [] },
        'g-p-cloud-project': { name: '云端项目', rootPaths: [home] },
      }))
      insert.run('global', 'project-order', JSON.stringify(['empty-project', 'desktop-project']))
      insert.run('global', 'thread-project-assignments', JSON.stringify({
        'fixture-chat': { projectKind: 'local', projectId: 'desktop-project' },
      }))
      insert.run('other', 'local-projects', JSON.stringify({ private: { name: '其他账户', rootPaths: [] } }))
    } finally {
      db.close()
    }
    const before = await readFile(dbPath)
    const response = await request('/codex-api/workspace-roots-state')
    expect(response.status).toBe(200)
    expect(response.body.data.localProjects).toEqual([
      expect.objectContaining({ id: 'desktop-project', name: '跨设备文件池', serverProjectId: 'native-desktop-project' }),
      expect.objectContaining({ id: 'empty-project', name: '新建项目' }),
    ])
    expect(response.body.data.projectOrder).toEqual(['empty-project', 'desktop-project'])
    expect(response.body.data.threadProjectAssignments).toEqual({ 'fixture-chat': 'desktop-project' })
    expect(await readFile(dbPath)).toEqual(before)

    const registered = (await request('/codex-api/control/register', { label: 'fixture' })).body.data
    const identity = { 'x-codex-client': registered.id, 'x-codex-client-key': registered.key }
    const started = await request('/codex-api/rpc', { method: 'thread/start', params: { projectId: 'desktop-project', cwd: home } }, identity)
    expect(started.body.error).toBeUndefined()
    const rpcAudit = (await readFile(join(home, 'rpc-audit.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line))
    expect(rpcAudit).toContainEqual({ method: 'thread/start', projectId: 'native-desktop-project' })

    const state = (await request('/codex-api/control/state?threadId=fixture-chat', undefined, identity)).body.data
    const owned = (await request('/codex-api/control/claim', { threadId: 'fixture-chat', epoch: state.epoch, version: state.version }, identity)).body.data
    const headers = { ...identity, 'x-codex-control': JSON.stringify(owned.proof) }
    const assigned = await request('/codex-api/thread-project', { threadId: 'fixture-chat', projectId: 'desktop-project' }, headers)
    expect(assigned.status).toBe(200)
    expect(JSON.parse(await readFile(join(home, 'membership.json'), 'utf8'))).toBe('native-desktop-project')
    expect(await readFile(jsonPath, 'utf8')).toBe(legacy)
    const unassigned = await request('/codex-api/thread-project', { threadId: 'fixture-chat', projectId: null }, headers)
    expect(unassigned.status).toBe(200)
    expect(JSON.parse(await readFile(join(home, 'membership.json'), 'utf8'))).toBeNull()
    const updated = (await request('/codex-api/workspace-roots-state')).body.data
    expect(updated.threadProjectAssignments).not.toHaveProperty('fixture-chat')
    expect(updated.projectlessThreadIds).toContain('fixture-chat')

    const renamed = await request('/codex-api/local-project', { type: 'rename', projectId: 'desktop-project', name: '已改名的项目' })
    expect(renamed.status).toBe(200)
    expect((await request('/codex-api/workspace-roots-state')).body.data.localProjects[0].name).toBe('已改名的项目')
    expect(await readFile(jsonPath, 'utf8')).toBe(legacy)
    const updatedDb = new DatabaseSync(dbPath, { readOnly: true })
    try {
      const other = updatedDb.prepare("SELECT value FROM settings WHERE scope = 'other' AND key = 'local-projects'").get()
      expect(other?.value).toBe(JSON.stringify({ private: { name: '其他账户', rootPaths: [] } }))
    } finally {
      updatedDb.close()
    }
  })
  it('ends a missing RPC reply without restarting the executor or resending the request', async () => {
    await request('/codex-api/rpc', { method: 'model/list', params: {} })
    await writeFile(join(home, 'hang-account'), 'fixture')
    const originalTimeout = globalThis.setTimeout
    const timer = vi.spyOn(globalThis, 'setTimeout')
    timer.mockImplementation(((callback: (...args: any[]) => void, ms?: number, ...args: any[]) => originalTimeout(callback, ms === 120000 ? 40 : ms, ...args)) as typeof setTimeout)
    try {
      const result = await request('/codex-api/rpc', { method: 'account/read', params: {} })
      expect(result.status).toBe(200)
      expect(result.body.error.message).toContain('timed out')
      await rm(join(home, 'hang-account'))
      expect((await request('/codex-api/rpc', { method: 'model/list', params: {} })).body.result.data).toHaveLength(1)
      const audit = (await readFile(join(home, 'rpc-audit.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line))
      expect(audit.filter(row => row.method === 'account/read')).toHaveLength(1)
      expect(audit.filter(row => row.args)).toHaveLength(1)
    } finally { timer.mockRestore() }
  })
  it('handles a child spawn error as an RPC error rather than an unhandled process event', async () => {
    process.env.CONNECTION_TEST_SPAWN_ERROR = join(home, 'missing-codex.exe')
    const result = await request('/codex-api/rpc', { method: 'model/list', params: {} })
    expect(result.status).toBe(200)
    expect(result.body.error.message).toMatch(/ENOENT|not found/iu)
  })

  it('rejects removed account and Telegram endpoints without spawning Codex', async () => {
    for(const route of ['/accounts','/accounts/refresh','/accounts/login/start','/accounts/switch','/accounts/remove','/telegram/configure-bot']) {
      expect((await request('/codex-api'+route,{})).status).toBe(410)
    }
    for(const method of ['account/login/start','account/logout','account/login/cancel','logOutChatGpt']) {
      const result=await request('/codex-api/rpc',{method,params:{}})
      expect(result.status).toBe(403); expect(result.body.error).toBe('account_management_disabled')
    }
    await expect(readFile(join(home,'rpc-audit.jsonl'),'utf8')).rejects.toThrow()
    expect(await readFile(join(home,'auth.json'),'utf8')).toBe(originalAuth)
  })
  it('ignores saved third-party choices and uses host Codex auth without rewriting files', async () => {
    for(const provider of ['openrouter','opencode-zen','custom']) {
      const saved=JSON.stringify({enabled:true,provider,model:'third-party-model',apiKey:'fixture-key',customBaseUrl:'http://127.0.0.1:9999/v1'})
      await writeFile(join(home,'webui-custom-providers.json'),saved)
      expect((await request('/codex-api/free-mode/status')).body).toMatchObject({enabled:false,provider:'codex',switchingEnabled:false})
      expect((await request('/codex-api/rpc',{method:'model/list',params:{}})).body.result.data[0].model).toBe('host-model')
      expect((await request('/codex-api/rpc',{method:'account/rateLimits/read',params:{}})).body.result.rateLimits.primary.usedPercent).toBe(10)
      expect(await readFile(join(home,'webui-custom-providers.json'),'utf8')).toBe(saved)
      expect(await readFile(join(home,'auth.json'),'utf8')).toBe(originalAuth)
      expect(await readFile(join(home,'config.toml'),'utf8')).toBe(originalConfig)
    }
    await request('/codex-api/rpc',{method:'account/read',params:{refreshToken:true}})
    const audit=(await readFile(join(home,'rpc-audit.jsonl'),'utf8')).trim().split('\n').map(line=>JSON.parse(line))
    expect(audit.filter(row=>row.args).every(row=>row.args.includes('cli_auth_credentials_store="ephemeral"'))).toBe(true)
    expect(audit.filter(row=>row.method==='account/read').every(row=>row.refreshToken===false)).toBe(true)
    expect(audit.filter(row=>row.method==='account/login/start').every(row=>row.loginType==='chatgptAuthTokens')).toBe(true)
    expect(audit.filter(row=>row.method==='account/login/start')).toHaveLength(1)
    expect(audit.filter(row=>row.args)).toHaveLength(1)
    expect(audit.filter(row=>row.args).every(row=>!row.args.some((arg:string)=>/third-party-model|fixture-key|proxy|openrouter|opencode/.test(arg)))).toBe(true)
    expect(audit.some(row=>row.method==='account/logout')).toBe(false)
  })
  it('rejects stale provider routes before spawning Codex or touching configuration', async () => {
    for(const route of ['/free-mode','/free-mode/custom-provider','/free-mode/custom-key','/free-mode/model','/openrouter-proxy/v1/responses','/zen-proxy/v1/responses','/custom-proxy/v1/responses']) {
      const result=await request('/codex-api'+route,{provider:'openrouter',enable:true,apiKey:'fixture-key'})
      expect(result.status).toBe(410); expect(result.body.error).toBe('provider_switching_disabled')
    }
    await expect(readFile(join(home,'rpc-audit.jsonl'),'utf8')).rejects.toThrow()
    await expect(readFile(join(home,'webui-custom-providers.json'),'utf8')).rejects.toThrow()
    expect(await readFile(join(home,'auth.json'),'utf8')).toBe(originalAuth)
    expect(await readFile(join(home,'config.toml'),'utf8')).toBe(originalConfig)
  })
  it('does not interrupt an active task when a stale client attempts to change provider', async () => {
    await request('/codex-api/rpc',{method:'model/list',params:{}})
    await writeFile(join(home,'busy'),'true')
    const result=await request('/codex-api/free-mode/custom-provider',{provider:'opencode-zen'})
    expect(result.status).toBe(410); expect(result.body.error).toBe('provider_switching_disabled')
    await expect(readFile(join(home,'webui-custom-providers.json'),'utf8')).rejects.toThrow()
    expect(await readFile(join(home,'auth.json'),'utf8')).toBe(originalAuth)
    expect((await request('/codex-api/rpc',{method:'model/list',params:{}})).status).toBe(200)
  })
})
