# Lightout Dashboard user guide

[Home](../../README.en.md) · [中文手册](zh-CN.md) · [Deployment and operations (Chinese)](../../deploy/README.md)

For Lightout Dashboard 0.1.2. To get started, take one small requirement through a test delivery line before enabling automatic dispatch.

**Lightout relies on Alibaba Cloud AgentCore for all agent and team operations.** Dashboard organizes delivery lines, requirements, resource links and execution history. Creating a team calls AgentCore to create or reuse agents and set up an Agent Team. Importing a team queries AgentCore workspaces, verifies a team member and links an existing team to the selected delivery line. Starting Dashboard alone creates no cloud team.

This guide uses a fictional store called **Starbridge**. All screenshots show a local Dashboard in light mode with English sample records. Workspace lists, model connections, preflight checks, team members, dispatch status, the queue and some build results use simulated responses. “Snapshot only” and “Not configured” illustrate what remains visible without a live connection. Replace all example addresses, accounts and identifiers with your own.

| Goal | Go to |
| --- | --- |
| Sign in, change the language or update a password | [Account and appearance](#account) |
| Set up a space for a project | [Lines and permissions](#lines) |
| Connect Alibaba Cloud, create or import a team | [AgentCore and agent teams](#agents) |
| Connect issue trackers, source control, builds and cloud resources | [Data sources and resources](#resources) |
| Deliver your first requirement | [Create and track](#requirements) → [Dispatch and queue](#dispatch) → [Check results](#acceptance) |
| Investigate a slow run or check token usage | [Observability](#observe) → [Overview and usage](#overview) |
| Find who changed a setting or troubleshoot a failure | [Audit and troubleshooting](#troubleshoot) |

<a id="account"></a>

## 1. Sign in and customize your account

1. Open the URL printed during installation. For a single ECS instance, the initial username is `admin`. Run `sudo bash /opt/lightout/deploy.sh ecs password` on the server to retrieve its initial password. For ACK or ACS, see [service checks and sign-in](../../README.en.md#check-the-service-and-sign-in). Ask your administrator for your own account for daily use.
2. The first visit defaults to Chinese. Choose **English** below the sign-in button, or **EN** in the top bar after signing in. Choose **中文** to return to Chinese. Save any pending edits before switching. Dashboard reloads the current page and remembers the language for this site in this browser. Requirement text, team names, code, raw logs and external service content keep their original language.
3. In the appearance menu at the top right, choose **Light**, **Dark** or **Use system theme**. Top-bar search uses the selected line. If a requirement seems to be missing, check the line switcher at the top left.

![Sign-in screen with the language switch](images/en/login.png)

Open the account menu at the bottom left and select **My profile**. Change the initial password, check your display name and email, then select **Save**. A new password must contain at least six characters. Leave the password fields empty to keep your current password. Username and role are read-only on this page. Sign out when leaving a shared device.

![Your account, email and password controls](images/en/profile.png)

<a id="lines"></a>

## 2. Create a delivery line and manage access

A **delivery line** groups requirements, teams, repositories, pipelines and cloud resources in Dashboard. A **workspace** hosts teams and agents in AgentCore. The two can have different names.

### 2.1 Create and select a line

1. As a platform administrator, open **Administration → Delivery lines → New line**. Enter a name, an optional unique code, an owner and a status. This example uses “Storefront mobile” and `store-mobile`.
2. Summarize the scope in the description. Use the business context field to explain customers, system boundaries and constraints to agents. Keep passwords, tokens and private keys out of these fields.
3. Select **Create**. Verify the owner and status in the directory. Use the switcher at the top left to select the line. Check the current line before importing a team, selecting repositories or dispatching work.

![Example line with an owner and business context](images/en/new-line.png)

Select **Pause** to hold new queue dispatches. Work that has already been dispatched continues until it finishes. After checking resources and dependencies, select **Start** to resume. Use the archived status for inactive lines. Deleting a line is unnecessary for pausing work.

![Line directory with owners, linked resources and actions](images/en/lines.png)

### 2.2 Grant access to members

Open **Users → New user** as a platform administrator. Enter account details and an initial password. Use a member account for most collaborators. After creation, select **Line access** next to the account, enable the appropriate lines, assign a role for each line and select **Save**.

![User directory and line access controls](images/en/users.png)

| Role | Typical actions |
| --- | --- |
| Platform administrator | Create lines, manage users and shared connections, review platform-wide audit records |
| Line owner or line admin | Manage teams, resources, configuration and execution on that line |
| Developer | Create and dispatch requirements, manage queued work, import existing teams |
| Viewer | Inspect authorized records and results. Editing actions may be hidden or disabled |

![Giving Ava Chen line administrator access to Starbridge](images/en/access.png)

A member can develop on one line and view another. Clearing a checkbox revokes the corresponding grant. Check separately for line ownership or platform administration rights. **Dashboard access and AgentCore membership are separate permissions.** Team operations also require the appropriate cloud identity and authorization.

<a id="agents"></a>

## 3. Connect AgentCore and manage teams

### 3.1 Configure shared Alibaba Cloud credentials

As a platform administrator, go to **Settings → Alibaba Cloud credentials**. Select **View policies** to review the required permissions, then **Configure credentials**.

- **RAM role** uses an underlying AccessKey permitted to call `sts:AssumeRole`, a full RoleArn and an optional session name. Choose a duration within the role's limit. The example leaves credential fields empty.
- **Long-term AK/SK** requires an AccessKey ID and secret. Use a dedicated identity with only the necessary privileges. The platform shares these credentials. Configure source provider tokens separately in Data sources.
- Select **Test and save**. Dashboard tests access to ECS regions. In role mode it also checks that temporary credentials can be issued. Use the import wizard to confirm access to workspaces and teams in the intended region.

![Configuring shared credentials with a RAM role](images/en/credentials.png)

### 3.2 Choose between creating and importing

| Situation | What to do | Cloud effect |
| --- | --- | --- |
| A suitable team already exists in AgentCore | Choose **Agent teams → Import agent team** | Authorize a member and link the team. The optional resource inventory contract updates the team lead's prompt |
| You need a new engineering team | Follow the [SDLC team template instructions](../../examples/team-bootstrap/README.en.md) to set up the workspace, model and team, then confirm creation | AgentCore creates or reuses agents, sets up the team and binds it to the line |
| You are evaluating the workflow | Read the guide, prompts and samples | No cloud submission required |

If you create a team separately in the AgentCore console, import it into Dashboard. If the template process already bound the team to this line, refresh the list. When a request times out, check provisioning progress and existing AgentCore resources before submitting again.

<a id="create-team"></a>

### 3.3 Create a team from the preset

1. As a platform admin, line owner or line admin, select **Agent teams → Create agent team**. Have an AgentCore workspace and your own model connection ready. The technical lead coordinates four engineers covering frontend, backend, full-stack development and QA.
2. Select the region and workspace. This example uses `store-sdlc` as the team name, so the agent names include `store-sdlc-tl` and `store-sdlc-qa`. Enter the team admin's workspace username. Select a connection and enter the exact name of a model on it. The screenshot uses `project-chat` as an example.
3. Expand **Review names and prompts for all five agents**. Check responsibilities, review gates and permissions. Select **Run preflight**. This step only reads configuration.

![Selecting the workspace, team admin and model connection](images/en/create-team.png)

4. Check the number of new and reused resources. If a name conflicts, go **Back** to change the team name or import the existing team. Check available capacity in AgentCore if the quota is unknown. Enter either the existing user's current password or the initial password for a new user.
5. Choose **Confirm creation** to call AgentCore. Cloud charges may apply. Dashboard checks the model, resolves the admin account, creates or reuses agents, creates an Agent Team and links it to this line. It also attempts to append resource inventory instructions to the lead's prompt. If you close the dialog, reopen it in the same tab to check progress.
6. Verify membership after creation. Quick creation applies the role prompts. Configure tools, credentials and network access in AgentCore before connecting to repositories or other systems. If provisioning stops, inspect existing resources first. If the team exists but linking failed, resolve the network or sign-in issue and import the team.

![Checking quota, the admin password field and the scope of the cloud operation](images/en/preflight.png)

### 3.4 Import an existing team

1. Switch to the intended line and select **Agent teams → Import agent team**. Choose a **region**, **workspace**, **team** and **team member** in that order. Check both names and IDs. Select a human team member who can sign in.
2. Choose **Authorize in browser**, sign in to AgentCore and return to Dashboard. For a private workspace, the browser must also be able to reach the private Team endpoint. For **Import with password**, enter the password of the selected team member.
3. Review the resource inventory checkbox. When enabled, Dashboard attempts to append instructions to the team lead's prompt so delivery reports can identify new repositories and pipelines. Clear it if you do not have permission to change that prompt.
4. After import, verify the team name, workspace, agent count, users and lead. The dialog illustrates the Payment Services team. The list below shows three teams that are already linked.

![Selecting a workspace, a team and a user in the Beijing region](images/en/import.png)

### 3.5 Check team members and configuration

Expand a team and verify **Job role**, **Agent ID**, **Status** and **Deployment target**. Select **Sync now** to pull the latest status. For an unhealthy agent, check its deployment and endpoint in AgentCore before syncing again. **Configuration** shows the live prompt, skills and MCP settings. Editing a managed agent's prompt affects its cloud behavior. Verify the team and agent ID before saving.

![Members and runtime status in the Order Operations team](images/en/teams.png)

With management access, select a job role to choose a preset or enter a custom label. Manual roles survive re-import. Use **Restore automatic role** to undo an override. These labels support display and analysis. AgentCore's LEADER and WORKER relationships control execution. Removing a team unlinks it from the current line and preserves the AgentCore resources. Resolve active tasks first and retain any historical evidence you need.

<a id="resources"></a>

## 4. Connect platforms and choose resources

**Connect a provider once, then choose resources for each line.** A source control account may see dozens of repositories. Starbridge uses six of them. After the connection succeeds, the line administrator still needs to select those six. You can start with local requirements and add an external tracker later.

### 4.1 Connect a platform

Go to **Settings → Data sources**. Filter by requirements, repositories or pipelines and select **Connect** next to a platform. A single connection can support several lines. Check which ones use it before editing or removing credentials.

![Shared provider connections and the selected line's references](images/en/sources.png)

For Yunxiao, choose the regional or central edition. Fill in the instance name, URL or organization ID, username and personal access token as prompted. Expand the token permissions note. Grant read and write permissions according to the actions the team needs, then select **Test and save**. Other providers have their own forms. Enter credentials only in the authorization form. Keep them out of requirements, prompts and screenshots.

![Regional Yunxiao connection form](images/en/connection.png)

### 4.2 Receive external requirements and pin design standards

In **Delivery lines**, find the intended line and choose **Requirements & design**.

1. In **Webhooks**, select a provider and verify the instance, organization and project. Configure the source with the callback URL and verification settings shown. The source must be able to reach this URL. The loopback address in the example is for demonstration.
2. Start with **Auto-queue** off. Save and create a test item in the source tracker. Check its source, ID, title and destination line in Dashboard. Once verified, choose a default team or routing rules if appropriate. Saved secrets remain hidden.
3. Under **Design standards**, maintain versions that this line can use. When creating a requirement, select a version or attach separate design files. A pinned version preserves the original acceptance reference.

![Line-specific webhook and design settings](images/en/spec.png)

### 4.3 Repositories

Open **Repositories → Select Repositories**. Verify the instance and organization, search for repositories and select the ones you need. Check default branches and recent commits in the list. “Snapshot only” means stored records remain visible while the live connection needs attention.

![Repositories selected for Starbridge and code analysis controls](images/en/repositories.png)

Open a repository row to inspect **Branches**, **Commits**, **Code graph** and **Linked requirements**. A commit message containing `REQ-2026-1086` helps you find the corresponding requirement. For code analysis, confirm the indexing scope and access to the source, then update the index. If indexing is unavailable, check the message below the list.

![Branches and recent commits for the storefront](images/en/commits.png)

### 4.4 Pipelines

Open **Pipelines → Select Pipelines** and select the builds or releases owned by this line. Check the trigger, platform and latest run. If the list is empty, use **Manage sources** to check the connection and confirm which pipelines your account can access.

![Latest runs across six pipelines](images/en/pipelines.png)

Select **Details** to inspect run numbers, status, timestamps and duration. For a failure, record the run number and compare it with commits and task events from the same period. Check the provider console for stages that the provider did not return. **Run now** starts a real build. Verify the environment and branch before triggering a pipeline that can deploy.

![Pipeline details with running, failed and successful builds](images/en/build.png)

### 4.5 Cloud resources

Open **Cloud resources → Import resource**. Choose a type, region and instance. Check whether to connect through a private or public endpoint and complete any resource-specific authentication. After import, select **Details** and verify the ID and purpose. Removing a resource unlinks it from the line. The cloud instance remains in Alibaba Cloud.

![Staging cluster, registry, ECS host, database and VPC](images/en/cloud.png)

<a id="requirements"></a>

## 5. Create and track requirements

### 5.1 Example — find orders by phone suffix

1. Switch to Starbridge and select **New requirement** in the top bar. Enter “Find orders by phone suffix” as the title.
2. Explain who needs the change and why. Support staff need to filter by the last four digits of the recipient's phone number, combine the filter with order status and keep phone numbers masked in results.
3. Identify the environment and write testable acceptance criteria. Only matching orders should appear. Non-numeric input should be rejected. Clearing the filter should restore the list. Check any suggested repositories and pipelines to avoid targeting production by mistake.
4. Review priority, owner, optional design assets and standards. For visual acceptance, add scenarios and link baseline images. A capture without a baseline provides evidence but cannot pass a visual comparison.
5. Select **Create requirement**. In **Requirements**, search by title and record the assigned ID. Dispatch is a separate step.

![A requirement with a description, environment and acceptance criteria](images/en/create.png)

If your team has a drafting agent, try **Draft with AI**. Supply a short idea and relevant images. Review the scope, priority, acceptance criteria and environment in the generated draft. You can also fill in the fields manually.

### 5.2 List and board

In **List**, use status, team, ID or title to narrow the results. In this example, `REQ-2026-1087` is **In review**. Select the title to inspect details. You can edit the requirement if its status and your permissions allow it. **Queue** on a row immediately attempts to enqueue that requirement. To choose a team or individual, open the requirement first.

![Filtering the list and identifying who is executing a requirement](images/en/requirements.png)

Choose **Board** to group the same requirements by status. Scroll horizontally to see later stages and open a card for details. **View options** controls visible fields in the list and column expansion on the board. Use **Reset** to clear filters. If an item is missing, check the team filter and current line.

![Board with requirements grouped by status](images/en/board.png)

<a id="dispatch"></a>

## 6. Dispatch tasks and manage the queue

### 6.1 Confirm the target

Open a requirement that is in review and choose **Dispatch task**. Verify its ID and environment before confirming a target.

| Target | When to use it | What to check |
| --- | --- | --- |
| Automatic | You have checked the default team or bound agent | Read the automatic selection row to see which mode will be used |
| Team | Multiple roles need to design, implement and test the change | Select the entire team. Its lead receives work through the dependency-aware queue |
| Solo | A single agent can handle the work | Select a member under the relevant team. Check its endpoint, timeout and tools, then track the run on the requirement |

![Choosing automatic, team or solo execution](images/en/dispatch.png)

Dispatch calls AgentCore. If an item is queued, check whether it is still waiting. A dispatched team task normally has a task ID. If the submission times out, inspect the queue and requirement history before retrying.

### 6.2 Handle waiting, blocked and failed tasks

Open **Requirements → Work queue**. The table shows queued, sent and failed items. Review completed or canceled work from requirement history. Expand **Concurrency diagnostics** to compare active tasks, available slots and dependencies.

![Queued, sent and failed requirements with their available actions](images/en/queue.png)

| Symptom | Check first | Action |
| --- | --- | --- |
| Queued | Line pause state, concurrency limit and hard dependencies | Wait for prerequisites or review the evidence before editing dependencies. Weak associations are normally advisory |
| Sent but blocked | Blocking reason, recent task room messages and outstanding decisions | Open the blocking details, provide the missing decision or evidence and verify that the task resumes |
| Failed | Error message, team credentials, endpoint and external services | Fix the cause and select **Retry**. If no longer needed, remove it from the queue when allowed |
| No visible change | Last refresh time and task ID | Refresh and check the original task in AgentCore for progress or a result |

**Dispatch now** can bypass queue order and dependencies. Check for concurrent changes to the same code or environment first. Raising the concurrency limit does not remove dependencies. Canceling a running task and removing a queued item have different effects.

<a id="acceptance"></a>

## 7. Verify delivery and request changes

Open a requirement with a completed run. In the example, `REQ-2026-1071` calls for parallel builds on two platforms and a shared manifest only after both builds pass.

1. Expand **Original requirement**, **AI-assisted requirement** and **Environment**. Check goals, constraints and acceptance criteria.
2. Under **Agent runs**, verify the task ID, team, round and token usage. A successful run still requires checking the result against the acceptance criteria.
3. Under **Deliverables**, review the available results, files and commits. Use the pipeline history to confirm both builds passed and a failed build would prevent publication. For missing files, verify the round and source artifacts.
4. For a multi-round requirement awaiting confirmation, confirm completion or continue to the next round. If a completed local requirement needs more work, select **Request changes** when available. Describe the discrepancy, desired outcome and reproduction steps, then start another round. Retain the acceptance record for the earlier round.

![Requirement details, original context and agent execution history](images/en/detail.png)

<a id="observe"></a>

## 8. Investigate a run in Observability

Select **Observability** in the sidebar or use the shortcut in **Agent teams**. Select a task before opening its replay or retrospective. Similar requirement titles can refer to different runs.

1. In **Tasks**, search for `1071` and choose “Parallelize multi-platform builds”. If the round and attempt selectors appear, choose the exact attempt you want. Without round history, Dashboard shows the latest run for that requirement.
2. Verify the task ID, original workspace and observation window. Inspect tokens, logs, traces and the event timeline. Saved token statistics may remain available even when logs and traces require access to the original environment.
3. If the first attempt timed out and a retry succeeded, locate the timeout on the timeline and select the failed attempt to inspect its logs. The latest successful retry may have a different sequence of events.

![Finding a task by ID and checking run status, model usage and observation scope](images/en/task.png)

### 8.1 Choose a view by question

| Question | Tab | How to use it |
| --- | --- | --- |
| Who did what and when? | Tasks | Verify the target and attempt. Filter the timeline by role |
| Who took over a subtask? | Subtask replay | Select a team task and follow the assignment, wait and execution intervals. Solo runs do not have team assignments |
| What went wrong? | Retrospective | Inspect an existing report and its evidence. Verify your authorization before starting a new review |
| Did a change improve results? | Compare runs | Use comparable groups A and B. Check date ranges and sample sizes before interpreting differences or exporting CSV |
| Did the lead perform the expected duties? | Lead duties | Compare the baseline with recorded activity. Distinguish missing evidence from an omitted action |
| Which role spent the most time? | Run statistics | Select a requirement and expand roles and instances to check active time, attempts and coverage |
| Was a review finding resolved? | Review fixes | Filter by state and follow a comment through the fix commit and verification evidence |
| Where did collaboration stall? | Attribution | Inspect wait boundaries, open intervals and overlapping activity |
| What should we try next? | Suggestions | Review evidence and counterexamples, then choose a measurable validation target. Evaluate suggestions manually |

Some lines also expose team efficiency. Available tabs and actions depend on line capabilities, permissions, task type and collected evidence.

![Run statistics grouped by role and instance](images/en/stats.png)

**Refresh** reads existing statistics. **Recalculate** and historical backfill initiate work. Check scope and existing jobs first. Active time merges intervals and several roles may work concurrently. Adding all rows can overstate elapsed delivery time. A missing value does not establish zero usage.

<a id="overview"></a>

## 9. Read delivery and token metrics

### 9.1 Start with the daily overview

Open **Overview** to see delivery trends, the requirement tracker, line status and activity. Switch between requirements and commits to compare trends. Open a requirement title to inspect details, or follow team and pipeline links. The top cumulative totals and the time-filtered metrics below can cover different periods.

![Starbridge delivery trends, open requirements and team status](images/en/overview.png)

### 9.2 Delivery overview

Select a team and a date range. Open **Sources and refresh rules** to check how the metrics are calculated. Use **Compare** and the delivery efficiency tabs to investigate changes. “pp” means percentage points. When coloring by direction, an arrow indicates whether the number rose or fell. Shorter waits and lower duration can be improvements.

![Comparing completions, unattended delivery, P90 duration and wait share](images/en/delivery.png)

The selected period has 11 completed requirements, an unattended delivery rate of 72.7% and a P90 delivery time of 3 hours 30 minutes. Use **Recovery** to identify requirements needing human intervention, then inspect their timelines in Observability. If first-round acceptance has no data, check whether acceptance results were recorded.

### 9.3 Token overview

Check **Usage coverage** before interpreting total usage, the daily average for complete days and median usage per requirement. The chart uses UTC days. Recently finished tasks can take around 60 minutes to appear. Partial days affect the totals. The calculation excludes missing usage.

![Daily usage trends, token breakdown and top tasks by usage](images/en/tokens.png)

Switch the chart between teams, total usage and input/output. Select legend entries to focus on a series. Expand a high-usage task to check input, cache hits, output and retries. When using **Copy usage summary**, keep the time window with the figures. English abbreviations use K and M for thousands and millions.

<a id="troubleshoot"></a>

## 10. Review the audit log and troubleshoot

As an administrator, open **Audit log**. Search by sign-in username, action, result and line. Expand **More filters** to narrow by object, object ID and time. Select a record for details. For a failed dispatch, correlate the requirement, queue item and task ID in the same time window. Actor labels distinguish user actions, system actions and webhook events.

![Audit log filtered by actor, action, result and delivery line](images/en/audit.png)

| Symptom | Where to check |
| --- | --- |
| A line or button is missing | Check the account, current line, granted role and requirement state. Refresh after access changes |
| No workspaces or teams appear | Check the Alibaba Cloud account, region, AgentCore permissions, network and availability of a human team member |
| Browser authorization fails | Verify browser reachability to the Team endpoint, user membership and sign-in session. Import again if credentials expired |
| The platform is connected but has no repositories or pipelines | Check the selected resources on this line, instance, organization, project and credential scopes |
| Work never starts | Check pause state, concurrency, hard dependencies, lead endpoint and existing task IDs before retrying |
| Run status appears without logs or traces | Check original workspace, logging configuration, time range and access. Missing telemetry may never have been collected |
| Token totals differ | Match team, time window, complete days, coverage, collection delay and attempt scope |
| Some fields remain in the original language | Requirements, team names, commits, raw logs and provider responses retain their content. Check browser site storage if the language preference will not persist |

For support, include the version, line, requirement ID, task ID, timestamp with time zone and a redacted error message. Remove passwords, tokens, customer data and signed links from screenshots.

[Home](../../README.en.md) · [中文手册](zh-CN.md) · [Deployment and operations (Chinese)](../../deploy/README.md)
