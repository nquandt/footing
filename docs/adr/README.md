# Architecture Decision Records

| # | Decision | Status |
| --- | --- | --- |
| [0001](0001-record-architecture-decisions.md) | Record architecture decisions | Proposed |
| [0002](0002-bun-typescript-monorepo.md) | Bun and TypeScript across the stack, one monorepo | Proposed |
| [0003](0003-sqlite-single-writer-with-litestream.md) | SQLite as the only store, single writer, Litestream | Proposed |
| [0004](0004-ports-and-adapters-connector-spi.md) | Ports and adapters; connector SPI with capabilities and connections | Proposed |
| [0005](0005-facts-as-the-collection-assessment-contract.md) | Facts are the contract between collection and assessment | Proposed |
| [0006](0006-rule-packs-as-versioned-data.md) | Rule packs are versioned data | Proposed |
| [0007](0007-agent-work-through-async-agent-run-api.md) | Agent work goes through an async Agent Run API | Proposed |
| [0008](0008-stateless-runners-in-container-apps-jobs.md) | Stateless runners in Container Apps Jobs, fed by a queue | Proposed |
| [0009](0009-azure-container-apps-existing-resource-group-bicep.md) | Container Apps in an existing subscription + resource group, Bicep | Proposed |
| [0010](0010-entra-id-identity-port.md) | Entra ID sign-in through an IdentityProvider port | Proposed |
| [0011](0011-standard-deploy-event.md) | One standard deploy event, with pull adapters mapping into it | Proposed |
| [0012](0012-ownership-resolution-chain.md) | Ownership resolved by a chain of sources, with explicit confidence | Proposed |
| [0013](0013-change-request-identity-user-and-service.md) | Change requests as the user when a person asks, as a service for automation | Proposed |
| [0014](0014-one-spa-with-lenses-over-a-shared-api.md) | One SPA with lenses over a shared API | Proposed |
| [0015](0015-visibility-and-canonical-scoring.md) | Open visibility; canonical scoring; policy tunes nudges, not scores | Proposed |
| [0016](0016-skills-and-content-by-reference.md) | Skills and guidance are shared assets, distributed by reference | Proposed |
| [0017](0017-pi-based-agent-host.md) | A pi-based agent host implements the Agent Run API for the POC | Superseded (2026-12-11) |
| [0018](0018-run-definition-and-owner-judge-direct-call.md) | Agent runs have a definition and an owner; Judge is a direct model call (amended 2026-12-09: Judge is an Agent Plane run; 2026-12-11: an engineer's Draft is an on-behalf-of run) | Proposed |
| [0019](0019-collect-content-from-a-clone.md) | Collect content from a shallow clone; the API for discovery and platform facts | Proposed |
| [0020](0020-built-ins-packs-plugins-and-strategies.md) | Built-in capabilities, shipped packs, plugins, and company and team strategies | Proposed |
| [0021](0021-poc-deploys-like-the-platform-products.md) | The POC deploys like the platform's products: own resource group, tag releases | Accepted |
| [0022](0022-local-judge-and-propose.md) | Judge and propose on the developer's computer, with the GitHub Copilot CLI | Proposed |
| [0023](0023-images-in-ghcr.md) | The images are in the GitHub Container Registry, not in Azure Container Registry | Accepted |

New ADRs copy [`0000-template.md`](0000-template.md) and take the next number.
