// AGH 社区插件：战役记忆（agh-campaign-memory）。
//
// 源包是上游宿主的「九模式跨会话战役记忆」宿主插件：模型侧写/检索/全文/清单/删除五个工具，
// 装配期把本模式本工作区高频记忆注入上下文（标记化召回块），外加 loopback Web 标签页。
// AGH 宿主只向插件暴露 tools/skills/hooks/... 等插件面，没有 webServer 路由面与 systemPrompt
// 装配注入面，因此本插件：
//   1) 保留模型侧全部记忆工具（写入 / 检索 / 全文 / 清单 / 删除），语义与源包一致；
//   2) 把召回块做成纯函数 + campaign_memory_recall 工具——装配期无法注入时，由会话开场
//      调用一次取回标记块（<agh-campaign-memory>），效果等价于源包的装配注入；
//   3) 源包 Web 标签页的浏览/检索/治理语义落在 SKILL.md 的过程纪律里（模型在会话内执行）。
//
// 存储：<AGH_HOME>/campaign-memory/memory.db（SQLite，node:sqlite），按模式作用域跨会话长期资产。

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { Type } from './lib/typebox.mjs'
import {
  openStore, writeMemory, searchMemories, topForInjection, listMemories, getMemory,
  removeMemory, statsMemories, purgeExpired, MEMORY_KINDS,
} from './lib/store.js'

export const MODE_IDS = ['redteam', 'pentest', 'code-audit', 'binary-analysis', 'attack-defense', 'av-evasion', 'incident-response', 'cloud-security', 'ctf-solver', 'asset-mapping']
export const MODE_LABELS = {
  redteam: '安全研究员',
  pentest: '渗透测试',
  'code-audit': '代码审计',
  'binary-analysis': '二进制分析',
  'attack-defense': '攻防评估',
  'av-evasion': '免杀对抗',
  'incident-response': '应急溯源',
  'cloud-security': '云安全攻防',
  'ctf-solver': 'CTF 解题',
  'asset-mapping': '资产测绘',
}

const KIND_LABELS = { tactic: '战术打法', fingerprint: '目标指纹', tooling: '工具可用性', lesson: '教训', detect: '检测指纹' }
export function kindLabel(kind) { return KIND_LABELS[kind] || '战术打法' }

const INJECT_TAG = 'agh-campaign-memory'
const INJECT_BUDGET = 700

/** AGH 状态根：AGH_HOME 优先（部署 homedir 可能与 AGH_HOME 不一致）。 */
export function aghHome() {
  return process.env.AGH_HOME || path.join(os.homedir(), '.agh')
}

export function dbPath() {
  return process.env.AGH_CAMPAIGN_MEMORY_DB || path.join(aghHome(), 'campaign-memory', 'memory.db')
}

let store
function theStore() {
  if (store === undefined) store = openStore(dbPath())
  return store
}

const text = (t, isError = false) => (isError ? { content: [{ type: 'text', text: t }], isError: true } : { content: [{ type: 'text', text: t }] })

/** 工作区标识：name=目录 basename（展示与旧库兼容），key=basename@全路径哈希 8 位（隔离键——
 *  同名目录不串场、移动/改名目录=新 key 干净开局，旧记忆仍可跨工作区检索找回）。 */
function workspaceOf(exec, explicit) {
  if (typeof explicit === 'string' && explicit.trim()) {
    const ws = explicit.trim().slice(0, 60)
    return { name: ws, key: ws }
  }
  const cwd = exec?.agent?.session?.header?.cwd ?? exec?.agent?.ctx?.cwd ?? exec?.cwd ?? process.cwd()
  if (typeof cwd !== 'string' || !cwd) return { name: '', key: '' }
  const base = path.basename(cwd).slice(0, 60)
  return { name: base, key: base + '@' + crypto.createHash('sha256').update(cwd).digest('hex').slice(0, 8) }
}

/** 模式判定：显式 mode 实参 → 会话预设（命中时）→ 缺省 redteam。 */
function modeOf(ctx, exec, args) {
  const explicit = String(args?.mode ?? '').trim()
  if (explicit) {
    if (!MODE_IDS.includes(explicit)) throw new Error(`未知模式 ${explicit}（合法：${MODE_IDS.join('、')}）`)
    return explicit
  }
  const cands = []
  try { cands.push(exec?.agent?.session?.header?.agentPreset, exec?.agent?.ctx?.agentPreset, ctx?.agentPreset) } catch { /* 组合未就绪 */ }
  for (const c of cands) {
    const id = String(c ?? '').trim()
    if (MODE_IDS.includes(id)) return id
  }
  return 'redteam'
}

function sessionIdOf(exec) {
  const id = exec?.agent?.session?.id ?? exec?.session?.id ?? exec?.sessionId ?? process.env.AGH_SESSION_ID
  const s = id === undefined || id === null ? '' : String(id).trim()
  return s || 'default'
}

//#region 召回注入块（纯函数，供测试）

/** 装配期召回块：标记化（压缩后可识别）、预算内（超限先减记忆行——数据让位，指引行最后丢；
 *  n 属性随实留行数重建）。确定性：同库状态同文。 */
export function buildMemoryBlock(mode, workspace, rows) {
  if (!rows || rows.length === 0) return ''
  const close = `</${INJECT_TAG}>`
  const guide = '沉淀/检索：有效打法即时 campaign_memory_write 记忆（正文原样入库不脱敏——凭据可入库或只写指位指向本地凭据库）；开战/接案或换目标类型先 campaign_memory_search 检索。'
  const build = (kept) => {
    const kinds = [...new Set(kept.map((r) => r.targetKind).filter(Boolean))]
    const topicLine = kinds.length > 1 ? `本工作区记忆含多目标（${kinds.slice(0, 4).join('/')}${kinds.length > 4 ? ' 等' : ''}）——适用性按目标自判，检索可加 target_kind 过滤。` : ''
    return [
      `<${INJECT_TAG} mode="${mode}" workspace="${workspace}" n="${kept.length}">`,
      '本工作区战役记忆（历史战役沉淀；适用性自判——目标环境可能已变化）：',
      ...kept.map((r, i) => `${i + 1}. [${kindLabel(r.kind)}${r.targetKind ? '·' + r.targetKind : ''}] ${r.title}——${String(r.content).split('\n')[0].slice(0, 160)}`),
      ...(topicLine ? [topicLine] : []),
      guide,
    ].join('\n') + '\n' + close
  }
  let kept = rows.slice()
  let out = build(kept)
  while (kept.length > 0 && out.length > INJECT_BUDGET) {
    kept = kept.slice(0, -1)
    out = build(kept)
  }
  if (out.length > INJECT_BUDGET) {
    const tail = '…\n' + close
    out = out.slice(0, INJECT_BUDGET - tail.length) + tail
  }
  return out
}

//#endregion

//#region 工具参数 schema（TypeBox）

const ModeParam = Type.Optional(Type.String({ description: `模式（可选，缺省取会话预设；合法：${MODE_IDS.join('/')}）` }))

const WriteParams = Type.Object({
  title: Type.String({ description: '一句话标题（如：XX 框架后台默认凭据直连）；同题同 target_kind 即刷新而非新增（跨平台同名题不互覆）' }),
  content: Type.String({ description: '打法/事实正文（怎么做的、命中条件、关键参数；原样入库不做脱敏——凭据/密钥也原样存储）' }),
  kind: Type.String({ description: '记忆类别：tactic 战术打法 / fingerprint 目标指纹 / tooling 工具可用性 / lesson 教训 / detect 检测指纹' }),
  tags: Type.Optional(Type.String({ description: '检索标签（逗号分隔，如：java,后台,弱口令）' })),
  target_kind: Type.Optional(Type.String({ description: '适用目标形态（web/api/域环境/家族名/案件号等，召回过滤用）' })),
  expires_days: Type.Optional(Type.Number({ description: '有效期天数（省略时 detect=30 天、fingerprint=180 天，其余永久）' })),
  mode: ModeParam,
  workspace: Type.Optional(Type.String({ description: '工作区名（可选，缺省取会话 cwd 目录名）' })),
})

const SearchParams = Type.Object({
  query: Type.String({ description: '关键词（标题/正文/标签匹配，如：XX 云台 弱口令）' }),
  kind: Type.Optional(Type.String({ description: '限定类别（可选）' })),
  target_kind: Type.Optional(Type.String({ description: '限定目标形态（可选）' })),
  limit: Type.Optional(Type.Number({ description: '返回条数（默认 8，上限 20）' })),
  mode: ModeParam,
})

const GetParams = Type.Object({
  id: Type.String({ description: '记忆 id（cm- 开头）' }),
  account: Type.Optional(Type.Boolean({ description: '是否计入热度（默认 true；纯浏览可设 false）' })),
  mode: ModeParam,
})

const ListParams = Type.Object({
  kind: Type.Optional(Type.String({ description: '限定类别（可选）' })),
  includeExpired: Type.Optional(Type.Boolean({ description: '是否包含已过期记忆（默认 false）' })),
  limit: Type.Optional(Type.Number({ description: '返回条数（默认 50，上限 200）' })),
  mode: ModeParam,
})

const RemoveParams = Type.Object({
  id: Type.String({ description: '记忆 id（cm- 开头）' }),
  mode: ModeParam,
})

const RecallParams = Type.Object({
  top: Type.Optional(Type.Number({ description: '注入条数（默认 3，上限 5）' })),
  mode: ModeParam,
})

const StatsParams = Type.Object({
  purge: Type.Optional(Type.Boolean({ description: '同时清理过期检测指纹（默认 false）' })),
  mode: ModeParam,
})

const meta = (isReadOnly, isDestructive, isConcurrencySafe) => ({ isReadOnly, isDestructive, isConcurrencySafe, isOpenWorld: false })

//#endregion

export const name = 'agh-campaign-memory'
export const inject = ['tools', 'skills']

export function apply(ctx) {
  //#region 模型工具
  ctx.tools.register({
    name: 'campaign_memory_write',
    description: '把本次战役中验证有效的打法/目标指纹/工具可用性/教训/检测指纹沉淀为战役记忆（跨会话长期复用）。存储原文不做脱敏——内网地址/指纹细节/凭据均原样入库（记忆库是本地库）；已有独立凭据库时也可只写指位。正文建议四段结构：命中条件/打法步骤/关键参数/验证结果；超 4000 字符会显式截断并返回 truncated 提示。同模式同工作区同题（同 target_kind）写入=刷新既有记忆（正文与时效更新、热度保留、不产生重复），刷新带回执（原正文字数+开头预览）。detect 默认 30 天过期并清理，fingerprint 默认 180 天（到期退出自动召回、检索仍可命中带过期标记、同题重写即刷新），其余默认永久。同模式同工作区上限 400 条，超限按热度×半衰冷淘汰并归档可恢复。',
    parameters: WriteParams,
    meta: meta(false, false, false),
    execute(args, exec) {
      try {
        const mode = modeOf(ctx, exec, args)
        const ws = workspaceOf(exec, args.workspace)
        const m = writeMemory(theStore(), {
          mode, kind: args.kind, title: args.title, content: args.content, tags: args.tags,
          target_kind: args.target_kind, expires_days: args.expires_days,
          source_session: sessionIdOf(exec), workspace: ws.name, workspace_key: ws.key,
        })
        const receipt = m.refreshed && m.prev ? `（原正文 ${m.prev.chars} 字符→${m.chars} 字符，原开头是「${m.prev.preview}…」——非同题勿合并）` : ''
        return text(`记忆已${m.refreshed ? '刷新' : '沉淀'}：${m.id}${m.expires_at ? '（' + m.expires_at + ' 过期）' : ''}${receipt}${m.truncated ? '（正文超 4000 字符已截断——建议精简或同题拆卡）' : ''}${m.evicted ? `（本工作区超上限，冷淘汰 ${m.evicted} 条，已归档可恢复）` : ''}`)
      } catch (e) {
        return text(`沉淀失败：${e?.message ?? String(e)}`, true)
      }
    },
  })

  ctx.tools.register({
    name: 'campaign_memory_search',
    description: '检索本模式战役记忆（开战或换目标类型时先查——历史打法可能直接给出可复用路径）。多关键词空格分词（任一命中即召回，词法更贴者排前）；检索走 FTS5 trigram，短词 LIKE 补位，FTS 不可用回落整串 LIKE。按 bm25×热度混排（使用频次×30 天时间衰减，久未读取自然让位）；命中不记账，campaign_memory_get 读全文即记账并复活热度。跨工作区可命中，行内带 workspace 来源标注；已过期目标指纹仍可命中（带过期标记）。行内为命中窗摘录，全文经 campaign_memory_get 按需读取。',
    parameters: SearchParams,
    meta: meta(true, false, true),
    execute(args, exec) {
      try {
        const mode = modeOf(ctx, exec, args)
        const rows = searchMemories(theStore(), { mode, query: args.query, kind: args.kind, target_kind: args.target_kind, limit: args.limit })
        if (rows.length === 0) return text('命中 0 条战役记忆（该方向暂无历史沉淀）')
        const lines = rows.map((r, i) => `${i + 1}. ${r.id} [${kindLabel(r.kind)}${r.targetKind ? '·' + r.targetKind : ''}${r.expired ? '·已过期' : ''}] ${r.title}${r.workspace ? `（workspace=${r.workspace}）` : ''}\n   ${String(r.content).replace(/\n/g, ' ')}`)
        return text(`命中 ${rows.length} 条战役记忆（全文用 campaign_memory_get 读取）：\n${lines.join('\n')}`)
      } catch (e) {
        return text(`检索失败：${e?.message ?? String(e)}`, true)
      }
    },
  })

  ctx.tools.register({
    name: 'campaign_memory_get',
    description: '读取一条战役记忆全文（检索/list 返回的是正文预览，需要完整打法细节时按 id 取全文）。读取即计入热度（usage/last_used 刷新）——驱动自动召回排序，被采用的历史打法读完即复活。',
    parameters: GetParams,
    meta: meta(false, false, false),
    execute(args, exec) {
      try {
        const m = getMemory(theStore(), args.id, { account: args.account !== false })
        if (!m) return text(`读取失败：记忆不存在：${args.id}`, true)
        return text(`记忆全文：${m.title}\n[${kindLabel(m.kind)}${m.targetKind ? '·' + m.targetKind : ''}${m.expired ? '·已过期' : ''}] id=${m.id} workspace=${m.workspace || '-'} usage=${m.usageCount} ${m.expires_at ? `过期于 ${m.expires_at}` : ''}\n${m.content}`)
      } catch (e) {
        return text(`读取失败：${e?.message ?? String(e)}`, true)
      }
    },
  })

  ctx.tools.register({
    name: 'campaign_memory_list',
    description: '列出本模式当前有效战役记忆（收口复盘与记忆治理用；按热度排序取前列——默认 50 条、上限 200，需要更多用检索收窄）。includeExpired 可查看已过期视图（fingerprint 到期不删）。',
    parameters: ListParams,
    meta: meta(true, false, true),
    execute(args, exec) {
      try {
        const mode = modeOf(ctx, exec, args)
        const rows = listMemories(theStore(), { mode, kind: args.kind, includeExpired: !!args.includeExpired, limit: args.limit })
        if (rows.length === 0) return text(`本模式（${mode}）暂无有效战役记忆`)
        const lines = rows.map((r, i) => `${i + 1}. ${r.id} [${kindLabel(r.kind)}${r.targetKind ? '·' + r.targetKind : ''}${r.expired ? '·已过期' : ''}] ${r.title}`)
        return text(`本模式（${mode}）战役记忆 ${rows.length} 条：\n${lines.join('\n')}`)
      } catch (e) {
        return text(`读取失败：${e?.message ?? String(e)}`, true)
      }
    },
  })

  ctx.tools.register({
    name: 'campaign_memory_remove',
    description: '删除一条战役记忆（过时/失效/错误的记忆及时清除，保持记忆库可信）。',
    parameters: RemoveParams,
    meta: meta(false, true, false),
    execute(args) {
      try {
        const r = removeMemory(theStore(), args.id)
        return text(`记忆已删除：${r.removed}`)
      } catch (e) {
        return text(`删除失败：${e?.message ?? String(e)}`, true)
      }
    },
  })

  ctx.tools.register({
    name: 'campaign_memory_recall',
    description: '取回本模式本工作区的高频战役记忆召回块（标记化 <agh-campaign-memory> 文本，预算是 700 字符）。会话开场或换目标时调用一次并把返回块视为历史战役沉淀：块内条目是过去验证过的打法线索，适用性自判（目标环境可能已变化）。本工作区无记忆时返回空提示——新工作区干净开局，跨工作区经验用 campaign_memory_search 显式检索。',
    parameters: RecallParams,
    meta: meta(true, false, true),
    execute(args, exec) {
      try {
        const mode = modeOf(ctx, exec, args)
        const ws = workspaceOf(exec)
        const n = Math.min(Math.max(Number(args.top) || 3, 1), 5)
        const block = buildMemoryBlock(mode, ws.name, topForInjection(theStore(), mode, ws.name, n, ws.key))
        if (!block) return text(`本工作区（${ws.name || '未命名'}）模式 ${mode} 暂无可用战役记忆——新工作区干净开局；跨工作区经验用 campaign_memory_search 显式检索。`)
        return text(block)
      } catch (e) {
        return text(`取回召回块失败：${e?.message ?? String(e)}`, true)
      }
    },
  })

  ctx.tools.register({
    name: 'campaign_memory_stats',
    description: '查看本模式记忆库概况（总数 / 分类计数 / 过期数），可选清理过期检测指纹（只清 detect，其余到期记忆保留资产）。',
    parameters: StatsParams,
    meta: meta(false, false, false),
    execute(args, exec) {
      try {
        const mode = modeOf(ctx, exec, args)
        const st = theStore()
        const s = statsMemories(st, mode)
        const purged = args.purge ? purgeExpired(st).purged : 0
        const byKind = MEMORY_KINDS.map((k) => `${kindLabel(k)}=${s.byKind[k] ?? 0}`).join('、')
        return text(`模式 ${mode} 记忆库：总计 ${s.total} 条（${byKind}），已过期 ${s.expired} 条${args.purge ? `，本次清理过期检测指纹 ${purged} 条` : ''}。库文件：${dbPath()}`)
      } catch (e) {
        return text(`读取失败：${e?.message ?? String(e)}`, true)
      }
    },
  })
  //#endregion

  //#region 技能（方法论与治理纪律）
  const body = fs.readFileSync(new URL('./SKILL.md', import.meta.url), 'utf8')
  ctx.skills.register({
    name: 'campaign-memory',
    description: '战役记忆方法论：随战沉淀（tactic/fingerprint/tooling/lesson/detect）、开场召回、检索/全文/治理纪律与时效、冷淘汰规则。',
    body,
  })
  //#endregion
}

export const main = { name, inject, apply }
export { MEMORY_KINDS, openStore, buildMemoryBlock as recallBlock }
export default main
