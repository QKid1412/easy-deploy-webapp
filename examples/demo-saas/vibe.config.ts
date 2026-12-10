/**
 * vibe-deploy project configuration.
 *
 * This file describes WHICH services this project uses - never HOW to
 * authenticate with them. Credentials live in your OS keychain and are managed
 * with `vibe-deploy setup`, so this file is safe to commit.
 *
 * Commands:
 *   vibe-deploy deploy --dry-run   preview the deployment plan
 *   vibe-deploy deploy             deploy to production
 *   vibe-deploy status             inspect local + remote state
 *   vibe-deploy doctor             diagnose configuration problems
 */

export default {
  version: 1,
  projectName: "demo-saas",
  deployment: {
    provider: "vercel",
    framework: "nextjs"
  },
  services: {
    github: true,
    database: "neon",
    orm: "drizzle",
    payments: "stripe",
    storage: "r2",
    email: "resend"
  },
  github: {
    visibility: "private",
    createIfMissing: true,
    defaultBranch: "main"
  },
  database: {
    neon: {
      projectName: "demo-saas",
      region: "aws-us-east-2",
      branch: "main",
      previewBranch: "preview",
      databaseName: "neondb",
      pooled: true
    }
  },
  payments: {
    stripe: {
      environment: "test",
      createProducts: true,
      products: [
        {
          key: "pro",
          name: "Demo SaaS Pro",
          description: "Everything in the demo, billed monthly.",
          prices: [
            { amount: 1900, currency: "usd", interval: "month", nickname: "Pro monthly" },
            { amount: 19000, currency: "usd", interval: "year", nickname: "Pro yearly" }
          ]
        }
      ],
      webhook: {
        enabled: true,
        path: "/api/stripe/webhook",
        events: [
          "checkout.session.completed",
          "customer.subscription.created",
          "customer.subscription.updated",
          "customer.subscription.deleted",
          "invoice.payment_succeeded",
          "invoice.payment_failed"
        ]
      }
    }
  },
  storage: {
    r2: {
      bucket: "demo-saas-files",
      publicAccess: "private",
      createIfMissing: true
    }
  },
  email: {
    resend: {}
  },
  migrations: {
    enabled: true,
    directory: "drizzle",
    generate: true,
    allowDestructive: false,
    backup: true,
    keepBackups: 2
  },
  healthCheckPath: "/api/health"
};
