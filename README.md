# Payment Systems E2E Testing (ISO 20022 & Playwright)

End-to-End (E2E) test automation suite built with **Playwright** and **TypeScript**, simulating a multi-layered payment processing pipeline (Channels, API Gateway, Payment Hub, Format Conversion & Rails, Beneficiary Bank, and Downstream Reconciliation/Reporting).

## Project Structure

```text
ing-e2e-prep/
├── .github/                  # CI/CD workflows (GitHub Actions)
├── mock/
│   └── payment-server.cjs    # Local payment simulator & stub server (HTTP + ISO 20022 lifecycle)
├── tests/
│   ├── api/
│   │   └── payments.api.spec.ts  # API, state machine, ISO 20022 & format conversion tests
│   ├── ui/
│   │   └── transfer.ui.spec.ts   # End-to-end UI transfer & status verification tests
│   └── support/
│       └── helpers.ts            # Payload builders, UETR/EndToEndId & assertion helpers
├── playwright.config.ts      # Playwright configuration (projects, reporter, trace settings)
├── tsconfig.json             # TypeScript & Node.js compiler configuration
└── package.json


clear
cat << 'EOF' > README.md
# Payment Systems E2E Testing (ISO 20022 & Playwright)

End-to-End (E2E) test automation suite built with **Playwright** and **TypeScript**, simulating a multi-layered payment processing pipeline (Channels, API Gateway, Payment Hub, Format Conversion & Rails, Beneficiary Bank, and Downstream Reconciliation/Reporting).

## Project Structure

```text
ing-e2e-prep/
├── .github/                  # CI/CD workflows (GitHub Actions)
├── mock/
│   └── payment-server.cjs    # Local payment simulator & stub server (HTTP + ISO 20022 lifecycle)
├── tests/
│   ├── api/
│   │   └── payments.api.spec.ts  # API, state machine, ISO 20022 & format conversion tests
│   ├── ui/
│   │   └── transfer.ui.spec.ts   # End-to-end UI transfer & status verification tests
│   └── support/
│       └── helpers.ts            # Payload builders, UETR/EndToEndId & assertion helpers
├── playwright.config.ts      # Playwright configuration (projects, reporter, trace settings)
├── tsconfig.json             # TypeScript & Node.js compiler configuration
└── package.json
