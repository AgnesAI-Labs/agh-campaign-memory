// agh-campaign-memory —— 包内自带的 TypeBox 同形 schema 构造器。
//
// 为什么自带：AGH 宿主按 TypeBox.Kind 识别工具参数 schema，并用 TypeBox 的 Value.Check
// 校验实参；TypeBox 若作为裸依赖 `import { Type } from '@sinclair/typebox'`，插件包内必须
// 同时分发 node_modules 才能在宿主之外被加载（工厂从临时 cwd 动态 import 入口文件），否则
// 任何独立加载入口都会 ENOENT。这里用 TypeBox 自己的 `Symbol.for('TypeBox.Kind')` 全局符号
// 直接产出同形 schema 对象，零裸依赖。
//
// 关键同形约束（此前 L2 失败的根因）：Type.Optional 只给子 schema 打
// `Symbol.for('TypeBox.Optional')` 标记，绝不改写它的 Kind——Kind 只能是 TypeBox 认识的
// 类型名（Object/String/Number/Integer/Boolean/Array）。若把 Kind 改成 'Optional'，宿主
// Value.Check 遇到未知类型会抛错，模型侧工具调用即报 `schema could not be interpreted`，
// 并被宿主判定为参数非法而禁用工具。Kind 也必须是可枚举属性，宿主复制/序列化 schema 时不丢。

/** TypeBox 的 Kind 符号：全局注册表共享，宿主据此识别 schema。 */
export const Kind = Symbol.for('TypeBox.Kind')
/** TypeBox 的可选标记符号（`Type.Optional` 写入）；Object 构造时据此推导 required。 */
export const OptionalKind = Symbol.for('TypeBox.Optional')

function withKind(kind, schema) {
  Object.defineProperty(schema, Kind, { value: kind, enumerable: true, writable: true, configurable: true })
  return schema
}

export const Type = {
  Object(properties = {}, options = {}) {
    const required = Object.entries(properties)
      .filter(([, value]) => value?.[OptionalKind] !== 'Optional')
      .map(([key]) => key)
    return withKind('Object', {
      type: 'object',
      ...options,
      properties,
      ...(required.length > 0 ? { required } : {}),
    })
  },
  String(options = {}) {
    return withKind('String', { type: 'string', ...options })
  },
  Number(options = {}) {
    return withKind('Number', { type: 'number', ...options })
  },
  Integer(options = {}) {
    return withKind('Integer', { type: 'integer', ...options })
  },
  Boolean(options = {}) {
    return withKind('Boolean', { type: 'boolean', ...options })
  },
  Array(items, options = {}) {
    return withKind('Array', { type: 'array', items, ...options })
  },
  /** 可选标记：保留子 schema 自身的 Kind，只追加 Optional 符号（与 TypeBox 行为一致）。 */
  Optional(schema) {
    const copy = { ...schema }
    for (const sym of Object.getOwnPropertySymbols(schema)) {
      Object.defineProperty(copy, sym, { value: schema[sym], enumerable: false, configurable: true })
    }
    return Object.defineProperty(copy, OptionalKind, {
      value: 'Optional',
      enumerable: false,
      writable: true,
      configurable: true,
    })
  },
}

export default Type
