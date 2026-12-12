#!/usr/bin/env node
/**
 * 引擎下载健壮性回归测试（对应 ZToolsCenter/ZTools#675）。
 *
 * 直接在 vm 沙箱中加载真实的 public/preload/services.js（提供 window / ztools 桩），
 * 取其 services 对象来测 _downloadFile / _extractZip —— 不复制被测逻辑，避免测试与实现脱节。
 *
 * 用本地 HTTP 服务模拟各类故障，覆盖：
 *   1. 正常下载
 *   2. 服务端中途断开（issue #675 根因）：必须报「下载不完整」，不得产出 dest 文件
 *   3. 断点续传：首次中断后二次请求带 Range，拼接结果与全量一致
 *   4. 远端不支持 Range（回 200）：丢弃 .part 从头下，结果正确
 *   5. 候选地址轮换：首个候选失败，自动切到下一个并成功
 *   6. 镜像返回 HTML 错误页：魔数校验拦截
 *   7. 全部候选失败：抛错且不产出 dest
 *   8. 用户取消：reject「下载已取消」且清理 .part
 *   9. _extractZip 对截断 zip：必须抛错（旧实现会静默「成功」）
 *
 * 用法：node scripts/test-download.cjs
 * 退出码：全部通过 0，否则 1。
 */
'use strict'

const http = require('node:http')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const vm = require('node:vm')
const { execFileSync } = require('node:child_process')

const SERVICES_JS = path.join(__dirname, '..', 'public', 'preload', 'services.js')
const WORK = fs.mkdtempSync(path.join(os.tmpdir(), 'f-provider-dltest-'))
const ZIP_MAGIC = Buffer.from([0x50, 0x4b, 0x03, 0x04])

// ─── 被测对象：加载真实 services.js ─────────────────────────────────────────
// 镜像 GitHub Release 的 zip 头（PK\x03\x04 + 任意字节），用于构造测试载荷
function makePayload(size, head) {
  const buf = Buffer.alloc(size, 0x41)
  if (head) Buffer.from(head).copy(buf, 0)
  return buf
}

function loadServices() {
  const sandbox = {
    require: (id) => {
      if (id === 'electron') return {}
      return require(id)
    },
    console,
    Buffer,
    process,
    setTimeout,
    clearTimeout,
    URL,
    __dirname: path.dirname(SERVICES_JS),
    window: {},
    // ztools 桩：只需满足加载期的 registerProvider / onPluginEnter 等注册调用
    ztools: new Proxy({}, {
      get: () => () => {},
      has: () => true
    })
  }
  vm.createContext(sandbox)
  vm.runInContext(fs.readFileSync(SERVICES_JS, 'utf8'), sandbox, { filename: 'services.js' })
  return sandbox.window.services
}

const services = loadServices()

// ─── 测试辅助 ───────────────────────────────────────────────────────────────
let passed = 0
let failed = 0
const failures = []

// 注册并断言一个测试用例；fn 为 async，抛错即视为失败。
async function test(name, fn) {
  try {
    await fn()
    passed++
    console.log(`  ✔ ${name}`)
  } catch (e) {
    failed++
    failures.push({ name, error: e })
    console.log(`  ✘ ${name}\n      ${e && e.stack ? e.stack.split('\n').slice(0, 4).join('\n      ') : e}`)
  }
}

// 断言条件成立，否则抛带上下文的错误。
function assert(cond, msg) {
  if (!cond) throw new Error(msg || 'assertion failed')
}

// 断言 actual === expected。
function assertEqual(actual, expected, label) {
  if (actual !== expected) {
    throw new Error(`${label || 'value'}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
  }
}

// 起一个本地 HTTP 服务；handler(req, res) 自行结束响应。返回 { server, url }。
function serve(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler)
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, url: `http://127.0.0.1:${server.address().port}` })
    })
  })
}

// 关闭本地服务并等待连接排空。
function close(server) {
  return new Promise((resolve) => {
    server.closeAllConnections && server.closeAllConnections()
    server.close(() => resolve())
  })
}

// 构造一个「合法 zip」字节流：仅含 ZIP_MAGIC 头 + 填充，长度精确可控。
function zipLike(size) {
  return makePayload(size, ZIP_MAGIC)
}

// 生成唯一的临时目标路径。
function tmpDest(name) {
  const p = path.join(WORK, name)
  try { fs.unlinkSync(p) } catch (_) {}
  try { fs.unlinkSync(p + '.part') } catch (_) {}
  return p
}

console.log('引擎下载健壮性回归测试\n')

;(async () => {
  // ── 1. 正常下载 ───────────────────────────────────────────────────────────
  await test('1. 正常下载：完整落盘且无残留 .part', async () => {
    const payload = zipLike(300000)
    const reqHeaders = []
    const { server, url } = await serve((req, res) => {
      reqHeaders.push(req.headers)
      res.writeHead(200, { 'content-length': String(payload.length), 'content-type': 'application/octet-stream', etag: '"abc"' })
      res.end(payload)
    })
    try {
      const dest = tmpDest('ok.zip')
      await services._downloadFile(url + '/a.zip', dest, null, undefined, undefined)
      assert(fs.existsSync(dest), 'dest 不存在')
      assert(!fs.existsSync(dest + '.part'), '成功后不应残留 .part')
      assertEqual(fs.readFileSync(dest).length, payload.length, '文件大小')
      assertEqual(fs.readFileSync(dest).equals(payload), true, '内容一致')
    } finally {
      await close(server)
    }
  })

  // ── 2. 中途断开（issue #675 根因）────────────────────────────────────────
  await test('2. 中途断开：报「下载不完整」且不产出 dest（issue #675）', async () => {
    const full = zipLike(400000)
    const { server, url } = await serve((req, res) => {
      res.writeHead(200, { 'content-length': String(full.length), etag: '"abc"' })
      // 只发 40% 后直接销毁 socket，模拟加速镜像中途断流
      res.write(full.subarray(0, 160000))
      setTimeout(() => res.destroy(), 30)
    })
    try {
      const dest = tmpDest('truncated.zip')
      let err = null
      try { await services._downloadFile(url + '/t.zip', dest, null, undefined, undefined) } catch (e) { err = e }
      assert(err, '截断下载必须报错')
      assert(!fs.existsSync(dest), '截断时不得产出 dest 文件')
      assert(/下载不完整|下载中断/.test(err.message), '错误文案应指明不完整/中断，实际: ' + err.message)
    } finally {
      await close(server)
    }
  })

  // ── 3. 断点续传 ───────────────────────────────────────────────────────────
  await test('3. 断点续传：二次请求带 Range 且拼接结果与全量一致', async () => {
    const full = zipLike(500000)
    const seen = []
    let round = 0
    const { server, url } = await serve((req, res) => {
      round++
      const range = req.headers.range
      seen.push({ range, ifRange: req.headers['if-range'] })
      if (round === 1) {
        // 首次：发一半后断开
        res.writeHead(200, { 'content-length': String(full.length), etag: '"v1"' })
        res.write(full.subarray(0, 250000))
        setTimeout(() => res.destroy(), 30)
      } else if (range) {
        // 二次：按 Range 续传
        const m = /^bytes=(\d+)-$/.exec(range)
        const start = m ? parseInt(m[1], 10) : 0
        res.writeHead(206, {
          'content-range': `bytes ${start}-${full.length - 1}/${full.length}`,
          'content-length': String(full.length - start),
          etag: '"v1"'
        })
        res.end(full.subarray(start))
      } else {
        res.writeHead(200, { 'content-length': String(full.length) })
        res.end(full)
      }
    })
    try {
      const dest = tmpDest('resume.zip')
      // 第一次：会中断并报错，但留下 .part
      let err1 = null
      try { await services._downloadFile(url + '/r.zip', dest, null, undefined, undefined) } catch (e) { err1 = e }
      assert(err1, '首次应失败')
      assert(fs.existsSync(dest + '.part'), '首次失败后应保留 .part 供续传')
      assertEqual(fs.statSync(dest + '.part').size, 250000, '.part 大小应为已收字节数')
      // 第二次：从断点续传完成
      await services._downloadFile(url + '/r.zip', dest, null, undefined, undefined)
      assert(fs.existsSync(dest), '续传后 dest 应存在')
      assertEqual(fs.readFileSync(dest).length, full.length, '续传结果大小')
      assertEqual(fs.readFileSync(dest).equals(full), true, '续传结果内容应与全量一致')
      const r2 = seen[1]
      assert(r2 && r2.range === 'bytes=250000-', '二次请求应带正确的 Range，实际: ' + JSON.stringify(r2))
      assert(r2 && r2.ifRange === '"v1"', '二次请求应带 If-Range，实际: ' + JSON.stringify(r2))
    } finally {
      await close(server)
    }
  })

  // ── 4. 服务端不支持 Range ─────────────────────────────────────────────────
  await test('4. 服务端不支持 Range（回 200）：丢弃 .part 从头下，结果正确', async () => {
    const full = zipLike(200000)
    const { server, url } = await serve((req, res) => {
      // 忽略 Range，永远回 200 全量
      res.writeHead(200, { 'content-length': String(full.length) })
      res.end(full)
    })
    try {
      const dest = tmpDest('noRange.zip')
      // 预置一个「脏」的 .part，模拟上次中断的残留
      fs.writeFileSync(dest + '.part', Buffer.alloc(50000, 0x42))
      await services._downloadFile(url + '/n.zip', dest, null, undefined, undefined)
      assert(fs.existsSync(dest), 'dest 应存在')
      assertEqual(fs.readFileSync(dest).equals(full), true, '不支持 Range 时应得到完整正确的全量')
    } finally {
      await close(server)
    }
  })

  // ── 5. 候选轮换 ───────────────────────────────────────────────────────────
  await test('5. 候选轮换：首个候选失败，自动切到下一个并成功', async () => {
    const full = zipLike(150000)
    let hits = 0
    const bad = await serve((req, res) => { res.writeHead(500); res.end() })
    const good = await serve((req, res) => {
      hits++
      res.writeHead(200, { 'content-length': String(full.length) })
      res.end(full)
    })
    try {
      const dest = tmpDest('failover.zip')
      await services._downloadFile([bad.url + '/x.zip', good.url + '/x.zip'], dest, null, undefined, undefined)
      assert(fs.existsSync(dest), '轮换后应成功产出 dest')
      assertEqual(hits, 1, '应只请求一次好节点')
    } finally {
      await close(bad.server)
      await close(good.server)
    }
  })

  // ── 6. 镜像返回 HTML 错误页 ──────────────────────────────────────────────
  await test('6. 镜像返回 HTML 错误页：魔数校验拦截', async () => {
    const html = Buffer.from('<html><body>502 Bad Gateway</body></html>')
    const { server, url } = await serve((req, res) => {
      res.writeHead(200, { 'content-length': String(html.length) })
      res.end(html)
    })
    try {
      const dest = tmpDest('html.zip')
      let err = null
      try { await services._downloadFile(url + '/h.zip', dest, null, undefined, undefined) } catch (e) { err = e }
      assert(err, '应报错')
      assert(/不是有效的 zip/.test(err.message), '应提示不是有效 zip，实际: ' + err.message)
      assert(!fs.existsSync(dest), '不得产出 dest')
      assert(!fs.existsSync(dest + '.part'), '坏内容的 .part 应被清理')
    } finally {
      await close(server)
    }
  })

  // ── 7. 全部候选失败 ───────────────────────────────────────────────────────
  await test('7. 全部候选失败：抛错且不产出 dest', async () => {
    const bad = await serve((req, res) => { res.writeHead(500); res.end() })
    try {
      const dest = tmpDest('allfail.zip')
      let err = null
      try {
        await services._downloadFile([bad.url + '/1.zip', bad.url + '/2.zip'], dest, null, undefined, undefined)
      } catch (e) { err = e }
      assert(err, '应抛错')
      assert(/HTTP 500/.test(err.message), '应保留最后一次的错误，实际: ' + err.message)
      assert(!fs.existsSync(dest), '不得产出 dest')
    } finally {
      await close(bad.server)
    }
  })

  // ── 8. 用户取消 ───────────────────────────────────────────────────────────
  await test('8. 用户取消：reject「下载已取消」并清理 .part', async () => {
    const full = zipLike(8000000)
    const { server, url } = await serve((req, res) => {
      res.writeHead(200, { 'content-length': String(full.length) })
      // 慢速发送，给取消留出时间窗
      let sent = 0
      const push = () => {
        if (sent >= full.length) { res.end(); return }
        const n = Math.min(65536, full.length - sent)
        sent += n
        res.write(full.subarray(sent - n, sent))
        setTimeout(push, 5)
      }
      push()
    })
    try {
      const dest = tmpDest('cancel.zip')
      const signal = { aborted: false }
      const p = services._downloadFile(url + '/c.zip', dest, null, undefined, signal)
      setTimeout(() => { signal.aborted = true; try { signal.req && signal.req.destroy() } catch (_) {} }, 60)
      let err = null
      try { await p } catch (e) { err = e }
      assert(err, '取消应 reject')
      assertEqual(err.message, '下载已取消', '取消文案')
      assert(!fs.existsSync(dest), '取消后不得产出 dest')
      assert(!fs.existsSync(dest + '.part'), '取消后应清理 .part')
    } finally {
      await close(server)
    }
  })

  // ── 9. _extractZip 对截断 zip ────────────────────────────────────────────
  await test('9. _extractZip：截断 zip 必须抛错（旧实现会静默成功）', async () => {
    // 构造一个真实合法的 zip，再截断，复现 issue 现场
    const src = path.join(WORK, 'zip-src')
    const realZip = path.join(WORK, 'real.zip')
    fs.mkdirSync(path.join(src, 'native', 'build'), { recursive: true })
    fs.writeFileSync(path.join(src, 'native', 'index.js'), 'console.log(1)')
    fs.writeFileSync(path.join(src, 'native', 'build', 'a.bin'), Buffer.alloc(200000, 7))
    if (process.platform === 'win32') {
      // 用系统 Compress-Archive 生成真实 zip 作为测试输入（仅构造数据，不涉及被测代码）
      const ps = `Compress-Archive -Path '${src.replace(/'/g, "''")}\\native' -DestinationPath '${realZip.replace(/'/g, "''")}' -Force`
      execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { stdio: 'pipe' })
    } else {
      execFileSync('zip', ['-r', '-q', realZip, 'native'], { cwd: src, stdio: 'pipe' })
    }
    const full = fs.readFileSync(realZip)
    const trunc = full.subarray(0, Math.floor(full.length * 0.6))
    const truncZip = path.join(WORK, 'trunc.zip')
    fs.writeFileSync(truncZip, trunc)
    const dest = path.join(WORK, 'extract-target')
    try { fs.rmSync(dest, { recursive: true, force: true }) } catch (_) {}
    let err = null
    try { services._extractZip(truncZip, dest) } catch (e) { err = e }
    assert(err, '截断 zip 必须报错')
    assert(/解压失败/.test(err.message), '应提示解压失败，实际: ' + err.message)
    // 对照：同一个合法 zip 必须能正常解压出 native/（验证 tar 方案本身可用）
    const destOk = path.join(WORK, 'extract-ok')
    try { fs.rmSync(destOk, { recursive: true, force: true }) } catch (_) {}
    services._extractZip(realZip, destOk)
    assert(fs.existsSync(path.join(destOk, 'native', 'index.js')), '合法 zip 应解压出 native/index.js')
  })

  // ── 汇总 ──────────────────────────────────────────────────────────────────
  console.log(`\n${passed} passed, ${failed} failed`)
  try { fs.rmSync(WORK, { recursive: true, force: true }) } catch (_) {}
  process.exit(failed ? 1 : 0)
})().catch((e) => {
  console.error('测试执行异常:', e)
  process.exit(1)
})
