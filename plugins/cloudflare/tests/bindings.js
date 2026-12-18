// A case of "thermite plugin test": a Worker with federated credential and OIDC token bindings, run against the
// fake only because Cloudflare enables federated credential bindings per account.

const cloudflare = thermite.plugin("./plugins/cloudflare", { accountId: "00000000000000000000000000000001" })

const script = cloudflare.workers.Script("case", {
  name: "thermite-test-script",
  content: "export default { fetch() { return new Response(\"ok\") } }",
  main: "index.js",
  compatibilityDate: "2026-11-01",
  bindings: {
    ORDERS_AWS: {
      type: "federated_credential",
      provider: "aws",
      roleArn: "arn:aws:iam::123456789012:role/orders-worker",
      region: "eu-west-1",
      audience: "sts.amazonaws.com",
    },
    ANALYTICS_GCP: {
      type: "federated_credential",
      provider: "gcp",
      workloadIdentityProvider: "projects/123456789012/locations/global/workloadIdentityPools/workers/providers/cloudflare",
      serviceAccount: "analytics@my-project.iam.gserviceaccount.com",
      scopes: ["https://www.googleapis.com/auth/bigquery"],
    },
    CLAUDE: {
      type: "federated_credential",
      provider: "anthropic",
      organizationId: "00000000-0000-0000-0000-000000000000",
      federationRuleId: "fdrl_01example",
      serviceAccountId: "svac_01example",
      workspaceId: "wrkspc_01example",
    },
    OPENAI: {
      type: "federated_credential",
      provider: "openai",
      identityProviderId: "idp_test",
      serviceAccountId: "svcacct_test",
    },
    API_TOKEN: {
      type: "oidc_token",
      audience: "https://api.example.com",
      alg: "ES256",
      typ: "JWT",
    },
  },
})

return { name: script.name }
