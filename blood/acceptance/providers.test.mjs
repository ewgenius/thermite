// node --test blood/acceptance/providers.test.mjs
import assert from "node:assert/strict"
import test from "node:test"
import { createHash, createHmac } from "node:crypto"
import { handle as github } from "../../plugins/github/tests/fake.js"
import { handle as latitude } from "../../plugins/latitude/tests/fake.js"
import { handle as cloudflare } from "../../plugins/cloudflare/tests/fake.js"
import { loopback, project } from "./providers-fixture.mjs"

function only(items) {
  assert.equal(Object.keys(items).length, 1)
  return Object.values(items)[0]
}

async function connect(t, p, handle, initial) {
  const [endpoint, variable] = new Map([
    [github, ["GITHUB_API_URL", "GITHUB_TOKEN"]],
    [latitude, ["LATITUDESH_API_URL", "LATITUDESH_AUTH_TOKEN"]],
    [cloudflare, ["CLOUDFLARE_BASE_URL", "CLOUDFLARE_API_TOKEN"]],
  ]).get(handle)
  const token = `synthetic-${variable}`
  const api = await loopback(t, (request, state) => {
    if (request.headers.authorization !== `Bearer ${token}`) return { status: 401, body: { message: "Bad credentials" } }
    if (handle === cloudflare && request.path.endsWith("/workers/subdomain")) {
      return { status: 200, body: { success: true, result: { subdomain: "fake" } } }
    }
    return handle(request, state)
  }, initial)
  p.env[endpoint] = api.url
  p.env[variable] = token
  p.hidden.push(token)
  return api
}

test("GitHub: rename by repository ID preserves labels, files and Actions variables", async t => {
  const p = project(t, ["github"])
  const api = await connect(t, p, github)
  const source = name => `
    const gh = thermite.plugin("../../plugins/github", {})
    const repo = gh.Repository("site", { name: "${name}", private: true })
    gh.Label("bug", { repository: repo.name, name: "bug-report", color: "d73a4a" })
    gh.File("readme", { repository: repo.name, path: "README.md", content: "# site\\n" })
    gh.ActionsVariable("stage", { repository: repo.name, name: "STAGE", value: "dev" })`
  await p.start(source("site"))
  await p.stage("apply")
  const before = p.state().rows
  const id = before["github.Repository:site"].outputs.id
  const sent = api.calls.filter(r => r.method !== "GET")
  const body = path => sent.find(r => r.path === path).body
  assert.deepEqual(body("/user/repos"), { name: "site", private: true, auto_init: false })
  assert.equal(body(`/repositories/${id}/contents/README.md`).content, Buffer.from("# site\n").toString("base64"))
  assert.equal(body(`/repositories/${id}/labels`).color, "d73a4a")
  assert.deepEqual(body(`/repositories/${id}/actions/variables`), { name: "STAGE", value: "dev" })

  p.write("thermite.js", source("home"))
  assert.equal((await p.stage("plan")).summary.update, 4)
  api.calls.length = 0
  await p.stage("apply")
  const rename = only(api.calls.filter(r => r.method !== "GET"))
  assert.equal(`${rename.method} ${rename.path}`, "PATCH /repos/thermite-fake/site")
  assert.equal(rename.body.name, "home")
  const after = p.state().rows
  for (const [key, field] of [["github.Label:bug", "id"], ["github.File:readme", "sha"], ["github.ActionsVariable:stage", "createdAt"]]) {
    assert.equal(after[key].physical, before[key].physical.replace(/^site\//, "home/"))
    assert.equal(after[key].outputs.repositoryId, id)
    assert.equal(after[key].outputs[field], before[key].outputs[field])
    assert.equal(after[key].generation, before[key].generation)
  }
  await p.stage("refresh --check")
  await p.stage("destroy")
  assert.deepEqual(api.state.repos, {})
  p.checkStore()
})

test("Latitude: paginated lists, nullable find, required get and list-only tag lookup", async t => {
  const p = project(t, ["latitude"])
  const projects = Array.from({ length: 130 }, (_, i) => [`/proj_${i}`, { id: `proj_${i}`, name: `project-${i}`, provisioning_type: "on_demand" }])
  const api = await connect(t, p, latitude, { generated: {
    "latitude.projects.Project": Object.fromEntries(projects),
    "latitude.team.Tag": { "/tag_2": { id: "tag_2", name: "web", color: "#ff0000" } },
  } })
  await p.start(`
    const lat = thermite.plugin("../../plugins/latitude", {})
    return {
      count: lat.projects.findProjects({}).length,
      last: lat.projects.getProject({ projectId: "proj_129" }).name,
      missing: lat.projects.findProject({ projectId: "proj_130" }),
      tag: lat.team.getTag({ tagId: "tag_2" }).name,
      plans: lat.plans.findPlans({}).length,
    }`)
  const { plans, ...outputs } = (await p.stage("plan")).outputs
  assert.ok(plans > 0)
  assert.deepEqual(outputs, { count: 130, last: "project-129", missing: null, tag: "web" })
  assert.ok(api.calls.some(r => r.path === "/projects" && r.query["page[number]"] === "2"))
})

test("Cloudflare example: multipart bindings, secret removal and drift reconciliation", async t => {
  const p = project(t, ["cloudflare"], "cloudflare")
  const api = await connect(t, p, cloudflare)
  const source = p.read("thermite.js")
  const secret = 'quoted-example"\\key\tvalue'
  p.hidden.push("quoted-example")
  await p.start(source.replace("bindings: {", 'bindings: { KEY: { type: "secret_text", text: thermite.secret("KEY") },'))
  await p.run(["secret", "set", "KEY"], 0, secret)
  assert.equal((await p.stage("plan")).summary.create, 6)
  const result = await p.stage("apply")
  assert.equal(result.outcome, "converged")
  const script = () => only(api.state.scripts)
  const binding = name => script().bindings.find(item => item.name === name)
  assert.equal(script().modules[script().main], p.read("worker/index.js"))
  assert.equal(binding("NOTES").bucket_name, only(api.state.buckets).name)
  assert.equal(binding("VISITS").namespace_id, only(api.state.namespaces).id)
  assert.equal(binding("GREETING").text, "hello from dev")
  assert.equal(binding("KEY").text, secret)
  assert.equal(script().subdomain, true)
  p.write("thermite.js", source)
  await p.stage("apply")
  assert.equal(binding("KEY"), undefined)
  assert.ok(api.calls.some(r => r.method === "DELETE" && r.path.endsWith("/secrets/KEY")))
  script().subdomain = false
  const record = Object.values(api.state.records).find(r => r.name === "thermite-test-dev.dev.example.org")
  record.content = "100::1"
  const report = await p.stage("refresh --write")
  assert.deepEqual(report.drift.map(r => [r.key, r.status]), [
    ["cloudflare.dns.Record:app", "changed"], ["cloudflare.workers.Subdomain:app", "gone"],
  ])
  await p.stage("apply")
  await p.stage("refresh --check")
  assert.equal(api.state.records[record.id].content, "100::")
  assert.equal(script().subdomain, true)
  await p.stage("destroy")
  for (const name of ["scripts", "namespaces", "buckets", "routes"]) assert.deepEqual(api.state[name], {})
  p.checkStore()
})

test("Latitude + Cloudflare example: protected server replacement moves DNS and preserves tunnel", async t => {
  const p = project(t, ["cloudflare", "latitude"], "dns-cloudflare-latitude")
  const lat = await connect(t, p, latitude)
  const cf = await connect(t, p, cloudflare)
  const source = p.read("thermite.js").replace('\n    "ssh",', '\n    "/usr/bin/true",')
  assert.ok(source.includes('"/usr/bin/true"'))
  p.hidden.push("fake-tunnel-token")
  await p.start(source)
  const plan = await p.stage("plan")
  assert.equal(plan.summary.create, 11)
  const change = key => plan.changes.find(c => c.key === key)
  const serverKey = "latitude.servers.Server:web"
  const origin = change("cloudflare.dns.Record:origin-v4")
  assert.deepEqual(origin.deps, [serverKey])
  assert.deepEqual(origin.props.content, { $pending: `${serverKey}.primaryIpv4` })
  assert.equal(change("command.Command:cloudflared").props.stdin.$secret, "out:cloudflare.tunnels.Tunnel:edge.token")
  await p.stage("apply")
  const deployed = () => only(lat.state.generated["latitude.servers.Server"])
  const server = deployed()
  assert.equal(server.billing, "hourly")
  const creation = only(lat.calls.filter(r => r.path === "/servers" && r.method === "POST")).body.data
  assert.equal(creation.type, "servers")
  assert.equal(creation.attributes.operating_system, "ubuntu_24_04_x64_lts")
  assert.deepEqual(creation.attributes.ssh_keys, [only(lat.state.generated["latitude.team.SshKey"]).id])
  const data = only(lat.state.generated["latitude.team.UserData"])
  assert.equal(creation.attributes.user_data, data.id)
  assert.match(Buffer.from(data.content, "base64").toString(), /^#cloud-config/)
  const tunnel = only(cf.state.tunnels)
  const records = () => Object.values(cf.state.records).filter(r => r.name.includes("thermite-test-dev"))
  function checkDNS(host) {
    const site = "thermite-test-dev.dev.example.org"
    assert.deepEqual(records().map(r => [r.name, r.type, r.content, r.proxied]).sort(), [
      [`origin.${site}`, "A", host.primary_ipv4, false], [`origin.${site}`, "AAAA", host.primary_ipv6, false],
      [site, "A", host.primary_ipv4, true], [`tunnel.${site}`, "CNAME", `${tunnel.id}.cfargotunnel.com`, true],
    ].sort())
  }
  checkDNS(server)
  assert.deepEqual(cf.state.configs[tunnel.id].config.ingress[0], {
    hostname: "tunnel.thermite-test-dev.dev.example.org", service: "http://localhost:80",
  })
  assert.equal((await p.stage("status")).outputs.server, server.primary_ipv4)
  await p.stage("refresh --check")
  assert.match(await p.run(["destroy", "--stage", "dev", "--json"], 1), /E_PROTECTED/)
  p.write("thermite.js", source.replace('plan: "c3-small-x86"', 'plan: "m4-metal-medium"'))
  assert.equal((await p.stage("plan", 1)).diagnostics[0].code, "E_PROTECTED")
  const editable = source.replace("{ protect: true },", "{},")
  p.write("thermite.js", editable)
  await p.stage("apply")
  p.write("thermite.js", editable.replace('plan: "c3-small-x86"', 'plan: "m4-metal-medium"'))
  const replacement = (await p.stage("plan")).changes.find(c => c.key === serverKey)
  assert.equal(replacement.replace.order, "create-first")
  await p.stage("apply")
  assert.notEqual(deployed().id, server.id)
  assert.equal(deployed().plan, "m4-metal-medium")
  checkDNS(deployed())
  p.checkStore()
  await p.stage("destroy")
  assert.deepEqual(records(), [])
  assert.ok(cf.state.tunnels[tunnel.id].deleted_at)
  for (const type of ["servers.Server", "team.SshKey", "team.UserData", "projects.Project"]) {
    assert.deepEqual(lat.state.generated[`latitude.${type}`], {})
  }
})

const account = "111122223333"
const awsSource = 'const aws = thermite.plugin("../../plugins/aws", { region: "us-east-1" })'

async function amazon(t, p) {
  const api = await loopback(t, request => {
    if (request.path === "/federation/credentials") {
      return { status: 200, body: { roleCredentials: {
        accessKeyId: "TESTSSO", secretAccessKey: "synthetic-sso-key", sessionToken: "synthetic-sso-token", expiration: 4102444800000,
      } } }
    }
    if (request.path.startsWith("/apikeys")) {
      return { status: request.method === "POST" ? 201 : 200, body: {
        id: "key0001", name: "thermite-key", description: "a key", enabled: false,
        createdDate: 1765000000, lastUpdatedDate: 1765000000, stageKeys: [], tags: {},
      } }
    }
    assert.equal(request.path, "/")
    assert.equal(request.method, "POST")
    assert.deepEqual(Object.fromEntries(new URLSearchParams(request.raw)), { Action: "GetCallerIdentity", Version: "2011-06-15" })
    const actual = request.headers["x-amz-security-token"] === "synthetic-env-token" ? "444455556666" : account
    return { status: 200, body: { GetCallerIdentityResponse: { GetCallerIdentityResult: {
      Account: actual, Arn: `arn:aws:iam::${actual}:user/thermite-test`, UserId: "AIDATHERMITETEST",
    } } } }
  })
  Object.assign(p.env, { AWS_ENDPOINT_URL: api.url, AWS_ENDPOINT_URL_SSO: api.url, AWS_PROFILE: "static" })
  p.hidden.push("synthetic-")
  p.write("../../.aws/credentials", "[static]\naws_access_key_id = TESTSTATIC\naws_secret_access_key = synthetic-static-key\n  aws_session_token=synthetic-static-token  \n")
  return api
}

// Recompute SigV4 independently over the bytes and headers received by Node.
function signed(request, profile, service) {
  const { headers, method, path, raw } = request
  const date = headers["x-amz-date"]
  const scope = `${date.slice(0, 8)}/us-east-1/${service}/aws4_request`
  const signed = /SignedHeaders=([^,]+)/.exec(headers.authorization)[1]
  const names = signed.split(";")
  for (const name of ["host", "x-amz-date", "x-amz-security-token"]) assert.ok(names.includes(name))
  assert.equal(headers["x-amz-security-token"], `synthetic-${profile}-token`)
  const hash = value => createHash("sha256").update(value).digest("hex")
  const canonical = [method, path, request.url.split("?")[1] ?? "",
    names.map(name => `${name}:${headers[name]}\n`).join(""), signed, hash(raw)].join("\n")
  const sign = (key, value) => createHmac("sha256", key).update(value).digest()
  const key = scope.split("/").reduce(sign, `AWS4synthetic-${profile}-key`)
  const signature = sign(key, ["AWS4-HMAC-SHA256", date, scope, hash(canonical)].join("\n")).toString("hex")
  assert.equal(headers.authorization, `AWS4-HMAC-SHA256 Credential=TEST${profile.toUpperCase()}/${scope}, SignedHeaders=${signed}, Signature=${signature}`)
}

test("AWS: omitted config uses the same target and identity as the explicit default", async t => {
  const p = project(t, ["aws"])
  await amazon(t, p)
  const source = 'const aws = thermite.plugin("../../plugins/aws")'
  const bucket = 'aws.s3.Bucket("photos", {})'
  await p.start(source + "\n" + bucket)
  const plan = await p.stage("plan")
  assert.equal(plan.summary.create, 1)
  assert.equal(only(plan.instances).target.region, "us-east-1")
  p.write("thermite.js", awsSource + "\n" + bucket)
  assert.deepEqual((await p.stage("plan")).instances, plan.instances)
})

test("AWS: sealed profile, process and IAM Identity Center credentials sign STS requests", async t => {
  const p = project(t, ["aws"])
  const api = await amazon(t, p)
  p.write("../../process.sh", `#!/bin/sh
echo '{"Version":1,"AccessKeyId":"TESTPROCESS","SecretAccessKey":"synthetic-process-key","SessionToken":"synthetic-process-token","Expiration":"2099-01-01T00:00:00Z"}'
`, 0o700)
  p.write("../../.aws/config", `[profile static]
region = us-east-1
[profile process]
credential_process = ${p.env.HOME}/process.sh
[sso-session thermite]
sso_start_url = ${api.url}/start
sso_region = us-east-1
[profile sso]
sso_session = thermite
sso_account_id = ${account}
sso_role_name = Thermite
`)
  const cache = createHash("sha1").update("thermite").digest("hex")
  p.write(`../../.aws/sso/cache/${cache}.json`, JSON.stringify({
    accessToken: "synthetic-login", expiresAt: "2099-01-01T00:00:00Z", region: "us-east-1",
  }))
  for (const file of ["credentials.js", "sigv4.js"]) p.write(`probe/lib/${file}`, p.read(`../../plugins/aws/lib/${file}`))
  p.write("probe/manifest.json", '{"name":"probe","contract":1}')
  p.write("probe/types.json", JSON.stringify({
    "probe.getChain": { kind: "read", args: {}, result: { object: { secretAccessKey: "string", sessionToken: "string" } } },
  }))
  p.write("probe/driver.js", `
    import { candidates } from "./lib/credentials.js"
    export async function getChain() {
      const choices = await candidates({ region: "us-east-1" }, () => null)
      const { secretAccessKey, sessionToken } = await choices.find(c => c.profile === env.get("AWS_PROFILE")).get()
      return { secretAccessKey, sessionToken }
    }`)
  await p.start(`${awsSource}
    const probe = thermite.plugin("./probe", {})
    const me = aws.getCallerIdentity()
    const chain = probe.getChain()
    return { account: me.accountId, secret: chain.secretAccessKey, token: chain.sessionToken }`)
  for (const profile of ["static", "process", "sso"]) {
    p.env.AWS_PROFILE = profile
    api.calls.length = 0
    const { outputs } = await p.stage("plan")
    assert.equal(outputs.account, account)
    for (const item of [outputs.secret, outputs.token]) assert.equal(typeof item.$secret, "string")
    const sts = api.calls.filter(r => r.method === "POST" && r.path === "/")
    assert.ok(sts.length)
    await t.test(profile, () => {
      for (const request of sts) signed(request, profile, "sts")
    })
  }
  const login = api.calls.find(r => r.path === "/federation/credentials")
  assert.deepEqual(login.query, { role_name: "Thermite", account_id: account })
  assert.equal(login.headers["x-amz-sso_bearer_token"], "synthetic-login")
  p.checkStore()

  await t.test("CRLF shared credentials", async () => {
    p.env.AWS_PROFILE = "static"
    const path = "../../.aws/credentials"
    p.write(path, p.read(path).replace("static-key\n", "static-key\r\n"))
    api.calls.length = 0
    await p.stage("plan")
    const request = api.calls.find(r => r.method === "POST")
    signed(request, "static", "sts")
  })
})

test("AWS: resource calls use the account verified for the deployment, not an unrelated environment identity", async t => {
  const p = project(t, ["aws"])
  const api = await amazon(t, p)
  Object.assign(p.env, { AWS_ACCESS_KEY_ID: "TESTENV", AWS_SECRET_ACCESS_KEY: "synthetic-env-key", AWS_SESSION_TOKEN: "synthetic-env-token" })
  await p.start(`const aws = thermite.plugin("../../plugins/aws", { region: "us-east-1", account: "${account}" })
    aws.apigateway.ApiKey("key", { description: "a key" })`)
  await p.stage("apply")
  const requests = api.calls.filter(r => r.path.startsWith("/apikeys"))
  assert.ok(requests.some(r => r.method === "POST"))
  for (const request of requests) signed(request, "static", "apigateway")
})

test("AWS restJson1: escaped API key arrives once and the signature covers the actual body", async t => {
  const p = project(t, ["aws"])
  const api = await amazon(t, p)
  await p.start(`${awsSource}
    aws.apigateway.ApiKey("key", { value: thermite.secret("API_KEY"), description: "a key" })`)
  const value = 'synthetic-"quoted\\key\twith a tab, long enough'
  await p.run(["secret", "set", "API_KEY"], 0, value)
  await p.stage("apply")
  const request = only(api.calls.filter(r => r.method === "POST" && r.path === "/apikeys"))
  assert.equal(request.body.value, value)
  assert.equal(request.body.description, "a key")
  signed(request, "static", "apigateway")
  p.checkStore()
})

const credentialProgram = `
  const vault = thermite.plugin("./vault", { dir: "secrets" })
  const stored = thermite.plugin("./svc", { name: "stored", token: vault.getSecret({ name: "token" }).value })
  const minted = thermite.plugin("./svc", { name: "minted", token: vault.getToken({ name: "token" }).value })
  stored.Thing("a", { name: "a" })
  minted.Thing("b", { name: "b" })`

async function credentialProject(t) {
  const p = project(t)
  const required = { type: "string", required: true }
  const read = { kind: "read", args: { name: required }, result: { object: { name: "string", value: "string" } } }
  const target = { ...required, class: "target" }
  p.write("vault/manifest.json", JSON.stringify({ name: "vault", contract: 1, ctx: "vault:{dir}", config: { dir: target } }))
  p.write("vault/types.json", JSON.stringify({
    "vault.getSecret": { ...read, secret: true }, "vault.getToken": { ...read, ephemeral: true },
  }))
  p.write("vault/driver.js", `
    export async function getSecret({ args, config }) {
      const path = config.dir + "/" + args.name
      if ((await fs.stat(path)) === null) return null
      return { name: args.name, value: await fs.read(path, { secret: true }) }
    }
    export const getToken = getSecret`)
  p.write("svc/manifest.json", JSON.stringify({ name: "svc", contract: 1, ctx: "svc:{name}",
    config: { name: target, token: { type: "string", class: "access", secret: true } },
  }))
  p.write("svc/types.json", JSON.stringify({
    "svc.Thing": { props: { name: required }, outputs: { id: "string" }, errors: ["svc.NoCredential"], recovery: "upsert" },
  }))
  p.write("svc/driver.js", `
    async function call(config, action, name) {
      if (config.token === undefined) throw Object.assign(new Error("no token"), { tag: "svc.NoCredential" })
      await fs.write("out/" + action + "-" + name, config.token)
    }
    export async function apply({ props, config }) {
      await call(config, "apply", props.name)
      return { outputs: { id: props.name } }
    }
    export async function read({ row, config }) {
      await call(config, "read", row.inputs.name)
      return { props: row.inputs, outputs: row.outputs }
    }
    export async function destroy({ row, config }) {
      await call(config, "destroy", row.inputs.name)
    }`)
  p.hidden.push("synthetic-token")
  p.write("secrets/token", "synthetic-token-1")
  await p.start(credentialProgram)
  return p
}

test("concurrent first secret reads pin the same durable key before a saved apply", async t => {
  const p = await credentialProject(t)
  assert.throws(() => p.read(".thermite/key"), { code: "ENOENT" })
  const plans = await Promise.all(Array.from({ length: 4 }, () => p.stage("plan")))
  const first = plans[0]
  const key = p.read(".thermite/key")
  assert.match(key, /^[0-9a-f]{64}$/)
  assert.match(JSON.stringify(first.pins), /fp:[0-9a-f]{12}/)
  for (const plan of plans) assert.deepEqual(plan, first)
  assert.deepEqual(await p.stage("plan"), first)
  p.remove(".thermite/key")
  const refused = JSON.parse(await p.run(["apply", "--plan", first.plan, "--stage", "dev", "--json"], 1))
  assert.equal(refused.diagnostics[0].code, "E_STATE_KEY")
  assert.throws(() => p.read(".thermite/key"), { code: "ENOENT" })
  p.write(".thermite/key", key, 0o600)
  await p.stage(`apply --plan ${first.plan}`)
  assert.equal(p.read(".thermite/key"), key)
  assert.equal(p.read("out/apply-a"), "synthetic-token-1")
  p.checkStore()
})

async function credentials(t) {
  const p = await credentialProject(t)
  await p.stage("apply")
  for (const name of ["a", "b"]) assert.equal(p.read(`out/apply-${name}`), "synthetic-token-1")
  return p
}

test("credentials: refresh and destroy reread rotated secrets without the program", async t => {
  const p = await credentials(t)
  const { recipes } = p.state()
  assert.deepEqual(Object.keys(recipes).sort(), ["mint:vault.getToken:token#value", "read:vault.getSecret:token#value"])
  const recipe = recipes["read:vault.getSecret:token#value"]
  assert.deepEqual(recipe.args, { name: "token" })
  assert.deepEqual(recipe.plugin.config, { dir: "secrets" })
  p.remove("thermite.js")
  p.write("secrets/token", "synthetic-token-2")
  assert.equal((await p.stage("refresh --check")).checked, 2)
  for (const name of ["a", "b"]) assert.equal(p.read(`out/read-${name}`), "synthetic-token-2")
  p.write("secrets/token", "synthetic-token-3")
  await p.stage("destroy")
  for (const name of ["a", "b"]) assert.equal(p.read(`out/destroy-${name}`), "synthetic-token-3")
  assert.deepEqual(p.state().rows, {})
  p.checkStore()
})

test("credentials: removing an instance uses its saved recipe then prunes it", async t => {
  const p = await credentials(t)
  p.write("thermite.js", credentialProgram.split("\n").filter(line => !line.includes("minted")).join("\n"))
  p.write("secrets/token", "synthetic-token-2")
  assert.equal(only((await p.stage("plan")).changes).key, "svc.Thing:b")
  await p.stage("apply")
  assert.equal(p.read("out/destroy-b"), "synthetic-token-2")
  assert.deepEqual(Object.keys(p.state().recipes), ["read:vault.getSecret:token#value"])
  p.checkStore()
})

test("credentials: a missing source identifies the failed read and destroy resumes", async t => {
  const p = await credentials(t)
  p.remove("thermite.js")
  p.remove("secrets/token")
  const result = await p.stage("destroy", 1)
  assert.equal(result.outcome, "failed")
  assert.equal(result.failed[0].tag, "svc.NoCredential")
  assert.match(result.failed[0].message, /A credential of plugin svc came from vault\.get.*reading it again found no such secret/)
  assert.equal((await p.stage("status")).resources, 2)
  p.write("secrets/token", "synthetic-token-3")
  await p.stage("destroy")
  assert.equal(p.read("out/destroy-a"), "synthetic-token-3")
  p.checkStore()
})

test("GitHub: ownership, lost create response, busy delete and ID reuse", async t => {
  const p = project(t, ["github"])
  const name = "thermite-fake/site"
  let busy = true
  const api = await loopback(t, (request, state) => {
    const op = `${request.method} ${request.path}`
    if (busy && op === `DELETE /repos/${name}`) {
      busy = false
      return { status: 409, body: { message: "A conflicting repository operation is still in progress" } }
    }
    const result = github(request, state)
    if (op === "POST /user/repos") return { ...result, status: 502, body: { message: "Server Error" } }
    return result
  }, { repos: { [name]: { id: 3, name: "site", owner: { login: "thermite-fake" } } } })
  p.env.GITHUB_API_URL = api.url
  p.env.GITHUB_TOKEN = "synthetic-github"
  await p.start(`
    const gh = thermite.plugin("../../plugins/github", {})
    gh.Repository("site", { name: "site", private: true })`)
  const failure = (await p.stage("apply", 1)).failed[0]
  assert.equal(failure.tag, "E_OWNED")
  assert.match(failure.fix, /adopt: "site"/)
  assert.ok(api.calls.every(r => r.method === "GET"))
  api.state.repos = {}
  await p.stage("apply")
  assert.equal(api.calls.filter(r => r.method === "POST").length, 1)
  assert.equal(p.state().rows["github.Repository:site"].outputs.id, api.state.repos[name].id)
  await p.stage("destroy")
  const deletes = () => api.calls.filter(r => r.method === "DELETE").length
  assert.equal(deletes(), 2)
  assert.deepEqual(api.state.repos, {})
  await p.stage("apply")
  api.state.repos[name].id = 99
  await p.stage("destroy")
  assert.equal(api.state.repos[name].id, 99)
  assert.equal(deletes(), 2)
})

test("GitHub: inferred owner is pinned, explicit organization requires membership", async t => {
  const p = project(t, ["github"])
  const api = await connect(t, p, github)
  const source = owner => `
    const gh = thermite.plugin("../../plugins/github", ${JSON.stringify({ owner })})
    gh.Repository("site", { private: true })`
  await p.start(source())
  const plan = await p.stage("plan")
  const instance = only(plan.instances)
  assert.equal(instance.ctx, "github:thermite-fake")
  assert.equal(instance.identity.via, "env GITHUB_TOKEN")
  assert.equal(instance.identity.principal, "thermite-fake")
  assert.equal(plan.pinning[0].value, "thermite-fake")
  p.write("thermite.js", source("thermite-fake-org"))
  assert.equal(only((await p.stage("plan")).instances).ctx, "github:thermite-fake-org")
  assert.ok(api.calls.some(r => r.path === "/user/memberships/orgs/thermite-fake-org"))
  p.write("thermite.js", source("someone-else"))
  assert.equal((await p.stage("plan", 1)).diagnostics[0].code, "E_WRONG_ACCOUNT")
  p.env.GITHUB_TOKEN = "rejected"
  assert.equal((await p.stage("plan", 1)).diagnostics[0].code, "E_CREDENTIALS_REJECTED")
  delete p.env.GITHUB_TOKEN
  assert.equal((await p.stage("plan", 1)).diagnostics[0].code, "E_NO_CREDENTIALS")
})

test("provider SDKs: one plan locates invalid fields, enums and service-specific refusals", async t => {
  const p = project(t, ["github", "latitude", "cloudflare"])
  const apis = await Promise.all([github, latitude, cloudflare].map(handle => connect(t, p, handle)))
  await p.start(`
    const gh = thermite.plugin("../../plugins/github", {})
    const lat = thermite.plugin("../../plugins/latitude", {})
    const cf = thermite.plugin("../../plugins/cloudflare", { accountId: "00000000000000000000000000000001" })
    gh.Repository("topic", { topics: ["Not A Topic"] })
    gh.Label("color", { repository: "site", name: "bug", color: "#D73A4A" })
    gh.File("path", { repository: "site", path: "/docs/index.md", content: "x" })
    gh.ActionsVariable("lower", { repository: "site", name: "node-version", value: "22" })
    gh.ActionsVariable("reserved", { repository: "site", name: "GITHUB_THING", value: "1" })
    const project = lat.projects.Project("project", { provisioningType: "on_demand" })
    lat.servers.Server("billing", { project: project.id, plan: "c3-small-x86", site: "DAL", operatingSystem: "ubuntu_24_04_x64_lts", billing: "daily" })
    lat.projects.Project("kind", { provisioningType: "spot" })
    lat.team.Tag("tag", { name: "web" })
    const zone = cf.zones.getZone({ name: "dev.example.org" })
    cf.dns.Record("ttl", { zoneId: zone.id, type: "A", name: "a", content: "192.0.2.1", proxied: true, ttl: 300 })
    cf.dns.Record("srv", { zoneId: zone.id, type: "SRV", name: "a", data: { priority: 1, wieght: 2 } })
    cf.r2.Bucket("name", { name: "Not_A_Name" })
    cf.workers.Script("no-code", { compatibilityDate: "2026-11-01" })
    cf.workers.Script("literal", { compatibilityDate: "2026-11-01", content: "x", bindings: { KEY: { type: "secret_text", text: "literal" } } })
    cf.workers.Script("federated-missing", { compatibilityDate: "2026-11-01", content: "x", bindings: { A: { type: "federated_credential", provider: "aws", region: "eu-west-1" } } })
    cf.workers.Script("federated-cross", { compatibilityDate: "2026-11-01", content: "x", bindings: { A: { type: "federated_credential", provider: "gcp", workloadIdentityProvider: "p", roleArn: "arn" } } })
    cf.workers.Script("federated-subject", { compatibilityDate: "2026-11-01", content: "x", bindings: { A: { type: "federated_credential", provider: "gcp", workloadIdentityProvider: "p", subject: "user@example.com" } } })
    cf.workers.Script("federated-target", { compatibilityDate: "2026-11-01", content: "x", bindings: { A: { type: "federated_credential", provider: "gcp", workloadIdentityProvider: "p", serviceAccount: "s", targetUrl: "https://x.run.app", scopes: ["a"] } } })`)
  const { diagnostics } = await p.stage("plan", 1)
  for (const [key, code, detail] of [
    ["github.Repository:topic", "E_PLUGIN_REFUSED", /lower-case/],
    ["github.Label:color", "E_PLUGIN_REFUSED", /d73a4a/],
    ["github.File:path", "E_PLUGIN_REFUSED", /repository's root/],
    ["github.ActionsVariable:lower", "E_PLUGIN_REFUSED", /NODE_VERSION/],
    ["github.ActionsVariable:reserved", "E_PLUGIN_REFUSED", /GITHUB_/],
    ["latitude.servers.Server:billing", "E_PROP_TYPE", /hourly, monthly, yearly/],
    ["latitude.projects.Project:kind", "E_PROP_TYPE", /reserved, on_demand/],
    ["latitude.team.Tag:tag", "E_MISSING_PROP", /color/],
    ["cloudflare.dns.Record:ttl", "E_PLUGIN_REFUSED", /ttl/i],
    ["cloudflare.dns.Record:srv", "E_UNKNOWN_PROP", /wieght/],
    ["cloudflare.r2.Bucket:name", "E_PLUGIN_REFUSED", /bucket/],
    ["cloudflare.workers.Script:no-code", "E_PLUGIN_REFUSED", /code/],
    ["cloudflare.workers.Script:literal", "E_SECRET_LITERAL", /secret/],
    ["cloudflare.workers.Script:federated-missing", "E_PLUGIN_REFUSED", /provider aws needs roleArn/],
    ["cloudflare.workers.Script:federated-cross", "E_PLUGIN_REFUSED", /provider gcp has no field roleArn/],
    ["cloudflare.workers.Script:federated-subject", "E_PLUGIN_REFUSED", /subject, which takes serviceAccount/],
    ["cloudflare.workers.Script:federated-target", "E_PLUGIN_REFUSED", /targetUrl, which can't be combined/],
  ]) {
    const diagnostic = diagnostics.find(d => d.key === key && d.code === code)
    assert.ok(diagnostic, `${key}: ${JSON.stringify(diagnostics.filter(d => d.key === key))}`)
    assert.ok(diagnostic.at && diagnostic.fix)
    assert.match(`${diagnostic.message} ${diagnostic.fix}`, detail)
  }
  for (const api of apis) assert.ok(api.calls.every(r => r.method === "GET"))
})

const cfAccount = "00000000000000000000000000000001"

test("Cloudflare: config token, throttled read, failed create and output-only drift", async t => {
  const p = project(t, ["cloudflare"])
  let throttled = 2
  let fail = true
  const api = await loopback(t, (request, state) => {
    assert.equal(request.headers.authorization, "Bearer synthetic-config")
    if (request.path === "/accounts" && throttled > 0) {
      throttled--
      return { status: 429, headers: { "retry-after": "0" }, body: { success: false, errors: [{ code: 971, message: "Please wait" }] } }
    }
    if (request.method === "POST" && fail) {
      fail = false
      return { status: 500, body: { success: false, errors: [{ code: 1000, message: "Internal error" }] } }
    }
    return cloudflare(request, state)
  })
  p.env.CLOUDFLARE_BASE_URL = api.url
  p.hidden.push("synthetic-config")
  await p.start(`
    const cf = thermite.plugin("../../plugins/cloudflare", { accountId: "${cfAccount}", apiToken: thermite.secret("cloudflare") })
    cf.kv.Namespace("cache", {})`)
  assert.equal((await p.stage("plan", 1)).diagnostics[0].code, "E_SECRET_MISSING")
  await p.run(["secret", "set", "cloudflare"], 0, "synthetic-config")
  await p.stage("plan")
  assert.equal(api.calls.filter(r => r.path === "/accounts").length, 3)
  const failed = only((await p.stage("apply", 1)).failed)
  assert.equal(failed.tag, "cloudflare.Unavailable")
  assert.equal(failed.transient, true)
  const posts = () => api.calls.filter(r => r.method === "POST" && r.path.endsWith("/storage/kv/namespaces"))
  assert.equal(posts().length, 1)
  await p.stage("apply")
  assert.equal(posts().length, 2)
  const namespace = only(api.state.namespaces)
  const title = namespace.title
  assert.equal(posts()[1].body.title, title)
  assert.match(title, /^thermite-test-dev-cache-/)
  namespace.title = "renamed by hand"
  const drift = only((await p.stage("refresh --check", 2)).drift)
  assert.deepEqual(drift.outputs.title, { state: title, live: namespace.title, restore: true })
  assert.equal((await p.stage("refresh --write")).wrote, true)
  const update = only((await p.stage("plan")).changes)
  assert.deepEqual(update.diff["$outputs.title"], { from: namespace.title, to: title })
  await p.stage("apply")
  assert.equal(only(api.state.namespaces).title, title)
  p.remove("thermite.js")
  await p.stage("refresh --check")
  await p.stage("destroy")
  assert.deepEqual(api.state.namespaces, {})
  p.checkStore()
})

test("Cloudflare: pre-existing KV and DNS require explicit adoption with no writes", async t => {
  const p = project(t, ["cloudflare"])
  const api = await connect(t, p, cloudflare)
  const id = "0000000000000000000000000000beef"
  const zone = "0000000000000000000000000000d0e5"
  const source = adopt => `
    const cf = thermite.plugin("../../plugins/cloudflare", { accountId: "${cfAccount}" })
    cf.kv.Namespace("sessions", { title: "sessions" }${adopt ? `, { adopt: "${id}" }` : ""})
    cf.dns.Record("www", { zoneId: "${zone}", type: "TXT", name: "www", content: "by hand" }${adopt ? `, { adopt: "${zone}/${id}" }` : ""})`
  await p.start(source(false))
  await p.stage("plan")
  api.state.namespaces = { [id]: { id, title: "sessions", supports_url_encoding: true } }
  api.state.records[id] = { id, zone, name: "www.dev.example.org", type: "TXT", content: "by hand",
    proxied: false, ttl: 1, comment: null, tags: [], settings: {}, proxiable: false, created_on: "2026-01-01T00:00:00Z" }
  const { failed } = await p.stage("apply", 1)
  assert.equal(failed.length, 2)
  for (const failure of failed) {
    assert.equal(failure.tag, "E_OWNED")
    assert.ok(failure.fix.includes(`adopt: "${failure.key.includes(".dns.") ? zone + "/" : ""}${id}"`))
  }
  p.write("thermite.js", source(true))
  await p.stage("apply")
  assert.equal(Object.keys(p.state().rows).length, 2)
  await p.stage("refresh --check")
  assert.ok(api.calls.every(r => r.method === "GET"))
})
