import { parseArgs } from 'node:util'

/** 값이 빠졌거나 모르는 옵션이면 파일을 쓰기 전에 사용 오류(2)로 끝낸다. */
export function readOptions(command, required, optional = []) {
  try {
    const { values } = parseArgs({ options: Object.fromEntries([...required, ...optional].map((name) => [name, { type: 'string' }])) })
    for (const name of required) if (!values[name]) throw new Error(`--${name} 필요`)
    return values
  } catch (error) {
    console.error(`${command}: ${error.message}`)
    process.exit(2)
  }
}
