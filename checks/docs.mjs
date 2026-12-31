import { readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
const docs = ['README.md', 'AGENTS.md', ...readdirSync('docs').filter(x => x.endsWith('.md')).map(x => join('docs', x))]
for (const role of ['implement', 'verify', 'audit', 'review']) {
  const file = `.agents/skills/momo-${role}/SKILL.md`
  const body = readFileSync(file, 'utf8')
  if (!body.startsWith(`---\nname: momo-${role}\ndescription: `) || !body.includes('\n---\n')) throw Error(file)
  docs.push(file)
}
let links = 0
for (const file of docs) {
  const body = readFileSync(file, 'utf8')
  for (const [, target] of body.matchAll(/\]\(([^)]+)\)/g)) {
    if (/^https?:/.test(target)) continue
    const path = resolve(dirname(file), decodeURIComponent(target.split('#')[0]))
    if (!statSync(path).isFile()) throw Error(`${file} -> ${target}`)
    links++
  }
}
console.log(docs.length, 'documents,', links, 'local links, four workflows checked')
