// The program of bindings.js after an edit: the bindings change, and the Worker is updated where it is.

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
      region: "us-east-1",
      audience: "sts.amazonaws.com",
    },
    ANALYTICS_GCP: {
      type: "federated_credential",
      provider: "gcp",
      workloadIdentityProvider: "projects/123456789012/locations/global/workloadIdentityPools/workers/providers/cloudflare",
      serviceAccount: "analytics@my-project.iam.gserviceaccount.com",
      subject: "analytics@example.com",
      scopes: ["https://www.googleapis.com/auth/cloud-platform"],
    },
    CLOUD_RUN: {
      type: "federated_credential",
      provider: "gcp",
      workloadIdentityProvider: "projects/123456789012/locations/global/workloadIdentityPools/workers/providers/cloudflare",
      serviceAccount: "orders-caller@my-project.iam.gserviceaccount.com",
      targetUrl: "https://orders-123456789012.us-central1.run.app",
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
      audience: "https://api.staging.example.com",
      alg: "RS256",
      typ: "oauth-wag+jwt",
    },
  },
})

return { name: script.name }
