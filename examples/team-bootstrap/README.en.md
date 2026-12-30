# SDLC team template

[简体中文](README.md) · [Illustrated setup](../../docs/guide/en.md#create-team) · [Back to Dashboard](../../README.en.md)

This engineering team covers planning, design review, implementation, testing and acceptance. **Both creation and import use Alibaba Cloud AgentCore.** Installing Dashboard adds a local preset. Installation creates no cloud resources and leaves existing templates and deployed agents unchanged.

## Create a team from Dashboard

1. Connect the target line to AgentCore. Choose a workspace with an existing model connection you control. Use a Dashboard account with management access to this line.
2. Select **Agent teams → Create agent team**. Choose a region, workspace and connection. Enter the model name, team name and admin username. The team name accepts up to 55 lowercase letters, digits and hyphens. Start and end with a letter or digit.
3. Review the prompts and run preflight. The team name replaces the `hd-` prefix in agent names and references. Import an existing team if its name is already in use. Dashboard only reuses agents with a matching ownership marker and preserves their current prompts.
4. Review capacity, name collisions and model availability. Enter the workspace user's password and select **Confirm creation**. AgentCore resolves the admin and five agents, then creates one Agent Team. Dashboard links the team to the selected line. Cloud charges may apply. Check resources in AgentCore before retrying a failed link.

| Role | Source prompt | Agent for team `store` | Responsibilities |
| --- | --- | --- | --- |
| Technical lead | [hd-tl](templates/hd-tl.md) | `store-tl` | Break down requirements, review designs and changes, merge with approval and accept delivery |
| Frontend | [hd-frontend](templates/hd-frontend.md) | `store-frontend` | Interaction, components, accessibility and browser checks |
| Backend | [hd-backend](templates/hd-backend.md) | `store-backend` | API contracts, migrations, permissions and error handling |
| Full-stack | [hd-dev](templates/hd-dev.md) | `store-dev` | Small independent requirements, integration and cross-stack testing |
| QA | [hd-qa](templates/hd-qa.md) | `store-qa` | Independent verification, defect reporting and regression evidence |

[Requirements drafting](templates/hd-drafter.md) and [task review](templates/agent-reviewer.md) are standalone read-only references. Quick creation excludes them from the five-person team. The drafter checks for overlapping requirements and returns structured JSON. Dashboard selects the [full or text-only prompt](../../backend/src/services/drafter-templates.ts) based on project settings. The reviewer cites evidence for each conclusion. Source prompts are in Chinese. The language switch preserves their original text.

## Permissions and tools

Quick creation uses role prompts, your model connection and the default interactive compute class. It leaves shared skills unchanged and grants no repository or release permissions. Configure network access, tools and credentials in AgentCore as needed. On linking, Dashboard attempts to add resource reporting instructions to the lead's prompt using the existing inventory format.

## Maintain the preset

The [bundled ZIP](../../backend/presets/dev-team-1.0.0.zip) uses Dashboard's team package format. It includes five prompts and a [delivery checklist](skills/sdlc-delivery/SKILL.md), without cloud account details, workspace IDs or secrets. Dashboard reads this package locally. There is no need to upload it to the AgentCore console.

Maintainers can rebuild the preset from the repository root after editing the source files.

```bash
(cd backend && npm ci && npm run build)
node scripts/build-dev-team-package.mjs
node scripts/build-dev-team-package.mjs --check
node --test scripts/test-team-template.mjs
```

The checks compare prompts, bindings, permissions and a simulated provisioning run. Installation preserves any existing preset with the same name. For deployed agents, review differences before applying authorized edits in the agent configuration view.
