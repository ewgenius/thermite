// Workers: a script, its address on workers.dev, a route of a zone to it, and a hostname of its own.

import { coded, typed } from "./api.js"
import { camel, declaredBy, equal, like, plain, rekey, snake } from "./shape.js"
import { BINDING_KINDS, FIELDS } from "./spec.js"
import { inZone, zoneOf, zoneParts } from "./zones.js"

const SCRIPT = "cloudflare.workers.Script"

// 10021 is what the API answers for a script it can't run: a syntax error, a module that isn't there, a startup
// that takes too long.
const SCRIPT_CODES = { 10021: "cloudflare.workers.ScriptInvalid" }
// 10020: the zone already has a route with this pattern.
const ROUTE_CODES = { 10020: "cloudflare.workers.RouteExists" }
// 100117: the hostname has DNS records that the Worker's domain would have to replace.
const DOMAIN_CODES = { 100117: "cloudflare.workers.HostnameInUse" }

// What kind of module a file is, by its extension: the content type its part of the upload has.
const MODULE_TYPES = {
  js: "application/javascript+module",
  mjs: "application/javascript+module",
  cjs: "application/javascript",
  py: "text/x-python",
  wasm: "application/wasm",
  txt: "text/plain",
  html: "text/plain",
  sql: "text/plain",
  bin: "application/octet-stream",
}

// The bindings whose values are secrets. Cloudflare keeps them across uploads.
const SECRET_KINDS = ["secret_text", "secret_key"]

const scriptPath = (api, name) => api.inAccount("/workers/scripts/" + encodeURIComponent(name))

function moduleType(name) {
  const type = MODULE_TYPES[name.slice(name.lastIndexOf(".") + 1).toLowerCase()]
  if (type === undefined) {
    throw typed(
      "cloudflare.workers.ScriptInvalid",
      "the Worker's code holds " + name + ", and the plugin knows no module type for that extension (it knows " +
        Object.keys(MODULE_TYPES).join(", ") + "). Point code at the Worker's built modules and nothing else",
    )
  }
  return type
}

// A Worker's modules: the one module whose text the program gives, or the file or the folder its asset names.
async function modulesOf(props) {
  if (props.content !== undefined) {
    const main = props.main ?? "index.js"
    return { main, modules: [{ name: main, type: moduleType(main), data: props.content }] }
  }
  const root = String(props.code.$asset).replace(/\/+$/, "")
  const found = await fs.stat(root)
  if (found === null) throw typed("cloudflare.workers.ScriptInvalid", "the Worker's code " + root + " is no longer there")
  if (found.type === "file") {
    const name = root.slice(root.lastIndexOf("/") + 1)
    return { main: name, modules: [{ name, type: moduleType(name), data: await fs.read(root) }] }
  }
  const modules = []
  const walk = async (folder, prefix) => {
    for (const entry of await fs.list(folder)) {
      if (entry.type === "directory") await walk(folder + "/" + entry.name, prefix + entry.name + "/")
      else modules.push({ name: prefix + entry.name, type: moduleType(entry.name), data: await fs.read(folder + "/" + entry.name) })
    }
  }
  await walk(root, "")
  const main = props.main ?? "index.js"
  if (!modules.some((module) => module.name === main)) {
    throw typed("cloudflare.workers.ScriptInvalid", "the folder " + root + " has no module " + main + ": set main to the module requests go to")
  }
  return { main, modules }
}

// The bindings as the API takes them: a list, in the order of their names, each field under its wire name.
function bindingsOf(bindings) {
  return Object.keys(bindings)
    .sort()
    .map((name) => {
      const kind = BINDING_KINDS[bindings[name].type] ?? {}
      const out = { name }
      for (const [field, value] of Object.entries(bindings[name])) out[kind[field] === undefined ? field : kind[field].wire] = value
      return out
    })
}

// The bindings as a program writes them, from what the API reports: by name, each field under its own name. With
// a declaration beside it, a binding is cut to the fields the program declares, and a secret, which the API never
// gives back, stands as the program has it.
function bindingsFrom(list, declared) {
  const out = {}
  for (const binding of list ?? []) {
    const kind = BINDING_KINDS[binding.type] ?? {}
    const fields = {}
    for (const [wire, value] of Object.entries(binding)) {
      if (wire === "name") continue
      fields[Object.keys(kind).find((field) => kind[field].wire === wire) ?? wire] = value
    }
    const wanted = plain(declared) ? declared[binding.name] : undefined
    // A secret the program doesn't declare is a workers.ScriptSecret's, or somebody else's: an upload leaves it alone,
    // and its text is never read back, so it isn't the Worker's to report.
    if (SECRET_KINDS.includes(binding.type) && !(plain(wanted) && wanted.type === binding.type)) continue
    if (plain(wanted) && wanted.type === binding.type) {
      if (binding.type === "secret_text" && wanted.text !== undefined) fields.text = wanted.text
      // OAuth scopes are unordered: keep the program's order when the live set is the same, so a reordered read isn't drift.
      if (
        binding.type === "federated_credential" &&
        binding.provider === "gcp" &&
        Array.isArray(wanted.scopes) &&
        Array.isArray(fields.scopes) &&
        equal(wanted.scopes.slice().sort(), fields.scopes.slice().sort())
      ) {
        fields.scopes = wanted.scopes
      }
      out[binding.name] = like(wanted, fields)
    } else out[binding.name] = fields
  }
  return out
}

// The upload's metadata: the settings of the script, under their wire names.
function metadataOf(props, main) {
  const out = { main_module: main, bindings: bindingsOf(props.bindings ?? {}) }
  for (const [prop, wire] of Object.entries(FIELDS[SCRIPT].props)) {
    if (prop === "main" || prop === "bindings" || props[prop] === undefined) continue
    out[wire] = rekey(props[prop], snake)
  }
  return out
}

// What identifies the code that is live: the ETag of the script's download, which is the etag an upload returns.
// Null when the script isn't there.
async function liveCode(api, name) {
  const { response } = await api.send("GET", scriptPath(api, name), { raw: true })
  if (!response.ok) return null
  const etag = (response.headers.get("etag") ?? "").replaceAll("\"", "").replace(/^W\//, "")
  return { etag, main: response.headers.get("cf-entrypoint"), response }
}

// Observe, then ensure (D23). An upload replaces a script of the same name without a word, so a create looks first.
async function applyScript(api, { op, props, prior, physical, recovering }) {
  const name = op === "update" ? physical : props.name ?? physical
  const live = await api.request("GET", scriptPath(api, name) + "/settings", { missing: true })
  if (op === "update" && live === null) {
    throw coded("E_RESOURCE_GONE", "the Worker " + name + " that this update expects no longer exists")
  }
  if (op === "create" && live !== null && !recovering) {
    throw coded(
      "E_OWNED",
      "the account already has a Worker named " + name + ", and this stack didn't make it",
      "adopt it with the option adopt: \"" + name + "\", or give this Worker another name",
    )
  }
  const { main, modules } = await modulesOf(props)
  const form = new FormData()
  // A secret binding's text is a handle here: its bytes go in as the request leaves the process.
  form.append("metadata", new Blob([JSON.stringify(metadataOf(props, main))], { type: "application/json" }))
  for (const module of modules) form.append(module.name, new File([module.data], module.name, { type: module.type }))
  const script = await api.request("PUT", scriptPath(api, name), { form, codes: SCRIPT_CODES })
  // An upload replaces every binding but the secrets: one it doesn't name stays. A secret binding the program
  // declared before and no longer declares is deleted. One it never declared is left alone: it is a
  // workers.ScriptSecret's, or somebody else's.
  const declared = props.bindings ?? {}
  const before = prior !== null && prior !== undefined && plain(prior.inputs) ? prior.inputs.bindings ?? {} : {}
  for (const binding of live === null ? [] : live.bindings ?? []) {
    if (SECRET_KINDS.includes(binding.type) && declared[binding.name] === undefined && before[binding.name] !== undefined) {
      await api.request("DELETE", scriptPath(api, name) + "/secrets/" + encodeURIComponent(binding.name), { missing: true })
    }
  }
  return { physical: name, outputs: { name, etag: script.etag ?? null } }
}

// Whether the modules that are live are the ones a declaration names, byte for byte, and no more: the download of a
// script is its modules, as the parts of a form, and its main module is the one requests go to.
async function sameCode(code, declared) {
  let wanted
  try {
    wanted = await modulesOf(declared)
  } catch {
    return false
  }
  if (code.main !== null && code.main !== wanted.main) return false
  let live
  try {
    live = await code.response.formData()
  } catch {
    // A download that isn't the script's modules, as the parts of a form, can't be compared.
    return false
  }
  if ([...live.keys()].filter((name) => name !== "metadata").length !== wanted.modules.length) return false
  const bytes = async (value) => (typeof value === "string" ? new TextEncoder().encode(value) : new Uint8Array(await value.arrayBuffer()))
  for (const module of wanted.modules) {
    const part = live.get(module.name)
    if (part === null) return false
    const [a, b] = [await bytes(part), typeof module.data === "string" ? new TextEncoder().encode(module.data) : new Uint8Array(module.data)]
    if (a.length !== b.length || a.some((byte, at) => byte !== b[at])) return false
  }
  return true
}

async function readScript(api, input) {
  const { physical, row } = input
  const settings = await api.request("GET", scriptPath(api, physical) + "/settings", { missing: true })
  if (settings === null) return null
  const code = await liveCode(api, physical)
  if (code === null) return null
  const declared = declaredBy(input)
  const props = {
    name: physical,
    compatibilityDate: settings.compatibility_date ?? null,
    compatibilityFlags: settings.compatibility_flags ?? [],
    logpush: settings.logpush === true,
    tags: settings.tags ?? [],
    bindings: bindingsFrom(settings.bindings, declared.bindings),
  }
  for (const prop of ["placement", "limits", "observability"]) {
    if (declared[prop] !== undefined && settings[prop] !== undefined) props[prop] = like(declared[prop], rekey(settings[prop] ?? {}, camel))
  }
  // The code that is live is the code the program names for as long as the script's etag is the one its upload
  // returned. After that it is somebody else's: the asset is reported with the etag in place of its hash, and a
  // module's text as the text that is live.
  // A script that is adopted has no row: its code is the program's when the modules that are live are the ones the
  // program declares, byte for byte, and whoever's it was otherwise, when the plan shows the program's going up.
  if (row === undefined) {
    if ((declared.content !== undefined || declared.code !== undefined) && (await sameCode(code, declared))) {
      for (const prop of ["main", "content", "code"]) if (declared[prop] !== undefined) props[prop] = declared[prop]
    }
    if (!code.response.bodyUsed && code.response.body !== null) await code.response.body.cancel()
    return { physical, props, outputs: { name: physical, etag: code.etag } }
  }
  const mine = row.inputs
  const changed = code.etag !== row.outputs.etag
  if (mine.main !== undefined) props.main = code.main ?? mine.main
  if (mine.code !== undefined) props.code = changed ? { ...mine.code, hash: "etag:" + code.etag } : mine.code
  if (mine.content !== undefined) {
    if (changed) {
      const module = (await code.response.formData()).get(code.main ?? "")
      props.content = module === null ? "" : typeof module === "string" ? module : await module.text()
    } else props.content = mine.content
  }
  // The download was only read for a module's text: otherwise its body is let go unread.
  if (!code.response.bodyUsed && code.response.body !== null) await code.response.body.cancel()
  return { physical, props, outputs: { name: physical, etag: code.etag } }
}

async function destroyScript(api, { physical }) {
  await api.request("DELETE", scriptPath(api, physical), { missing: true })
}

// ---- cloudflare.workers.Subdomain: a script's address on the account's workers.dev subdomain ------------------------

const addressPath = (api, script) => scriptPath(api, script) + "/subdomain"

async function addressOf(api, script) {
  const account = await api.request("GET", api.inAccount("/workers/subdomain"))
  return "https://" + script + "." + account.subdomain + ".workers.dev"
}

async function applySubdomain(api, { op, props }) {
  const script = props.script
  const live = await api.request("GET", addressPath(api, script), { missing: true })
  if (live === null) {
    if (op === "update") throw coded("E_RESOURCE_GONE", "the Worker " + script + " whose workers.dev address this update expects no longer exists")
    throw typed("cloudflare.NotFound", "there is no Worker named " + script + " to give a workers.dev address to")
  }
  const wanted = { enabled: props.enabled ?? true, previews_enabled: props.previewsEnabled ?? false }
  if (live.enabled !== wanted.enabled || live.previews_enabled !== wanted.previews_enabled) {
    await api.request("POST", addressPath(api, script), { json: wanted })
  }
  return { physical: script, outputs: { url: await addressOf(api, script) } }
}

// The address is the resource: with nothing said about "enabled", an address that is off is an address that is gone.
async function readSubdomain(api, { physical, row }) {
  const live = await api.request("GET", addressPath(api, physical), { missing: true })
  if (live === null) return null
  const declared = row === undefined ? {} : row.inputs
  if (row !== undefined && declared.enabled === undefined && live.enabled !== true) return null
  const props = { script: physical, enabled: live.enabled === true, previewsEnabled: live.previews_enabled === true }
  return { physical, props, outputs: { url: await addressOf(api, physical) } }
}

// Deleting the address turns it off. A script that is gone has none.
async function destroySubdomain(api, { physical }) {
  await api.request("POST", addressPath(api, physical), { json: { enabled: false, previews_enabled: false }, missing: true })
}

// ---- cloudflare.workers.Route: requests of a zone that match a pattern go to a script ----------------------------

const routePath = (zoneId, id) => "/zones/" + zoneId + "/workers/routes" + (id === undefined ? "" : "/" + id)

const routeBody = (props) => (props.script === undefined ? { pattern: props.pattern } : { pattern: props.pattern, script: props.script })

async function applyRoute(api, { op, props, physical, recovering }) {
  const zone = await zoneOf(api, props.zoneId)
  if (op === "update") {
    const [zoneId, id] = zoneParts(physical, "a route")
    if ((await api.request("GET", routePath(zoneId, id), { missing: true })) === null) {
      throw coded("E_RESOURCE_GONE", "the route " + props.pattern + " that this update expects no longer exists")
    }
    await api.request("PUT", routePath(zoneId, id), { json: routeBody(props), codes: ROUTE_CODES })
    return { physical, outputs: { id } }
  }
  // A zone has a pattern once, so a route is found again by its pattern.
  const there = ((await api.request("GET", routePath(zone.id))) ?? []).find((route) => route.pattern === props.pattern)
  if (there !== undefined && !recovering) {
    throw coded(
      "E_OWNED",
      "the zone " + zone.name + " already has a route for " + props.pattern + ", and this stack didn't make it",
      "adopt it with the option adopt: \"" + inZone(zone.id, there.id) + "\", or use another pattern",
    )
  }
  if (there !== undefined) {
    await api.request("PUT", routePath(zone.id, there.id), { json: routeBody(props), codes: ROUTE_CODES })
    return { physical: inZone(zone.id, there.id), outputs: { id: there.id } }
  }
  const route = await api.request("POST", routePath(zone.id), { json: routeBody(props), codes: ROUTE_CODES })
  return { physical: inZone(zone.id, route.id), outputs: { id: route.id } }
}

async function readRoute(api, { physical }) {
  const [zoneId, id] = zoneParts(physical, "a route")
  await zoneOf(api, zoneId)
  const route = await api.request("GET", routePath(zoneId, id), { missing: true })
  if (route === null) return null
  return { physical, props: { zoneId, pattern: route.pattern, script: route.script ?? null }, outputs: { id: route.id } }
}

async function destroyRoute(api, { physical }) {
  const [zoneId, id] = zoneParts(physical, "a route")
  await api.request("DELETE", routePath(zoneId, id), { missing: true })
}

// ---- cloudflare.workers.Domain: a hostname that is a script's own ------------------------------------------------

const domainPath = (api, id) => api.inAccount("/workers/domains" + (id === undefined ? "" : "/" + id))

// A hostname that another Worker has stays where it is unless the PUT says override_existing_origin (100116 otherwise):
// an update moves the stack's own hostname, and says it.
const domainBody = (props, moving = false) => ({
  hostname: props.hostname,
  service: props.script,
  zone_id: props.zoneId,
  environment: "production",
  ...(moving ? { override_existing_origin: true } : {}),
})

const domainOutputs = (domain) => ({ id: domain.id, zoneName: domain.zone_name ?? null })

// A create looks first: a hostname that some Worker has already is somebody's.
async function applyDomain(api, { op, props, physical, recovering }) {
  await zoneOf(api, props.zoneId)
  if (op === "update") {
    if ((await api.request("GET", domainPath(api, physical), { missing: true })) === null) {
      throw coded("E_RESOURCE_GONE", "the Worker domain " + props.hostname + " that this update expects no longer exists")
    }
  } else {
    const there = ((await api.request("GET", domainPath(api), { query: { hostname: props.hostname } })) ?? []).find(
      (domain) => domain.hostname === props.hostname,
    )
    if (there !== undefined && !recovering) {
      throw coded(
        "E_OWNED",
        "the hostname " + props.hostname + " already belongs to the Worker " + there.service + ", and this stack didn't attach it",
        "adopt it with the option adopt: \"" + there.id + "\", or use another hostname",
      )
    }
  }
  const domain = await api.request("PUT", domainPath(api), { json: domainBody(props, op === "update"), codes: DOMAIN_CODES })
  return { physical: domain.id, outputs: domainOutputs(domain) }
}

async function readDomain(api, { physical }) {
  const domain = await api.request("GET", domainPath(api, physical), { missing: true })
  if (domain === null) return null
  const props = { hostname: domain.hostname, script: domain.service, zoneId: domain.zone_id }
  return { physical, props, outputs: domainOutputs(domain) }
}

// Detaching the hostname removes the DNS record and the certificate Cloudflare made for it.
async function destroyDomain(api, { physical }) {
  await api.request("DELETE", domainPath(api, physical), { missing: true })
}

// workers.getSubdomain: the account's workers.dev subdomain. Null when the account has none yet.
export async function accountSubdomain(api) {
  const found = await api.request("GET", api.inAccount("/workers/subdomain"), { missing: true })
  if (found === null || typeof found.subdomain !== "string") return null
  return { subdomain: found.subdomain, host: found.subdomain + ".workers.dev" }
}

export const script = { apply: applyScript, read: readScript, destroy: destroyScript }
export const subdomain = { apply: applySubdomain, read: readSubdomain, destroy: destroySubdomain }
export const route = { apply: applyRoute, read: readRoute, destroy: destroyRoute }
export const domain = { apply: applyDomain, read: readDomain, destroy: destroyDomain }
