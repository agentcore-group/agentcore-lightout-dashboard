# AgentTeams Dashboard · Lightout

[简体中文](README.md) · **English**　|　[English user guide](docs/guide/en.md) · [中文使用手册](docs/guide/zh-CN.md)

Lightout Dashboard helps teams manage software delivery with AgentTeams. Assign requirements to agent teams, track progress, inspect commits and pipeline runs, and review delivery metrics.

**All agent operations rely on Alibaba Cloud AgentCore.** Import an existing team or use the [SDLC template](examples/team-bootstrap/README.en.md) to create five agents and one Agent Team. Both operations contact AgentCore. Installing Dashboard alone creates no cloud team.

## User guide

| Goal | Instructions |
| --- | --- |
| Get started | [Sign in and change language](docs/guide/en.md#account) · [Create a line and grant access](docs/guide/en.md#lines) |
| Connect your tools | [Connect AgentCore and import a team](docs/guide/en.md#agents) · [Create a team from the preset](docs/guide/en.md#create-team) · [Choose repositories and pipelines](docs/guide/en.md#resources) |
| Deliver a requirement | [Create a requirement](docs/guide/en.md#requirements) → [Dispatch and monitor the queue](docs/guide/en.md#dispatch) → [Check delivery](docs/guide/en.md#acceptance) |
| Monitor operations | [Observability](docs/guide/en.md#observe) · [Delivery and token metrics](docs/guide/en.md#overview) · [Audit and troubleshooting](docs/guide/en.md#troubleshoot) |

The first visit opens in Chinese. Select **English** on the sign-in page or **EN** in the top bar. The browser remembers your choice.

## Quick start

| Deployment | How it works | Database |
| --- | --- | --- |
| [Single ECS instance](#single-ecs-instance) | Download the compiled application and install runtime dependencies on ECS | Bundled PostgreSQL 16, RDS or self-managed PostgreSQL |
| [ACK or ACS](#ack-or-acs) | Build and push your Dashboard image, then apply the inline YAML | RDS or self-managed PostgreSQL |

## Single ECS instance

Use an x86_64 Linux server with at least 2 CPU cores, 4 GB of memory and 40 GB of free disk space. Supported distributions include Alibaba Cloud Linux 3 and 4, Ubuntu and Debian.

### Configure the ECS security group

A new installation listens on all IPv4 interfaces (`0.0.0.0`). For direct public access, assign a public IPv4 address or an elastic IP address (EIP) to your instance. The installer leaves cloud security groups unchanged.

1. In the [ECS console](https://ecs.console.aliyun.com/), select the region, open **Instances** and note the public IP address.
2. Open the instance's security group and add an **inbound** rule.
3. Save the settings below. Check the instance's other security groups and existing rules for broader access.

| Field | Setting |
| --- | --- |
| Policy | Allow |
| Protocol | Custom TCP |
| Destination port | `8080` or `8080/8080` if the console asks for a range |
| Source | Your network's public egress IPv4 address followed by `/32`. Replace `203.0.113.8/32` with your actual address. Teams can use a trusted office egress range. |
| Description | Dashboard administration |

Allow only the port in use. Avoid `0.0.0.0/0`. Leave the PostgreSQL port `5432` closed to public traffic. See the [ECS security group guide](https://help.aliyun.com/zh/ecs/user-guide/start-using-security-groups).

> HTTP sends credentials and session information without transport encryption. Set up HTTPS and restrict access before using real credentials.

### Install

Connect to ECS over SSH and run **one** of the following commands as root or a user with sudo access. No private registry login is required.

**Option 1 · Bundled PostgreSQL 16**

```bash
curl -f https://api.github.com/repos/agentcore-group/agentcore-lightout-dashboard/contents/install.sh -H 'Accept:application/vnd.github.raw' | bash
```

**Option 2 · RDS or self-managed PostgreSQL**

```bash
curl -f https://api.github.com/repos/agentcore-group/agentcore-lightout-dashboard/contents/install.sh -H 'Accept:application/vnd.github.raw' | bash -s -- --external-pg
```

External mode starts Dashboard and skips the PostgreSQL image and container. Prepare the database first. Enter connection details in an interactive SSH session. The installer hides the password as you type.

1. Create an empty database and a dedicated account. Grant the account permission to create tables and indexes in `public`, run migrations and read and write application data. PostgreSQL 16 is recommended.
2. For Alibaba Cloud RDS, prefer an internal endpoint in the same VPC. Add the private ECS IP address to the [RDS allowlist](https://help.aliyun.com/zh/rds/apsaradb-rds-for-postgresql/configure-an-ip-address-whitelist-for-an-apsaradb-rds-for-postgresql-instance-1). Enter the hostname separately from the port, which defaults to `5432`.
3. Enter the database name, username and password. The default TLS mode, `verify-full`, checks the certificate and hostname. Use a hostname covered by the [RDS certificate](https://help.aliyun.com/zh/rds/apsaradb-rds-for-postgresql/configure-ssl-encryption-for-an-apsaradb-rds-for-postgresql-instance). For a private CA, enter the path to its public PEM certificate on ECS. Press Enter if the system already trusts it. Only consider `disable` inside a trusted isolated network where the database has no TLS. This mode transmits data in plaintext.

Both commands retrieve the [installer](install.sh) through the GitHub API, download a pinned archive from `codeload.github.com` and verify the installation files. The installer sets up Docker, Compose and dependencies as needed. External mode also checks connectivity, database ownership and permissions. Wait for the verification success message before signing in.

Installation files live under `/opt/lightout`. Running the default command again keeps an existing external connection. Use `config-db` to change it.

### Sign in on ECS

1. Find the browser address in the installer output. The default port is `8080`. If occupied, the installer saves a free port from `8081–8099`. Update the security group rule to allow only that port.
2. On your computer, open `http://<public-ECS-IP>:<actual-port>/`. If the installer could not detect a public address, substitute the public IPv4 address or EIP shown in the console. An example URL is `http://203.0.113.42:8080/`.
3. Run this command on ECS to retrieve the initial password and sign in as `admin`.

```bash
sudo bash /opt/lightout/deploy.sh ecs password
```

<details>
<summary>Change the listening address on an existing instance</summary>

Reinstallation preserves the current binding. To enable public access for an older local-only installation, restrict source addresses first, then run the following on ECS. The application restarts briefly and keeps its port, database and keys.

```bash
sudo bash /opt/lightout/deploy.sh ecs up --bind 0.0.0.0
```

Run `sudo bash /opt/lightout/deploy.sh ecs status` to check the port mapping. For `0.0.0.0:8080->8080/tcp` use the public IP and port `8080` even if an older installer displays a loopback address.

To return to local-only access, run this command and remove unneeded inbound rules.

```bash
sudo bash /opt/lightout/deploy.sh ecs up --bind 127.0.0.1
```

</details>

### Change PostgreSQL settings after installation

For the single ECS installation, rerun the default installer if your deployment predates `config-db`. Use the following command to switch to an external database or change the endpoint, username, password or CA certificate.

```bash
sudo bash /opt/lightout/deploy.sh ecs config-db
```

Press Enter to keep bracketed values. Re-enter the password each time. Once the checks pass, type `YES` to confirm a brief restart. If you cancel or preflight fails, the old settings remain. If the new application fails its health check, the installer attempts to restore the previous settings. Verify the result in the terminal.

**Changing the connection does not migrate data.** An empty database starts a new Dashboard. To preserve existing data, pause writes and restore a complete backup to a dedicated empty database before switching. Keep `public.hd_installation`, the original installation ID and master key. Databases owned by other installations are rejected. Later writes do not synchronize between databases.

Switching away from the bundled database stops its container and retains the data volume. To switch back, make sure any new data from the external database has been accounted for, then run the following command.

```bash
sudo bash /opt/lightout/deploy.sh ecs config-db --internal-pg
```

### Upgrade ECS

Rerun the default installation command on the same instance. The installer on the default branch selects the application version. The application restarts briefly and keeps the database connection, keys, port and listening address. You can change the initial `admin@lightout.tech` address under **Personal settings**. Custom addresses are preserved.

### Manage the service

`/opt/lightout/.lightout/ecs.env` sits outside the version directory with permissions `600`. It contains the database password, installation ID and master key. Custom CA certificates are copied into the adjacent `db-ca/` directory. Keep encrypted backups and exclude credentials from source control.

Check the database mode, container status and application health.

```bash
sudo bash /opt/lightout/deploy.sh ecs status
sudo bash /opt/lightout/deploy.sh ecs verify
```

The backup command below covers only bundled PostgreSQL. For external databases use RDS backups or `pg_dump` against the actual database.

```bash
sudo bash /opt/lightout/deploy.sh ecs backup
```

<details>
<summary>Troubleshoot installation</summary>

- If the public address is unreachable, run `sudo bash /opt/lightout/deploy.sh ecs status`. Check the application health, the `0.0.0.0` mapping and port, the public IP, inbound rules, your network's egress address and the host firewall. [Check the security group rules](https://help.aliyun.com/zh/ecs/user-guide/safety-set-of-rules-to-detect). The installer's health check only tests service from inside the host.
- For timeouts or connection resets downloading the entry script, check outbound HTTPS to `api.github.com` on TCP 443. A shared address may hit anonymous API rate limits. Retry later after HTTP 403 or 429.
- If the archive stalls, check HTTPS to `codeload.github.com`. The installer retries through `api.github.com` and stops if the file checks fail.
- The host also needs access to system package repositories, an npm registry and at least one container registry.
- The installer reuses Docker or Moby and installs a missing Compose plugin separately. If this fails, check package repository connectivity. See [supported systems and installation options (Chinese)](deploy/README.md#单机快速开始).
- Cached runtime images are reused. For missing Node or PostgreSQL images, the installer tries Amazon ECR Public (`public.ecr.aws`), DaoCloud (`docker.m.daocloud.io`), 1ms (`docker.1ms.run`) and Docker Hub, using pinned Linux x86_64 digests. If all fail, check outbound access from Docker and available disk space.
- Once images are available, npm uses `registry.npmmirror.com` with `registry.npmjs.org` as a fallback.
- After a network interruption, restore connectivity and rerun the installer. If startup fails, inspect `sudo bash /opt/lightout/v0.1.2/deploy.sh ecs logs`.

</details>

## ACK or ACS

Build the Dashboard image from the [Dockerfile](Dockerfile) in the repository root. Push it to a registry you control. Deploy with the inline YAML and an existing RDS or self-managed PostgreSQL database. For existing installations, see [upgrading the cluster deployment (Chinese)](deploy/kubernetes/README.md#升级已有集群).

[Build and push](#build-and-push-the-image) · [Namespace](#prepare-the-namespace) · [PostgreSQL and YAML](#connect-to-rds-or-self-managed-postgresql) · [Verify and sign in](#check-the-service-and-sign-in)

### Build and push the image

1. Choose a repository you can push to. Check that ACK or ACS can pull from it. Configure cluster access in advance for a private registry.
2. On a machine with Docker and Buildx, [download the source ZIP](https://codeload.github.com/agentcore-group/agentcore-lightout-dashboard/zip/refs/heads/main), extract it and open the root containing `Dockerfile`, `backend/` and `index.html`. You can also use an existing source tree. The Dockerfile compiles the backend and bundles the frontend.
3. Replace `IMAGE` with your own `registry/namespace/image:tag`, without `https://`. Use a new tag for each build. The login command takes the registry host from `IMAGE`.

```bash
IMAGE='registry.example.com/your-team/lightout-dashboard:v0.1.2'
docker login "${IMAGE%%/*}" &&
  docker buildx build --platform linux/amd64 -f Dockerfile -t "$IMAGE" --push . &&
  docker buildx imagetools inspect "$IMAGE"
```

Confirm the inspection returns a digest and your cluster supports `linux/amd64`. For alternate package sources, see [image and network settings (Chinese)](deploy/kubernetes/README.md#镜像与网络).

### Prepare the namespace

The first document in the manifest creates `lightout`. With permission to manage namespaces, apply the complete manifest using `kubectl`.

If the console requires an existing namespace, or if you need to load a database CA first, create or select `lightout` in [ACK](https://help.aliyun.com/zh/ack/ack-managed-and-ack-dedicated/user-guide/manage-namespaces-and-resource-quotas-1) or [ACS](https://help.aliyun.com/zh/cs/user-guide/manage-namespaces-and-quotas). Alternatively check the target cluster and run this command once.

```bash
kubectl create namespace lightout
```

### Connect to RDS or self-managed PostgreSQL

Prepare a dedicated empty database reachable from the pod network. The manifest deploys Dashboard and its supporting resources. Make these two changes before applying it.

| Setting | What to change |
| --- | --- |
| Dashboard image | Replace **all three** occurrences of `registry.example.com/your-team/lightout-dashboard:v0.1.2` in `init`, `wait-db` and `app` with the image address you pushed |
| Database connection | In `Secret/lightout-db` at the top, enter `DB_HOST`, `DB_PORT`, `DB_USER`, `DB_NAME` and `DB_PASSWORD` and review `PGSSLMODE` |

`PGSSLMODE` defaults to `verify-full`. Use the DNS name on the certificate. For a private CA, [load the certificate first (Chinese)](deploy/kubernetes/README.md#外接-rds-或自建-postgresql). Quote the password as a YAML string. Keep completed manifests out of source control.

**From the console**, choose the `lightout` namespace and copy everything after the first `---`. Keep subsequent separators. Use `echo "$IMAGE"` in your build terminal to copy the address. The console does not expand `$IMAGE`.

**From a terminal**, confirm your cluster with `kubectl config current-context`, run the command below, paste your edited YAML and press Ctrl+D on an empty line. If you only have namespace-level permissions, omit the first Namespace document. You can also [substitute the image programmatically (Chinese)](deploy/kubernetes/README.md#自动替换镜像地址).

```bash
kubectl apply --server-side -f -
```

<!-- manifest: deploy/kubernetes/lightout.yaml -->
```yaml
apiVersion: v1
kind: Namespace
metadata:
  name: lightout
---
apiVersion: v1
kind: Secret
metadata:
  name: lightout-db
  namespace: lightout
type: Opaque
stringData:
  DB_HOST: pg.example.invalid
  DB_PORT: "5432"
  DB_USER: lightout
  DB_NAME: lightout
  DB_PASSWORD: REPLACE_ME
  PGSSLMODE: verify-full
---
apiVersion: v1
kind: Secret
metadata:
  name: lightout-config
  namespace: lightout
type: Opaque
---
apiVersion: v1
kind: ServiceAccount
metadata:
  name: lightout-init
  namespace: lightout
---
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata:
  name: lightout-init
  namespace: lightout
rules:
  - apiGroups:
      - ""
    resources:
      - secrets
    resourceNames:
      - lightout-config
    verbs:
      - get
      - patch
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata:
  name: lightout-init
  namespace: lightout
subjects:
  - kind: ServiceAccount
    name: lightout-init
    namespace: lightout
roleRef:
  apiGroup: rbac.authorization.k8s.io
  kind: Role
  name: lightout-init
---
apiVersion: batch/v1
kind: Job
metadata:
  name: lightout-init
  namespace: lightout
spec:
  backoffLimit: 6
  template:
    spec:
      serviceAccountName: lightout-init
      restartPolicy: Never
      securityContext:
        runAsNonRoot: true
        runAsUser: 1000
        seccompProfile:
          type: RuntimeDefault
      containers:
        - name: init
          image: registry.example.com/your-team/lightout-dashboard:v0.1.2
          command:
            - node
            - -e
            - |
              const fs = require('node:fs'), https = require('node:https');
              const dir = '/var/run/secrets/kubernetes.io/serviceaccount/';
              const read = name => fs.readFileSync(dir + name, 'utf8');
              const path = '/api/v1/namespaces/' + read('namespace').trim() + '/secrets/lightout-config';
              function api(method, body) {
                return new Promise((resolve, reject) => {
                  const req = https.request({
                    hostname: 'kubernetes.default.svc', path, method, ca: read('ca.crt'),
                    headers: {Authorization: 'Bearer ' + read('token'), 'Content-Type': 'application/json-patch+json'}
                  }, res => {
                    let data = '';
                    res.on('data', chunk => data += chunk);
                    res.on('end', () => {
                      if (res.statusCode !== 200) return reject(Error('Secret API HTTP ' + res.statusCode));
                      try { resolve(JSON.parse(data)); } catch { reject(Error('Secret API response invalid')); }
                    });
                  });
                  req.setTimeout(15000, () => req.destroy(Error('Secret API timeout')));
                  req.on('error', reject);
                  req.end(body && JSON.stringify(body));
                });
              }
              async function init() {
                const s = await api('GET');
                const sizes = {ADMIN_PASSWORD:16, SECRET_MASTER_KEY:32, HD_INSTALLATION_ID:16};
                if (Object.keys(s.data || {}).length) {
                  for (const [key,n] of Object.entries(sizes)) {
                    const value = Buffer.from(s.data[key] || '', 'base64').toString();
                    if (value.length !== 2*n || !/^[a-f0-9]+$/.test(value)) throw Error('Restore lightout-config');
                  }
                  return;
                }
                const data = {};
                for (const [key,n] of Object.entries(sizes)) {
                  data[key] = Buffer.from(require('node:crypto').randomBytes(n).toString('hex')).toString('base64');
                }
                await api('PATCH', [
                  {op:'test', path:'/metadata/resourceVersion', value:s.metadata.resourceVersion},
                  {op:'add', path:'/data', value:data}
                ]);
              }
              init().catch(err => { console.error(err.message); process.exitCode = 1; });
          resources:
            requests:
              cpu: 250m
              memory: 512Mi
            limits:
              cpu: 250m
              memory: 512Mi
          securityContext:
            allowPrivilegeEscalation: false
            capabilities:
              drop:
                - ALL
---
apiVersion: v1
kind: Service
metadata:
  name: lightout
  namespace: lightout
spec:
  selector:
    app: lightout
  ports:
    - name: tcp
      port: 8080
      targetPort: 8080
---
apiVersion: apps/v1
kind: Deployment
metadata:
  name: lightout
  namespace: lightout
spec:
  replicas: 1
  selector:
    matchLabels:
      app: lightout
  template:
    metadata:
      labels:
        app: lightout
    spec:
      automountServiceAccountToken: false
      terminationGracePeriodSeconds: 120
      securityContext:
        runAsNonRoot: true
        runAsUser: 1000
        runAsGroup: 1000
        fsGroup: 1000
        fsGroupChangePolicy: OnRootMismatch
        seccompProfile:
          type: RuntimeDefault
      containers:
        - name: app
          image: registry.example.com/your-team/lightout-dashboard:v0.1.2
          ports:
            - containerPort: 8080
          env:
            - name: DB_HOST
              valueFrom:
                secretKeyRef:
                  name: lightout-db
                  key: DB_HOST
            - name: DB_PORT
              valueFrom:
                secretKeyRef:
                  name: lightout-db
                  key: DB_PORT
            - name: DB_USER
              valueFrom:
                secretKeyRef:
                  name: lightout-db
                  key: DB_USER
            - name: DB_NAME
              valueFrom:
                secretKeyRef:
                  name: lightout-db
                  key: DB_NAME
            - name: DB_PASSWORD
              valueFrom:
                secretKeyRef:
                  name: lightout-db
                  key: DB_PASSWORD
            - name: PGSSLMODE
              valueFrom:
                secretKeyRef:
                  name: lightout-db
                  key: PGSSLMODE
            - name: SECRET_MASTER_KEY
              valueFrom:
                secretKeyRef:
                  name: lightout-config
                  key: SECRET_MASTER_KEY
            - name: ADMIN_PASSWORD
              valueFrom:
                secretKeyRef:
                  name: lightout-config
                  key: ADMIN_PASSWORD
            - name: HD_INSTALLATION_ID
              valueFrom:
                secretKeyRef:
                  name: lightout-config
                  key: HD_INSTALLATION_ID
            - name: ADMIN_USERNAME
              value: admin
            - name: CODEGRAPH_WORKSPACE_DIR
              value: /work/codegraph
            - name: NODE_EXTRA_CA_CERTS
              value: /etc/lightout/ca/ca.pem
          resources:
            requests:
              cpu: "1"
              memory: 2Gi
            limits:
              cpu: "2"
              memory: 4Gi
          volumeMounts:
            - name: work
              mountPath: /work
            - name: db-ca
              mountPath: /etc/lightout/ca
              readOnly: true
          startupProbe:
            httpGet:
              port: 8080
              path: /healthz
            timeoutSeconds: 4
            periodSeconds: 10
            failureThreshold: 36
          livenessProbe:
            httpGet:
              port: 8080
              path: /healthz
            timeoutSeconds: 4
            periodSeconds: 10
          readinessProbe:
            exec:
              command:
                - node
                - -e
                - fetch('http://127.0.0.1:8080/api/health').then(r=>r.json()).then(x=>process.exit(x.db==='up'?0:1)).catch(()=>process.exit(1))
            periodSeconds: 10
            timeoutSeconds: 6
          securityContext:
            allowPrivilegeEscalation: false
            capabilities:
              drop:
                - ALL
          imagePullPolicy: IfNotPresent
      volumes:
        - name: work
          emptyDir: {}
        - name: db-ca
          configMap:
            name: lightout-db-ca
            optional: true
      initContainers:
        - name: wait-db
          image: registry.example.com/your-team/lightout-dashboard:v0.1.2
          command:
            - node
            - -e
            - |
              const fail = () => process.exit(1);
              const env = process.env;
              if (!env.DB_PASSWORD || env.DB_PASSWORD === 'REPLACE_ME' || env.DB_HOST === 'pg.example.invalid') {
                console.error('Check lightout-db'); fail();
              }
              const socket = require('node:net').connect(Number(env.DB_PORT),env.DB_HOST);
              socket.setTimeout(5000,fail).on('error',fail).on('connect',()=>socket.end());
          env:
            - name: DB_HOST
              valueFrom:
                secretKeyRef:
                  name: lightout-db
                  key: DB_HOST
            - name: DB_PORT
              valueFrom:
                secretKeyRef:
                  name: lightout-db
                  key: DB_PORT
            - name: DB_PASSWORD
              valueFrom:
                secretKeyRef:
                  name: lightout-db
                  key: DB_PASSWORD
          securityContext:
            allowPrivilegeEscalation: false
            capabilities:
              drop:
                - ALL
          resources:
            requests:
              cpu: 250m
              memory: 512Mi
            limits:
              cpu: 250m
              memory: 512Mi
  strategy:
    type: Recreate
```

### Check the service and sign in

The initialization job generates an admin password and master key for the first installation. Use a private terminal to check readiness, show the password and open a local port.

```bash
kubectl -n lightout wait --for=condition=complete job/lightout-init --timeout=5m
kubectl -n lightout rollout status deployment/lightout --timeout=10m
kubectl -n lightout get secret lightout-config -o jsonpath='{.data.ADMIN_PASSWORD}' | base64 -d && echo
kubectl -n lightout port-forward svc/lightout 18080:8080
```

Leave the terminal running. Open [Dashboard](http://127.0.0.1:18080/) and sign in with `admin` and the password you just retrieved.

## Create your first delivery line

1. In **Delivery lines**, create a line and switch to it.
2. Open **Settings → Data sources** to connect providers. In **Repositories** and **Pipelines**, select the resources this line will use.
3. Configure Alibaba Cloud credentials in **Settings**. In **Agent teams**, [import a team or create one from the template](docs/guide/en.md#agents). Check membership, roles and tool permissions.
4. Create a requirement in **Requirements** and dispatch it. Return to **Overview** to follow progress.

See the [English user guide](docs/guide/en.md) for the complete workflow and [deployment and operations (Chinese)](deploy/README.md) for recovery and troubleshooting.
