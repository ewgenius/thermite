# The plugins in this repository

The Blood host runs JavaScript plugins on psychoscript. A plugin is a folder with a manifest, type data, a pure `plan()` and a driver written against the standard library (`docs/design/v3/api.md`, section 9). The engine has no special case for any of them.

- **`command`, `http` and `build` ship with the binary, and so do `random` and `file`.** It carries their files, `thermite lock` resolves `thermite:<name>` to them and pins their content hash like any other plugin's, and their version is the binary's.
- **`aws`, `cloudflare`, `github` and `latitude`** live in this repository. Use a bare name (`aws` means `github.com/anomalyco/thermite/plugins/aws`, `aws@dev` selects a ref), a GitHub path, a relative folder like `./plugins/aws`, or a direct HTTPS link to a plugin tarball like `https://example.org/aws.tgz`. Commit `thermite.lock` so every checkout uses the same code.

```js
const random = thermite.plugin("thermite:random", {})
const file = thermite.plugin("thermite:file", {})
const command = thermite.plugin("thermite:command", {})
const http = thermite.plugin("thermite:http", {})
const build = thermite.plugin("thermite:build", {})
const cloudflare = thermite.plugin("github.com/anomalyco/thermite/plugins/cloudflare@dev", { accountId: "00000000000000000000000000000001" })
const github = thermite.plugin("github.com/anomalyco/thermite/plugins/github@dev", {})
const latitude = thermite.plugin("github.com/anomalyco/thermite/plugins/latitude@dev", {})
const aws = thermite.plugin("aws")
```

Of the shipped plugins only `http` has config, a token, and it is optional: each can be loaded with the source alone. `examples/` has programs that use every plugin here, and `thermite schema <type>` prints a type's props and outputs.

After changing a shipped plugin, run `node blood/scripts/embed.mjs` to regenerate `blood/thermite/embedded.blood`. Build with `./scripts/build.sh` and use `blood/out/thermite` for the commands below.

Every plugin here carries its tests in `tests/`, and `thermite plugin test plugins/<name>` runs them. The shipped ones have no API, except `http`, and run their cases on this machine (`"local": true`). `http` runs its own against a fake of a small webhook API, which its driver reaches through `HTTP_PROXY`.

## Writing a plugin

Keep all services in one plugin. For large catalogs, `thermite lock` validates
the whole package and indexes `types.json`. Ordinary runs read and verify only
the definitions they use. Run `thermite lock` once on an existing project to
enable this. Commit the updated lockfile, not the local index. Use
`thermite schema aws.s3.Bucket` for a single definition or `thermite schema aws`
for the complete catalog.

`thermite plugin new <name> --from <openapi.json or its URL>` writes `plugins/<name>` from an API's OpenAPI 3 description: the schemas of every resource the description has, a driver that handles every type from the operations its data names, a fake of the API and a test per type. `--only /widgets` keeps the paths that hold a text. The folder loads and passes its tests as it is, and its `README.md` says what the description couldn't: what really replaces a resource, what is secret, which failures deserve a tag.

A type says in `types.json` how long each of its operations may take, as a Terraform provider gives a resource its default timeouts: `"timeouts": { "create": "30m", "delete": "10m" }`, each a duration in `h`, `m`, `s` and `ms`. A program's option `timeouts` goes over it for one resource, and an operation that neither names has the engine's limit of 2h on one call. A call past its timeout fails with `E_TIMEOUT` and keeps its intent, as a crash does (D40): give a type that waits for something slow a timeout that fits it.

`thermite plugin fake plugins/<name>` serves that fake on its own, until the command is stopped, and prints where: `{ plugin, address, base, token }`, the address and the variables that point the plugin's driver at it. A program is tried against a fake that way, command by command, and a test shows what a case can't: a failure, a refusal, a resource that is somebody else's.

`thermite plugin test plugins/<name>` runs a plugin's own tests: the checks of the folder, then every program in `tests/` through plan, apply, a plan that has to be empty, a refresh that has to find nothing, the update in `<case>.update.js` when there is one, and a destroy. Without a flag the cases run against `tests/fake.js`, which the binary serves on a port of this machine: a pure `handle(request, state)` in one file, which returns `{ status, headers, body, state }`. `tests/test.json` names the variables the driver reads the API's address and its credential from, or says `"local": true` for a plugin with no API. With `--live` the cases run against the API itself, with this machine's credentials, in a project named `thermite-test`. A case that `tests/test.json` names under `fakeOnly` is passed over there, whoever asks: what it makes costs money, or can't be undone. `--only <text>` keeps the cases whose names hold a text. `plugins/github` is tested both ways.

Beside its life, each case is held to what a plugin owes the engine in production, and a step that fails says what it found and how to fix it (`docs/design/v3/api.md`, section 9.7):

- **schema:** every output the driver returns, every read's result and what the driver's read of a resource says is live fit `types.json`;
- **plan purity:** `plan()` gives the same answer to the same input, reaches for nothing only a driver has, and answers for a prop that isn't known yet or is a secret without failing or refusing;
- **replace:** a change of each prop of each type plans a replace for a prop marked `replace` and an update for any other, and an update that is applied lands;
- **adopt:** the same stack with its state lost adopts what the case made by its physical IDs, with nothing to change, and an empty plan after. Then, of one resource of each type, the program declares another value of a prop that replaces it: the adoption plans `adopt` and `replace`, and against the fake or on this machine, unless the program reads the resource, the apply finishes, what was taken over is gone, and the next plan is empty;
- **drift:** what the update changes in place, changed outside the stack, is what a refresh reports, and the next plan puts it back;
- **crash:** against the fake, a run killed right after each write the API carried out, for up to three resources of each type, and the run after it finds what that one made and makes nothing twice;
- **twice:** every create, update and delete, of up to three resources of each type, made twice in a row, as the run after a crash makes it: the second succeeds or does nothing. A run that fails stops it, one that fails as `tests/test.json` says it will too.

A create gets a `nonce` beside `recovering` (D45): random, written into the intent before the call, the same for the run after a crash and new for the next create of the resource. Send it as the create's client token or idempotency key, and the create sent again after a crash answers what the first one made: the way to find again a resource the API names and that has no name or tags of its own. An update and a delete get `null`.

A crash is made the way the journal knows one: the run writes nothing more after a chosen call, or, against the fake, after the API carried out a chosen write, and the next run finds the intent. A type whose API gives no way to tell what an interrupted create made from anything else is named in `tests/test.json` under `unrecoverable`, with why: the report says what crash and twice found of it, and they don't fail. An output only the run that made a resource knows, such as what a setting was before the stack took it over, is named under `history`, by type, with why: an adoption and a create that recovers from a crash record what is live, and adopt and crash don't compare it. `--quick` runs the cases' lives and nothing more. `thermite plugin fake` serves a fake with the same harness: `GET` and `PUT /__thermite/state` read and change what it holds behind the plugin's back, `GET /__thermite/log` lists what it answered, and `POST /__thermite/lose` with `{ "write": n }` carries out a write and loses its answer.

## random

A random value is made once, when its resource is created, and kept in state. It changes only when a prop changes, which replaces the resource. `keepers` is a prop for that: any value, and a change to it makes a new random value.

| Type | Props | Outputs |
|---|---|---|
| `random.Id` | `byteLength` (1 to 1024), `prefix`, `keepers` | `hex`, `base64url` |
| `random.String` | `length` (1 to 4096), `upper`, `lower`, `numeric`, `special`, `overrideSpecial`, `keepers` | `result` |
| `random.Password` | the same as `random.String` | `result`, a secret |
| `random.Uuid` | `keepers` | `result` |
| `random.Integer` | `min`, `max`, `keepers` | `result` |

- Every character class is on unless a prop turns it off. `overrideSpecial` replaces the special characters.
- A password is drawn in the host and never enters a VM. The program gets a handle, the plan and state a fingerprint.
- `plan()` refuses what makes no sense: a length of 0, every class off, an empty range. A prop that isn't known at plan is refused in the pass of the apply that knows it, before anything is made.

## file

`file.File` is a file on this machine. A relative path is relative to the stack's directory.

| Prop | |
|---|---|
| `path` | Required. A change replaces the file: the new one is written, then the old one is removed |
| `content` | Required. Text. It may hold a secret, which is then written to the file and kept out of the plan and state |
| `mode` | Octal digits as a string, such as `"0600"`. A mode the program doesn't declare isn't managed |

The output is `path`, known at plan. It says it came from the file (`docs/design/v3/executable-model.md`, section 3.1): a command that takes it waits for the file.

- The path is the file's physical ID: `adopt: "<path>"` takes a file that exists into state.
- A create that finds a file it didn't write stops with `E_OWNED`. A file that already holds exactly the declared content is taken as it is.
- An update that finds the file gone stops with `E_RESOURCE_GONE`. `thermite refresh` reports a file that was edited, removed or given another mode. Content that holds a secret isn't compared.
- Errors: `file.NotAFile`, `file.AccessDenied`, `file.Failed`.

`file.getFile({ path })` and `file.findFile({ path })` are reads: they run at plan and return `{ path, content, size }`. `findFile` returns `null` when nothing is there, and for `getFile` that is an error.

## command

`command.Command` runs a command as part of a deploy. It is an effect: it runs when it is created and again when a prop changes, never on a deploy that changes nothing and never during a plan. A command that a crash interrupted runs again on the next apply, so it has to be safe to run twice.

| Prop | |
|---|---|
| `run` | Required. The program and its arguments, as a list. There is no shell unless the program is one |
| `cwd` | The directory to run in, relative to the stack's directory |
| `env` | The child's environment, as text. A value may be a secret |
| `inherit` | Names of this machine's variables to pass on, such as `["HOME"]` |
| `stdin` | Text for the command's input. It may be a secret |
| `triggers` | Any value. A change to it runs the command again |
| `destroy` | A command to run when the resource is deleted, with the same directory and environment |

The outputs are `exitCode`, `stdout` and `stderr`, without the newlines at their end.

- The child gets `PATH`, what `inherit` names and what `env` declares. Nothing else of this machine's environment reaches it.
- A secret the command was given is taken out of what it prints before the output is recorded.
- Errors: `command.Failed` (a non-zero exit or a signal, with the last lines the command printed), `command.NotFound`, `command.TimedOut`.
- Order a command after something it takes no value from, or only a value that is known at plan such as a file's path, with the option `dependsOn`.

## http

`http.Request` is a request that is made as part of a deploy: a webhook to register, a cache to warm, an API thermite has no plugin for. It is an effect, like a command: it is sent when it is created and again when a prop changes, never on a deploy that changes nothing and never during a plan. A request that a crash interrupted is sent again on the next apply, so it has to be safe to send twice.

| Prop | |
|---|---|
| `url` | Required. An `http:` or `https:` URL. It may hold a secret, which goes in percent-encoded |
| `method` | `GET`, `HEAD`, `POST`, `PUT`, `PATCH` or `DELETE`. Left out, it is `POST` with a body and `GET` without |
| `headers` | By name, as text. A value may be a secret |
| `body` | Text, sent as it is |
| `json` | Any value, sent as `application/json`. A secret in it is escaped as JSON takes it. A request has `body` or `json`, not both |
| `expect` | `{ status: 201 }` or `{ status: [200, 204] }`. Left out, any 2xx will do |
| `timeoutMs` | How long the answer may take |
| `triggers` | Any value. A change to it sends the request again |
| `destroy` | A request to send when the resource is deleted: `{ url, method, headers, body, json, expect }` |

The outputs are `status`, `headers` and `body`, the first mebibyte of it as text. They are kept in state: don't read a secret out of an answer this way.

- The config has one field, `token`, a secret handle: `thermite.plugin("thermite:http", { token: thermite.secret("API") })`. It goes with every request of the instance as `Authorization: Bearer`, unless the request has that header itself.
- Errors: `http.Failed` (an answer the request didn't expect, with the start of what the server said), and `http.Unreachable` and `http.TimedOut`, which may pass: the option `retry: { attempts: 3 }` sends the request again for those.
- `http.get({ url, headers })` and `http.find({ url, headers })` are reads: a `GET` at plan, whose answer the plan pins. They return `{ status, headers, body, json }`, with `json` the parsed body when the answer says it is JSON. A 404 is `null` from `find` and an error from `get`, and any other answer than a 2xx is `E_READ_FAILED`. A read's arguments can't hold a secret: the instance's token is how a read authenticates.

## build

`build.Build` is a build that runs on this machine as part of a deploy, so that one `thermite apply` builds and deploys. It runs in apply and never in a plan.

| Prop | |
|---|---|
| `command` | Required. The program and its arguments, as a list |
| `output` | Required. The file or the directory the build makes, as a path from `cwd` |
| `cwd` | The directory to run in, relative to the stack's directory |
| `env` | The build's environment, as text. A value may be a secret |
| `inherit` | Names of this machine's variables to pass on, such as `["HOME"]` |
| `inputs` | What the build reads, as any value: `[thermite.asset("web/src"), thermite.asset("web/package.json")]`. An asset is the content hash of a file or a folder, taken at plan |
| `timeoutMs` | How long the build may run |

| Output | |
|---|---|
| `key` | A digest of the command, the directory, the environment and the inputs. Known at plan: a build whose key didn't change is not a change |
| `path` | Where the output is, from the stack's directory. Known at plan |
| `hash` | The content hash of the output, known once the build ran. What is deployed from the build takes it as a prop: it comes after the build, and changes when the output does |

- **The key decides whether a build runs.** A plan with another key shows the build as an update, and apply runs it. Beside the output the driver leaves a note, `<output>.thermite-build.json`, with the key and the hash of what it made. A build whose key is the note's, and whose output still has that hash, is not run again: another stage with the same inputs, or an apply after a crash. Keep the note out of version control.
- What a build inherits from the machine's environment is not in its key: a plan doesn't read the machine. Name what matters in `env` or in `inputs`.
- A secret in `env` is in the key by its fingerprint, never by its value.
- `thermite refresh` finds an output that was changed or removed: its hash is an output a deploy puts back, so after `refresh --write` the next apply builds again.
- A destroy leaves what was built where it is, and removes the note.
- Errors: `build.Failed` (a non-zero exit or a signal, with the last lines the build printed), `build.NotFound`, `build.TimedOut`, and `build.NoOutput` when the build ran and `output` isn't there.

## cloudflare

Cloudflare's API as resource types: zones and their settings, DNS records, tunnels, a zone's rulesets, R2 buckets, KV namespaces, D1 databases, and Workers with their addresses, written by hand, and the rest of what Cloudflare's API makes, generated by the plugin factory (`docs/factory.md`): Pages, Queues, Workers' secrets and cron triggers, Access, firewall rules, certificates, load balancers, Email Routing, Hyperdrive, Vectorize, AI Gateway and some 340 more, with some 680 reads. `COVERAGE.md` lists every one with how far it is verified. `examples/cloudflare` deploys a small app with it, and `examples/dns-cloudflare-latitude` points a zone's names at a server.

### Config and credentials

| Field | Class | |
|---|---|---|
| `accountId` | target | The account everything under the instance lands in. Left out, it is pinned from the token on a stage's first deploy, when the token reaches exactly one account |
| `apiToken` | access | The API token, as a secret handle: `thermite.secret("cloudflare")`, or a field of a secret read. A literal is refused |

The credential chain is the plugin's own: `apiToken` from the config, then `CLOUDFLARE_API_TOKEN` from the environment. Either way the driver holds a handle, and the host puts the token into the request's header as it leaves the process.

- **The token is checked by listing the accounts it reaches.** No token is `E_NO_CREDENTIALS`, one Cloudflare refuses is `E_CREDENTIALS_REJECTED`, and one that doesn't reach the declared account is `E_WRONG_ACCOUNT`.
- **A token that reaches several accounts needs `accountId`.** Without it nothing says which account a stack belongs to: `E_CREDENTIALS_AMBIGUOUS`, with the accounts listed.
- **A zone has to be in the instance's account.** A record or a route names a zone ID and nothing else, so the driver reads the zone before it touches anything in it. A zone of another account the same token reaches is `cloudflare.WrongAccount`.
- **`CLOUDFLARE_BASE_URL`** points the plugin at another server that speaks the API, as it does for Cloudflare's SDKs. The tests use it.

### Types

| Type | Props | Outputs | Physical ID, for `adopt` |
|---|---|---|---|
| `cloudflare.zones.Zone` | `name` (required), `type`, `paused` | `id`, `nameServers`, `createdOn` | the zone ID |
| `cloudflare.zones.Setting` | `zoneId`, `setting`, `value` (required) | `initialValue` | `<zone ID>/<setting>` |
| `cloudflare.dns.Record` | `zoneId`, `name`, `type` (required), `content` or `data`, `ttl`, `proxied`, `priority`, `comment`, `tags`, `settings` | `id`, `fqdn`, `proxiable`, `createdOn` | `<zone ID>/<record ID>` |
| `cloudflare.tunnels.Tunnel` | `name`, `configSrc`, `tunnelSecret` | `id`, `name`, `cname`, `token` (a secret), `createdAt` | the tunnel ID |
| `cloudflare.tunnels.Config` | `tunnelId`, `ingress` (required), `catchAll`, `originRequest` | none | the tunnel ID |
| `cloudflare.rulesets.Ruleset` | `zoneId`, `phase`, `rules` (required), `name`, `description` | `id` | `<zone ID>/<phase>` |
| `cloudflare.r2.Bucket` | `name`, `location`, `jurisdiction`, `storageClass` | `name`, `location`, `jurisdiction`, `creationDate` | the name. `<jurisdiction>/<name>` in a jurisdiction |
| `cloudflare.kv.Namespace` | `title` | `id`, `title`, `supportsUrlEncoding` | the namespace ID |
| `cloudflare.d1.Database` | `name`, `primaryLocationHint`, `jurisdiction`, `readReplication` | `id`, `name`, `createdAt`, `version` | the database ID |
| `cloudflare.workers.Script` | `compatibilityDate` (required), `code` or `content`, `main`, `name`, `bindings`, `compatibilityFlags`, `logpush`, `observability`, `placement`, `limits`, `tags` | `name`, `etag` | the script's name |
| `cloudflare.workers.Subdomain` | `script` (required), `enabled`, `previewsEnabled` | `url` | the script's name |
| `cloudflare.workers.Route` | `zoneId`, `pattern` (required), `script` | `id` | `<zone ID>/<route ID>` |
| `cloudflare.workers.Domain` | `hostname`, `script`, `zoneId` (required) | `id`, `zoneName` | the domain ID |

Reads, which run at plan: `zones.getZone({ name })` and `zones.findZone({ name })` (a zone of the instance's account), `zones.getSetting({ zoneId, setting })`, `dns.findRecords({ zoneId, name, type })` (a zone's records, each with what adopts it), `tunnels.getTunnel({ name })` and `tunnels.findTunnel({ name })`, and `workers.getSubdomain()` (the account's workers.dev subdomain), written by hand, and the reads the factory generated (below).

**Generated reads.** The factory makes a read of every data source of Pulumi's whose resource is a type of the plugin, from that type's data, and `lib/reads.js` runs them: `get<Type>` and `find<Type>` read one item by the parameters of its path (`queues.getQueue({ queueId })`, `kv.findNamespace({ namespaceId })`, `r2.getBucket({ bucketName })`), and `find<Types>` reads a list, by the parameters of its path and the filters Cloudflare's description names (`queues.findQueues({})`, `lists.findItems({ listId, search })`, `zones.findZones({ name })`). A read answers with what its type reports, outputs and props, in the program's spelling, and never with a secret. A list that the account isn't a part of the path of, as the zones are, is of the instance's account unless the program names another. `COVERAGE.md` lists every read with how far it is verified: a read is run by the case of the resource it reads.

**Generated types.** Every other type of the plugin was generated by the factory from Cloudflare's description, with what Pulumi's schema says of it and what live tests found, and runs on one driver, `lib/generic.js`, from the data under `driver` in its entry of `types.json`. `thermite schema <type>` prints one, and `COVERAGE.md` says which are verified against Cloudflare itself (live-verified), against the plugin's fake only (fake-verified), and why one is kept to the fake: it costs money, needs a plan the dev account doesn't have, or changes what the whole account shares.

- A type is `cloudflare.<group>.<Type>`, after Pulumi's name for the resource: `queue` is `cloudflare.queues.Queue`, `zero_trust_access_application` is `cloudflare.access.Application`. Props and outputs are the API's fields in camelCase, at every depth; the keys of a map the program names are never respelled.
- A path parameter is a prop that replaces the resource: `zoneId`, `scriptName`, `queueId`. The account is the instance's.
- The physical ID, for `adopt`, is the item's own ID, after the parameters above it: a queue's ID, `<zone ID>/<rule ID>` for a firewall rule, `<project name>/<domain>` for a Pages domain.
- A resource the program names by a `name` is named by thermite when the program leaves it out. A create looks for one of that name first: one that an interrupted run made is taken over, one this stack didn't make stops with `E_OWNED`.
- A setting that is always there, such as a zone's tiered caching, is taken over, and what it was is recorded as `initialValue` and put back when the resource is deleted. A setting that is adopted, or that a create recovering from a crash finds already as the program says, has nothing to put back: nothing live says what it was, so `initialValue` is `null`, and deleting the resource leaves the setting as it is.
- A generated type whose ID Cloudflare chooses, and that has no name, is looked for by a create that recovers from a crash in its list, by what the program declares: the item whose fields are what the program says is the one the interrupted run made, and several such items are refused (`cloudflare.Conflict`), not guessed at. `tests/test.json` names under `unrecoverable` the types that can't be found that way, with why: those with no list, with nothing Cloudflare reports but flags and numbers, or whose earlier item of the same props isn't the one the program asks for.
- A field Cloudflare never reports back, a secret most often, is compared as the program declares it, and `types.json` marks it `writeOnly`: an adoption takes the program's value for it rather than compare it, and the plan says so under `uncompared` (D46). An output Cloudflare shows only when the resource is made, such as a service token's secret, stays what it was.
- An item Cloudflare never deletes, such as a Worker's version, is archived: deleting the resource forgets it and leaves it (`delete: { "kind": "archive" }`).
- What a generated type does differently from what Cloudflare's description says is a patch in `factory/cloudflare/patches`, found by a live test, and the type and the fake are generated again with it.

**Names.** A bucket, a namespace, a database or a Worker whose name the program leaves out is named by thermite, after the project, the stage and the resource's ID. Then the name is known after apply, and it flows into what uses it. A name the program gives is known at plan, and says it came from the resource (`docs/design/v3/executable-model.md`, section 3.1): what takes it waits for the resource.

**Zones and their settings.**

- `zones.Zone` is a domain whose DNS Cloudflare hosts. Cloudflare makes a zone for a domain somebody has registered: another name fails with `cloudflare.zones.NotRegistered`. `paused` changes in place. `name` and `type` replace the zone, and **deleting a zone deletes every record and every setting in it**: mark one `protect: true`.
- A zone that exists is adopted by its ID: `cloudflare.zones.Zone("site", { name: "example.com" }, { adopt: zones.getZone({ name: "example.com" }).id })`. A create that finds the zone in the account stops with `E_OWNED` and that ID.
- `zones.Setting` is one setting of a zone: `{ zoneId, setting: "ssl", value: "strict" }`, `{ setting: "always_use_https", value: "on" }`, `{ setting: "min_tls_version", value: "1.2" }`. What `value` takes depends on the setting, and the schema has it for each of the 67: a word of a list, a number, or a structure, whose fields are spelled in camelCase and managed one by one (`security_header: { strictTransportSecurity: { enabled: true, maxAge: 31536000 } }`). A wrong word is an error at plan.
- **A setting is always there.** Making the resource takes the setting over and records what it was, as the output `initialValue`, and deleting the resource puts that back. `retain: true` leaves it as it is. An adopted setting, and one whose create a crash interrupted after it changed the setting, record `initialValue` as `null`: what the zone had before isn't known, and deleting the resource leaves the setting as it is.

**DNS records.**

- The value is `content` for most types and `data` for the structured ones (SRV, CAA, HTTPS and others): `data: { priority, weight, port, target }`. `thermite schema` shows what `data` is made of for each record type, and a wrong field is an error at plan with the names the type has.
- `name` is a full name, a name relative to the zone, or `"@"`.
- A change of `type` or `zoneId` replaces the record, destroy-first: a CNAME shares its name with nothing.
- `plan()` refuses what Cloudflare would refuse, and what it would quietly change: a record type it can't proxy with `proxied: true`, a `ttl` on a proxied record (Cloudflare answers with 1, and the record would differ from the program for ever), a TTL out of range, an MX without a priority.
- `tags` need a zone on a plan that has room for them: on the free plan a record with tags fails with `cloudflare.dns.TagsOverQuota`.
- **A zone that was made by hand is taken over by a loop over a read.** `dns.findRecords({ zoneId })` gives every record with `adopt`, the ID to adopt it by, and `props`, the props that declare it as it is. The plan shows one adoption per record and no change, and the apply writes the rows and asks Cloudflare for nothing. The records are read sixteen at a time, with two requests each: Cloudflare takes 1,200 requests in five minutes, so a zone of more than a few hundred records is taken over in parts, by `type`.

  ```js
  const zone = cloudflare.zones.getZone({ name: "example.com" })
  for (const record of cloudflare.dns.findRecords({ zoneId: zone.id })) {
    cloudflare.dns.Record(`${record.name}/${record.type}/${record.id}`, record.props, { adopt: record.adopt })
  }
  ```

  A record's logical ID is the program's to choose, and has to be the record's own: its name and type are not, because a zone holds several records of one name and type. Once the rows exist, a record is declared by hand under the same ID, without `adopt`, and the loop skips it.

**Tunnels.**

- `tunnels.Tunnel` is a Cloudflare Tunnel: `cloudflared` runs beside a service, connects out to Cloudflare, and a hostname is pointed at the tunnel. `configSrc: "cloudflare"` makes one whose rules `tunnels.Config` manages. A tunnel is made as that or as `"local"`, so a change replaces it. A change of `name` renames it where it is.
- **`token` is what runs the tunnel:** `cloudflared tunnel run --token`. It is a secret output: a handle in the program, ciphertext in state, also for a tunnel that is adopted. `cname` is `<tunnel ID>.cfargotunnel.com`, what a DNS record points at:

  ```js
  const tunnel = cloudflare.tunnels.Tunnel("edge", { configSrc: "cloudflare" })
  cloudflare.tunnels.Config("edge", { tunnelId: tunnel.id, ingress: [{ hostname: "app.example.com", service: "http://localhost:8080" }] })
  cloudflare.dns.Record("app", { zoneId: zone.id, name: "app", type: "CNAME", content: tunnel.cname, proxied: true })
  ```

- `tunnels.Config` is the tunnel's configuration: `ingress`, the rules in order, each a `hostname`, a `service`, and optionally a `path` and an `originRequest`. The API wants a last rule that takes every request no other does. Here that is the prop `catchAll`, and `"http_status:404"` when left out. A tunnel has one configuration: a create that finds rules it didn't write stops with `E_OWNED`. Deleting it leaves the tunnel without a rule.
- A tunnel that a `cloudflared` is still connected to is not deleted by Cloudflare. The driver cleans up the connections and deletes once more. With a `cloudflared` still running that fails with `cloudflare.tunnels.InUse`.

**Rulesets.**

- `rulesets.Ruleset` is the rules of one phase of a zone, which is what replaced page rules: `http_request_dynamic_redirect` for redirects, `http_request_transform` for rewrites, `http_request_cache_settings` for cache rules, `http_request_firewall_custom` for custom firewall rules. A zone has one such ruleset per phase.
- An account's rulesets are the generated `rulesets.AccountRuleset`: its entrypoint of a phase (`kind: "root"`), such as Bulk Redirects' `http_request_redirect`, which every plan has, and custom rulesets on plans that have them. An account has one entrypoint per phase, so a replace deletes the old one first, and a change of `kind` or `phase` replaces it. Its rules are spelled in camelCase at every depth, inside `actionParameters` too, as every generated type's are: `actionParameters: { fromList: { name, key } }`.
- A rule is `{ action, expression, description, enabled, actionParameters }`. What `actionParameters` takes depends on the action, and the schema has it for each of the 21. A rule's own fields are spelled in camelCase, and what is inside `actionParameters` as the API spells it:

  ```js
  cloudflare.rulesets.Ruleset("redirects", {
    zoneId: zone.id,
    phase: "http_request_dynamic_redirect",
    rules: [{
      action: "redirect",
      expression: "(http.host eq \"www.example.com\")",
      actionParameters: { from_value: { target_url: { value: "https://example.com/" }, status_code: 301, preserve_query_string: true } },
    }],
  })
  ```

- Writing a phase's rules replaces the ones that are there. A create that finds rules it didn't make stops with `E_OWNED`: adopt the ruleset by `<zone ID>/<phase>` and declare the rules it has. Deleting the resource deletes the ruleset, and the phase has no rules.

**Workers.**

- The code is `code: thermite.asset(path)`, a file or a folder of built modules, or `content`, the text of one module. A module's kind comes from its extension (`js` and `mjs` are ES modules). `main` names the entry module of a folder, `index.js` when left out. thermite doesn't bundle.
- `bindings` is a map by binding name: `{ CACHE: { type: "kv_namespace", namespaceId: cache.id } }`. The types and their fields are the API's, in camelCase. An unknown type or field, or a missing one, is refused at plan with the nearest names.
- A `secret_text` binding takes a handle and never a literal, and a `plain_text` binding refuses one.
- A `federated_credential` binding authenticates the Worker's requests to AWS, Google Cloud, Anthropic or OpenAI without a key in the Worker: `{ type: "federated_credential", provider: "aws", roleArn, region }`. An `oidc_token` binding gives the Worker a short-lived JWT for one audience: `{ type: "oidc_token", audience, alg }`. `plan()` refuses a provider's missing fields, another provider's fields, and invalid GCP combinations.
- Cloudflare keeps a Worker's secrets across uploads. A secret binding the program declared before and no longer declares is deleted. One it never declared stays: a `workers.ScriptSecret` manages a Worker's secret on its own, and a secret somebody set with wrangler is theirs.
- `workers.Subdomain` is the Worker's address on workers.dev: creating it turns the address on, and deleting it turns it off. `workers.Route` sends a zone's requests that match a pattern to a Worker, and needs a proxied DNS record for the host. `workers.Domain` is a hostname that is the Worker's own: Cloudflare makes its record and its certificate. A change of `script` moves the hostname to the other Worker in place.
- Durable Object migrations, static assets and gradual deployments are not covered.

**Storage.**

- A bucket's `name`, `location` and `jurisdiction`, and a database's `name`, `primaryLocationHint` and `jurisdiction`, replace it: neither can be renamed or moved. A replace is create-first, and what the old one holds is not copied. Under a name the program fixes the new one can't be made beside the old, so for a change of location that keeps the name `plan()` says the old one goes first, and the plan shows the replace as destroy-first. Mark what holds data `protect: true`: a protected resource is never replaced.
- A bucket is deleted empty. One that holds objects fails alone with `cloudflare.r2.BucketNotEmpty`, and the rest of a destroy goes on. Deleting a namespace or a database deletes what is in it.
- R2 keeps the name of a bucket that was just deleted for a minute. A bucket made under it in that minute, as a destroy-first replace makes one, waits until R2 takes it.

**Every change observes, then ensures** (D23).

- A namespace's `title`, a tunnel's `name` and a Worker's `etag` are outputs a deploy puts back (`restore`). A namespace thermite named and somebody renamed shows in a refresh as a changed output, and after `thermite refresh --write` the next plan has the update that renames it back.
- A create looks for the resource first: by its name, its title, a record's value, a route's pattern, a domain's hostname, a tunnel's configuration, a phase's rules. One that an interrupted run made is taken over. One that this stack didn't make stops the create with `E_OWNED`, and the fix has the ID to `adopt` it by.
- An update that finds its resource gone stops with `E_RESOURCE_GONE`.
- A prop the program stops declaring goes back to the API's default, where it has one.

**Drift.** `thermite refresh` reads every resource through the driver and compares what the program declares.

- A value Cloudflare spells its own way is not drift: a full record name for a relative one, a host name without its capitals and its dot, the defaults it adds to a structure.
- A Worker's code is compared by the etag of its upload. Code somebody else uploaded shows as a changed `code`, and the next plan uploads the program's again. A Worker that is adopted has no upload of the stack's to compare with: its modules are downloaded and compared with the ones the program declares, byte for byte, so that adopting the same code plans no upload.
- A workers.dev address that somebody turned off is gone, and the next plan turns it on.

**Errors.** Every type declares `cloudflare.Unauthorized`, `cloudflare.WrongAccount`, `cloudflare.NotFound`, `cloudflare.Conflict`, `cloudflare.InvalidRequest`, and the transient `cloudflare.RateLimited` and `cloudflare.Unavailable`. Some add their own: `cloudflare.zones.ZoneExists`, `cloudflare.zones.NotRegistered`, `cloudflare.dns.RecordExists`, `cloudflare.dns.TagsOverQuota`, `cloudflare.tunnels.NameTaken`, `cloudflare.tunnels.InUse`, `cloudflare.r2.BucketNotEmpty`, `cloudflare.kv.TitleTaken`, `cloudflare.workers.ScriptInvalid`, `cloudflare.workers.RouteExists`, `cloudflare.workers.HostnameInUse`. A message carries Cloudflare's error code and text.

The driver sends a request again when Cloudflare says to wait or doesn't answer: up to five times, with a backoff, honouring `Retry-After`. A POST is sent again only after a 429, when Cloudflare took none of it.

### How it is made

- **`types.json` and `lib/spec.js` are generated.** `node scripts/cloudflare/generate.mjs` reads Cloudflare's OpenAPI description (`github.com/cloudflare/api-schemas`) and `scripts/cloudflare/overlay.mjs`. The description decides names, types and what is required: every prop and output at every depth: what each of the 21 DNS record types takes as `data` and `settings`, what each of the 41 Worker binding types is made of, what each of the 67 zone settings takes as its value, what a rule of each of the 21 actions is made of, the values of the enumerated fields. The overlay decides what a type is made of and what the description can't say: which changes replace, what is secret, the errors, the commit of the description. A name in the overlay that the description doesn't have stops the generator. Don't edit the two files by hand.
- **The rest is written by hand:** `driver.js` and `lib/` (the credential chain, the client with its retries and paging, one file per service), and `plan.js` (the refusals, and the outputs that are known at plan).
- **The generated types are the factory's** (`docs/factory.md`): `node scripts/factory/factory.mjs generate cloudflare` writes their entries into `types.json`, the fake's table of them into `tests/fake.js` between its markers, and a starter case for each. `lib/generic.js` and the generic part of the fake are written by hand. `scripts/cloudflare/generate.mjs` leaves the generated entries where they are.

### Tests

- `plugins/cloudflare/tests` holds the plugin's cases and `fake.js`, a fake of the zones, settings, records, tunnels and rulesets of the API, of the little of Workers, R2, KV and D1 the factory's cases make as parents, and of every generated type, from its table. A generated type's case is `tests/<group>.<Type>.js`, and `tests/test.json` keeps the ones a live test may not touch to the fake (`fakeOnly`). `thermite plugin test plugins/cloudflare` runs every case through its whole life: records of every common type, a tunnel with its configuration and its record, a zone's redirects, its settings, a Worker's hostname that moves to another Worker, a Worker's route that moves to another Worker, a Worker's federated credential and OIDC token bindings, a D1 database, a zone that is made, tags, and a zone of 130 records that is adopted by a loop over a read.
- `--quick` runs just the lifecycle steps. The factory runs the full checks when it verifies a generated type (`docs/factory.md`).
- `scripts/cloudflare/live.sh` runs against the real API, in the account the example names: the example's whole life, the cases that can run there (`records`, `tunnel`, `redirects`, `settings`, `domain`, `database`, `route`), and an adoption of thirty records and a tunnel that the script makes by hand. The zone itself is only ever planned as adopted. It checks that nothing is left and that the zone's settings are what they were. It needs `CLOUDFLARE_API_TOKEN` and is run by hand.
- `node scripts/factory/factory.mjs verify cloudflare <resource> --live` runs a generated type's case against Cloudflare in the same account, sweeps what has the prefix `thermite-test-`, and records the result in `factory/cloudflare/status`.

## github

GitHub's API as resource types: repositories, and the labels, files and Actions variables of one, written by hand, and 51 more the plugin factory generated from GitHub's REST description and Pulumi's GitHub inventory (`docs/factory.md`): webhooks, deploy keys, environments and their variables and deployment policies, milestones, issues, releases, autolinks, topics, Dependabot alerts and security updates, a repository's Actions permissions, branch protection and rulesets, teams and their members, an organization's webhooks, variables, rulesets and settings, and more. `COVERAGE.md` lists every one with how far it is verified, and `plugins/github/README.md` says how they are made and how the driver seals Actions secrets. Its tests are its own: `thermite plugin test plugins/github` runs them.

```js
const github = thermite.plugin("github.com/anomalyco/thermite/plugins/github@dev", {})

const repo = github.Repository("site", { private: true, description: "the site", topics: ["thermite"] })

github.Label("report", { repository: repo.name, name: "bug-report", color: "d73a4a" })
github.File("readme", { repository: repo.name, path: "README.md", content: "# site\n" })
github.ActionsVariable("stage", { repository: repo.name, name: "STAGE", value: thermite.stage })
```

### Config and credentials

| Field | Class | |
|---|---|---|
| `owner` | target | The user or the organization everything under the instance belongs to. Left out, it is pinned from the token on a stage's first deploy: the user the token is of |
| `token` | access | A token, as a secret handle: `thermite.secret("github")`, or a field of a secret read. A literal is refused |

The credential chain is the plugin's own: `token` from the config, then `GITHUB_TOKEN`, then `GH_TOKEN` from the environment, which is where GitHub Actions and the gh CLI keep theirs (`GITHUB_TOKEN=$(gh auth token)`). Either way the driver holds a handle, and the host puts the token into the request's header as it leaves the process.

- **The token is checked by asking GitHub whose it is.** No token is `E_NO_CREDENTIALS`, and one GitHub refuses is `E_CREDENTIALS_REJECTED`.
- **An owner is the token's user, or an organization that user is an active member of.** Any other is `E_WRONG_ACCOUNT`.
- **`GITHUB_API_URL`** points the plugin at another server that speaks the API, as it does for GitHub's own tools: GitHub Enterprise, or a test's fake.

### Types

| Type | Props | Outputs | Physical ID, for `adopt` |
|---|---|---|---|
| `github.Repository` | `name`, `description`, `homepage`, `private`, `hasIssues`, `hasWiki`, `hasProjects`, `deleteBranchOnMerge`, `isTemplate`, `defaultBranch`, `allowSquashMerge`, `allowMergeCommit`, `allowRebaseMerge`, `allowAutoMerge`, `allowUpdateBranch`, `squashMergeCommitTitle`, `squashMergeCommitMessage`, `mergeCommitTitle`, `mergeCommitMessage`, `allowForking`, `webCommitSignoffRequired`, `archived`, `topics`, `autoInit` | `id`, `nodeId`, `name`, `fullName`, `htmlUrl`, `cloneUrl`, `sshUrl`, `defaultBranch` | the name |
| `github.Label` | `repository`, `name`, `color` (required), `description` | `id`, `repositoryId` | `<repository>/<name>` |
| `github.File` | `repository`, `path`, `content` (required), `branch`, `message` | `sha`, `repositoryId` | `<repository>/<path>` |
| `github.ActionsVariable` | `repository`, `name`, `value` (required) | `createdAt`, `repositoryId` | `<repository>/<name>` |

Reads, which run at plan: `getUser()` (whose the token is), and `getRepository({ name })` and `findRepository({ name })` (a repository of the instance's owner).

**Repositories.**

- A repository whose name the program leaves out is named by thermite, after the project, the stage and the resource's ID. One is public unless the program says `private: true`, as it is with the API.
- **A change of `name` renames the repository where it is.** Nothing replaces a repository: no prop of it does. What it holds stays where it is: no label, file or variable is made again.
- **A repository's name and its addresses are known once it exists,** also when the program gives the name, and not again until a rename is done. What is in a repository takes `repo.name`, so it is made after the repository and needs no `dependsOn` (`docs/design/v3/executable-model.md`, section 8).
- `autoInit` makes a repository with a first commit. It says how a repository is made, so `plan()` refuses a change of it on one that exists.
- An archived repository takes no change. The driver unarchives first when the program says so, and archives last.
- **Deleting a repository deletes everything in it.** Mark one that matters `protect: true`. The token needs the scope `delete_repo`.
- A repository is the same one for as long as it has its ID. An update or a delete that finds another repository under the name, after the stack's own was renamed or deleted by hand, leaves that one alone.

**What a repository holds.**

- A label, a file and a variable are in the repository `repository` names, of the instance's owner.
- **Each is in its repository by the repository's ID,** which a repository keeps for as long as it exists. The row records it as `repositoryId`, and the driver reaches the repository by it. So a rename changes nothing of what the repository holds: a rename by the program shows each thing as an update that writes the new name into its row and asks GitHub for nothing, and after a rename by hand a refresh still finds everything, and reports the repository's name and nothing else.
- **Nothing moves from one repository to another.** A change of `repository` to a name that is another repository fails at apply with `github.OtherRepository`, before anything is deleted or made: declare the thing under another ID, and the plan shows the old one deleted and a new one created. `plan()` is pure and can't tell a rename from another repository, so this is found by the driver's look and not at plan.
- A new repository comes with labels of GitHub's own, such as `bug`. Declaring one of those names stops with `E_OWNED`, and the fix has the ID to `adopt` it by.
- A file is written as a commit, to `branch` or else to the repository's default branch, with `message` as the commit's message. Its content is text of up to 1 MB. A change of `message` alone writes nothing, and a file is deleted by a commit as well. A write names the version it found, so a file that changes between the look and the write is not overwritten: the write fails with `github.Conflict`.
- A variable's name is in capitals, as GitHub keeps it. A variable is no secret: an Actions secret is the generated `github.actions.Secret`, whose value is sealed to the repository's key with `crypto.sealedBox` (`plugins/github/README.md`).
- A repository's default branch, merge settings and template flag are settings of it like the others, which its update takes: `defaultBranch` names a branch the repository has, and is set once the repository is made.

**`plan()` refuses what GitHub would refuse or quietly change:** a repository's name with characters GitHub would replace, a topic that isn't one, a label's color with a `#` or in capitals, a file's path that doesn't start at the root, a file over 1 MB, a variable's name in lower case or one that begins with `GITHUB_`.

**Every change observes, then ensures** (D23).

- A create looks for the resource first, by its name. One that an interrupted run made is taken over. One that this stack didn't make stops the create with `E_OWNED`. An update that finds its resource gone stops with `E_RESOURCE_GONE`.
- A repository's name and its addresses are outputs a deploy puts back (`restore`). One that somebody renamed shows in a refresh as changed outputs, and after `thermite refresh --write` the next plan has the update that renames it back.
- A repository that was renamed answers to the name it had: GitHub sends the caller on to the repository itself. The driver follows, within the API, with the request as it was.

**Errors.** Every type declares `github.Unauthorized`, `github.Forbidden`, `github.NotFound`, `github.Conflict`, `github.Invalid`, and the transient `github.Busy`, `github.RateLimited` and `github.Unavailable`. A repository adds `github.repos.NameTaken`, and what a repository holds `github.OtherRepository`. A message carries GitHub's status and what it said.

The driver sends a request again when GitHub says to wait or doesn't answer: up to five times, with a backoff, honouring `Retry-After`. GitHub refuses to rename or delete a repository for a moment after it was made or renamed (`github.Busy`): such a request is sent again up to eight times, which is about a minute. A POST is sent again only when GitHub took none of it. When GitHub fails to answer one, nothing says whether it was taken, so the change is tried again from its look, up to three times, and finds what the first try made.

### Tests

- `plugins/github/tests` holds the plugin's cases and `fake.js`, a fake of the part of the API it uses. `thermite plugin test plugins/github` runs every case through plan, apply, a plan with nothing left, a refresh, its update and a destroy, and the checks beside that: what the driver returns against the schema, a change of each prop, an adoption, a change made by hand, runs killed in the middle of a create and every call made twice. One case leaves the repository's name to thermite and changes everything in place. The other names it, and renames it with a label and a file in it.
- `scripts/github/live.sh` runs the cases against GitHub itself, with `--live`: the plugin's own and the generated types' a live test may touch, then a round of drift: a repository renamed and a label recolored by hand, found by a refresh and put back by an apply. Then a rename by the program, of a repository whose label is on an issue: the label keeps its ID and the issue its label, and the file gets no second commit. It runs under the account of the token, `GITHUB_TOKEN` or gh's, makes only private repositories named `thermite-test-*`, deletes them, and checks that nothing is left. It is run by hand.

## latitude

Latitude.sh's API as resource types, all of it generated by the plugin factory (`docs/factory.md`) from Latitude.sh's
API description: projects, SSH keys, first-boot scripts and tags, bare-metal servers and their deploy config, virtual
machines with their network attachments and backups, private networks and their assignments, elastic IPs and their
BGP sessions, public networks, firewalls and their assignments, block, file and object storage, Kubernetes clusters and
node pools, inference endpoints, sandboxes and baselines: 29 types and 111 reads. `COVERAGE.md` lists every one with how
far it is verified, and `plugins/latitude/README.md` has where it comes from, including the audit that replaced the
plugin written by hand, which drew on Latitude.sh's Terraform provider. `examples/dns-cloudflare-latitude` deploys a
server with it and points a Cloudflare zone's names at it.

**It has never been run against Latitude.sh.** Nobody has given it an API key: every type is verified against the
fake, which is generated from the same description. `scripts/latitude/live.sh` is its first run against the API, and
waits for a key.

```js
const latitude = thermite.plugin("github.com/anomalyco/thermite/plugins/latitude@dev", {})

const project = latitude.projects.Project("project", { provisioningType: "on_demand", environment: "Production" })
const key = latitude.team.SshKey("deploy", { publicKey: "ssh-ed25519 AAAA... deploy" })

const server = latitude.servers.Server("web", {
  project: project.id,
  plan: "c3-small-x86",
  site: "DAL",
  operatingSystem: "ubuntu_24_04_x64_lts",
  sshKeys: [key.id],
  billing: "hourly",
}, { protect: true })

return { ip: server.primaryIpv4 }
```

### Config and credentials

| Field | Class | |
|---|---|---|
| `team` | target | The team everything under the instance belongs to, by its slug. Left out, it is pinned from the API key on a stage's first deploy: a key is of one team |
| `apiToken` | access | An API key, as a secret handle: `thermite.secret("latitude")`, or a field of a secret read. A literal is refused |

The credential chain is the plugin's own: `apiToken` from the config, then `LATITUDESH_AUTH_TOKEN`, the variable
Latitude.sh's documentation has an API key exported as. Either way the driver holds a handle, and the host puts the key
into the request's `Authorization: Bearer` header as it leaves the process.

- **The key is checked by asking Latitude.sh which team it is of.** No key is `E_NO_CREDENTIALS`, one Latitude.sh
  refuses is `E_CREDENTIALS_REJECTED`, and one of another team than the instance names is `E_WRONG_ACCOUNT`.
- **`LATITUDESH_API_URL`** points the plugin at another server that speaks the API: a test's fake.

### Types and reads

A type is `latitude.<area>.<Type>`, the area as Latitude.sh's API reference groups its operations: `projects`,
`team` (SSH keys, user data, tags, members), `servers`, `vms`, `networks`, `storage`, `kubernetes`, `databases`,
`inference`, `sandboxes`, `baselines`, `clusters`. Its props are what the create's attributes are, in the
program's spelling; a prop the update doesn't take replaces the resource, and a prop the read never reports is
compared as the program declares it. The physical ID, for `adopt`, is the item's ID, after the IDs of what it is
under: `fw_.../fwa_...` for a firewall's assignment.

- A server's, a machine's and a key's project, plan and operating system are given by ID or slug, as the description
  says, and read back as the program gave them for as long as they name the same thing.
- **A server costs money from the moment it is asked for.** A create waits until its status is `on`, for up to an
  hour, so its addresses are outputs what points at it can take in the same apply; a status of `failed_deployment`
  fails it. A change of its plan, site, operating system, keys, script or disks is a new server: the update takes its
  hostname, project and billing alone. Mark one that matters `protect: true`.
- User data's `content` is the script as text: the plugin sends it as base64, as Latitude.sh takes it, and reads it
  back as text.
- A tag, a filesystem, a firewall's and a private network's assignments, a machine's network attachment, a member and a
  node group have no read of one at Latitude.sh: the plugin reads each in its list.
- Every type has the reads `get<Type>` and `find<Type>` by its ID, and `find<Types>` by its list's filters
  (`latitude.servers.findServers({ project, hostname })`). What Latitude.sh only reads has reads of its own:
  `latitude.plans.findPlans` and `getPlan`, `latitude.regions.findRegions` and `getRegion`,
  `latitude.plans.findOperatingSystems`, `findVirtualMachinePlans`, `findStoragePlans`, `findKubernetesPlans`,
  `findDatabasePlans` and `findBandwidthPlans`, `latitude.ips.findIps` and `getIp`, `latitude.team.getTeam`,
  `getUserProfile`, `findRoles`, `getRole` and `findTeams`, `latitude.marketplace.findApps` and `getApp`,
  `latitude.kubernetes.findVersions` and `findSites`, and `latitude.inference.findModels`.

**Every change observes, then ensures** (D23): a create that recovers from a crash looks for what the run before made
by what the program declares, and a type whose items nothing the program declares tells apart (an elastic IP, a public
network, a BGP session, an assignment) is named in `tests/test.json` under `unrecoverable`, with why.

**Errors.** Every type declares `latitude.Unauthorized`, `latitude.Forbidden`, `latitude.NotFound`,
`latitude.Conflict`, `latitude.Invalid`, `latitude.Failed`, and the transient `latitude.RateLimited`,
`latitude.Unavailable` and `latitude.Timeout`. A message carries Latitude.sh's status, its error code and what it said.
The driver sends a request again when Latitude.sh says to wait or doesn't answer: up to five times, with a backoff,
honouring the `retry_after` of a rate limit.

### Tests

- `plugins/latitude/tests` holds a case per type, the plugin's own case `reads` (the reads of what Latitude.sh only
  reads, with a tag that takes what they say) and `fake.js`, the factory's fake of the API. `thermite plugin test
  plugins/latitude` runs them.
- **What costs money never runs against Latitude.sh unless asked.** `tests/test.json` keeps every case of a server, a
  machine, an address, storage, a cluster, an endpoint or an assignment to a machine to the fake (`fakeOnly`), and the
  ones that invite a person or need a feature flag, so `thermite plugin test plugins/latitude --live` passes them over
  and `--live --only servers.Server` is refused. A new case that deploys a machine goes on that list in the commit that
  adds it, which `generate` does from the type's cost class.
- `scripts/latitude/live.sh` runs the cases that cost nothing against Latitude.sh with `LATITUDESH_AUTH_TOKEN`, and the
  ones that cost money only with `--costly`, sweeps what has the prefix `thermite-test-` before and after, and checks
  that nothing is left. It has not been run.

## aws

AWS's resources as Pulumi's AWS provider names them (`aws.iam.Role`, `aws.s3.BucketPolicy`, `aws.lambda.Function`),
each driven through its own service's API: SigV4 and the credential chain (environment variables, profiles, IAM
Identity Center logins, roles, web identities) in the plugin's JavaScript, the services' protocols from their Smithy
models. Cloud Control API is excluded by policy, for its latency. `plugins/aws/README.md` has the details,
`COVERAGE.md` how far each resource is verified, and `examples/aws` deploys a function behind its URL that reads a
bucket.

| Field | Class | |
|---|---|---|
| `region` | target | Defaults to `us-east-1`; override with the second argument to `thermite.plugin` |
| `account` | target | Left out, it is pinned from the credentials on a stage's first deploy. Given, the plugin finds the profile of that account |
| `role`, `externalId` | access | A role to assume with the credentials the chain finds |
| `accessKeyId`, `secretAccessKey`, `sessionToken` | access | Keys, the secret ones as handles |
| `profile` | machine | Only through `AWS_PROFILE` |

The core types (IAM roles, users, groups and policies, S3, Lambda, CloudWatch Logs and alarms, DynamoDB, SQS, SNS,
EventBridge, EC2 networking, ECR, ECS clusters, SSM, Route 53 zones and records, API Gateway v2 HTTP APIs) are mapped
onto their services by patches and verified against AWS in the dev account; the rest of what the factory
generated is verified against the plugin's fake. Reads: `aws.getCallerIdentity`, `aws.getRegion`,
`aws.getAvailabilityZones`, `aws.ec2.getVpc`, `aws.ec2.getSubnets`, `aws.ec2.getAmi`, `aws.ssm.getParameter` and
`aws.secretsmanager.getSecretVersion` (their values handles), with a `find` beside the ones that can find nothing.
