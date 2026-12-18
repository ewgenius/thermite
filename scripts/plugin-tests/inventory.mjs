// Shard cases, not files: a program and its optional update always travel together.
import assert from "node:assert/strict"
import { readdirSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

export const root = fileURLToPath(new URL("../../", import.meta.url))

// The hand-written suites and the minimum number of generated programs checked in.
const suites = {
  aws: [["aws", ["reads"], 100]],
  cloudflare: [
    ["cloudflare", ["adopt", "bindings", "database", "domain", "records", "redirects", "route", "settings", "tags", "tunnel", "zone"], 368],
  ],
  rest: [
    ["build", ["site"], 0],
    ["command", ["commands"], 0],
    ["file", ["files"], 0],
    ["http", ["hooks"], 0],
    ["random", ["values"], 0],
    ["github", ["named", "repository"], 51],
    ["latitude", ["reads"], 29],
  ],
}

export function inventory(provider) {
  assert(Object.hasOwn(suites, provider), "expected --provider aws|cloudflare|rest")
  const full = []
  const quick = []
  for (const [plugin, own, minimum] of suites[provider]) {
    const files = new Set(readdirSync(join(root, "plugins", plugin, "tests")).sort())
    const names = []
    for (const file of files) {
      if (file.endsWith(".update.js")) {
        assert(files.has(file.replace(/\.update\.js$/, ".js")), `${plugin}: orphan update ${file}`)
      } else if (file.endsWith(".js") && file !== "fake.js") {
        names.push(file.slice(0, -3))
      }
    }
    assert.deepEqual(names.filter(name => !name.includes(".")), own, `${plugin}: check the hand-written suite`)
    assert(names.length >= own.length + minimum, `${plugin}: missing factory cases`)
    for (const name of names) {
      const update = files.has(`${name}.update.js`)
      const generated = name.includes(".")
      if (!generated && plugin !== "latitude" && plugin !== "aws") {
        assert(update, `${plugin}/${name}: missing update`)
      }
      // AWS runs every check, even for generated types. Other factories run the lifecycle alone.
      const lifecycle = generated && plugin !== "aws"
      const group = lifecycle ? quick : full
      group.push({ plugin, name, update, quick: lifecycle })
    }
  }
  return [...full, ...quick]
}

export function select(cases, shard) {
  assert(/^[1-9]\d*\/[1-9]\d*$/.test(shard), "expected --shard i/n (one-based)")
  const [part, total] = shard.split("/").map(Number)
  assert(part <= total && total <= cases.length, `invalid shard ${shard} for ${cases.length} cases`)
  return cases.filter((_, i) => i % total === part - 1)
}

// Bound the scratch and lifetime of each worker. Keep full checks in smaller batches.
export function batches(cases) {
  const groups = []
  for (const item of cases) {
    const last = groups.at(-1)
    if (!last || last[0].plugin !== item.plugin || last[0].quick !== item.quick || last.length >= (item.quick ? 16 : 3)) {
      groups.push([item])
    } else {
      last.push(item)
    }
  }
  return groups
}
